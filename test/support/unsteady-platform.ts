import type { ChannelSink, ConnectionChange, Happening, MissedMessages } from "../../src/core/channel.ts";
import { MemoryChannel, message } from "./core.ts";

const START_LIMIT_MS = 120_000;

export type StartAnswer = "refused" | "unreachable" | "never" | { readonly opensAfter: number; readonly readyAfter: number };

export interface Post {
  readonly id: string;
  readonly place: string;
  readonly at: number;
}

const pause = (seconds: number) => new Promise<void>((resolve) => (seconds > 0 ? setTimeout(resolve, seconds * 1_000) : resolve()));
const addressOf = (post: Post) => `mem:#${post.place}/${post.id}`;

export class UnsteadyPlatform {
  readonly #posts: Post[] = [];
  readonly #sleeps: { readonly at: number; readonly ms: number }[] = [];
  readonly newestFirst: boolean;
  startAnswer: StartAnswer = { opensAfter: 0, readyAfter: 0 };
  history: { readonly unreadable: readonly string[]; readonly lists: boolean; readonly answersAfter: number } = { unreadable: [], lists: true, answersAfter: 0 };
  owedFrom = Infinity;

  constructor(newestFirst: boolean) {
    this.newestFirst = newestFirst;
  }

  post(place: string, at = Date.now()): Post {
    const post = { id: `post ${this.#posts.length + 1} at ${Math.round(at / 1_000)} s`, place, at };
    this.#posts.push(post);
    return post;
  }

  get places(): string[] {
    return [...new Set(this.#posts.map((post) => post.place))].reverse();
  }

  get written(): number {
    return this.#posts.length;
  }

  get owed(): string[] {
    return this.#posts.filter((post) => post.at >= this.owedFrom).map(addressOf);
  }

  sleeps(ms: number): void {
    this.#sleeps.push({ at: Date.now(), ms });
  }

  sleepsBetween(from: number, to: number): number {
    return this.#sleeps.filter(({ at }) => at >= from && at < to).length;
  }

  awakeBetween(from: number, to: number): number {
    return to - from - this.#sleeps.reduce((slept, { at, ms }) => (at >= from && at < to ? slept + ms : slept), 0);
  }

  async *pages(place: string, since: number, listed: number): AsyncGenerator<Post[]> {
    const read = new Set<Post>();
    for (;;) {
      await pause(this.history.answersAfter);
      if (this.history.unreadable.includes(place)) throw new Error("no permission");
      const unread = this.#posts.filter((post, index) => post.place === place && post.at >= since && !read.has(post) && (!this.newestFirst || index < listed));
      const page = this.newestFirst ? unread.slice(-2) : unread.slice(0, 2);
      if (page.length === 0) return;
      for (const post of page) read.add(post);
      await pause(this.history.answersAfter);
      yield page;
    }
  }
}

class Connection {
  readonly #sink: ChannelSink;
  readonly #travelling = new Map<Post, NodeJS.Timeout>();
  #missed: Post[] = [];
  #state: "open" | "silent" | "coming back" | "lost" | "ended" = "open";

  constructor(sink: ChannelSink) {
    this.#sink = sink;
  }

  get works(): boolean {
    return this.#state === "open" || this.#state === "coming back";
  }

  carries(post: Post, travels: number): void {
    if (this.#state !== "open") return void this.#missed.push(post);
    const arrives = () => {
      this.#travelling.delete(post);
      void this.#delivers(post);
    };
    this.#travelling.set(post, setTimeout(arrives, travels * 1_000));
  }

  async #delivers(post: Post): Promise<void> {
    await this.#sink.receive(`live:${post.id}`, post).catch((error: unknown) => {
      if (this.#state !== "ended") throw error;
    });
  }

  #breaks(state: "silent" | "lost" | "ended"): void {
    if (this.#state === "ended") return;
    for (const timer of this.#travelling.values()) clearTimeout(timer);
    this.#missed.push(...this.#travelling.keys());
    this.#travelling.clear();
    this.#state = state;
  }

  goesSilent(): void {
    if (this.#state !== "lost") this.#breaks("silent");
  }

  drops(reason: string): void {
    if (this.#state === "ended") return;
    this.#breaks("lost");
    this.#sink.connection({ state: "dropped", reason });
  }

  givesUp(): void {
    if (this.#state === "ended") return;
    this.ends();
    this.#sink.connection({ state: "gave up", reason: "the SDK gave up" });
  }

  ends(): void {
    this.#breaks("ended");
  }

  async comesBack(replays: boolean): Promise<void> {
    if (this.#state === "ended" || this.#state === "coming back") return;
    if (replays && this.#state !== "lost") this.drops("the connection closed");
    this.#breaks("lost");
    const missed = (this.#missed = replays ? [...this.#missed] : []);
    this.#state = "coming back";
    const goesOn = () => this.#state === "coming back" && this.#missed === missed;
    while (missed.length > 0) {
      await pause(1);
      if (!goesOn()) return;
      await this.#delivers(missed[0]!);
      if (!goesOn()) return;
      missed.shift();
    }
    this.#state = "open";
    this.#sink.connection({ state: "back", replayed: replays });
  }
}

export type ChannelChange = "starts" | "connected" | "disconnected";

export class UnsteadyChannel extends MemoryChannel {
  readonly #platform: UnsteadyPlatform;
  readonly #told: (change: ChannelChange) => void;
  #sink: ChannelSink | undefined;
  #starting = new AbortController();
  connection: Connection | undefined;

  constructor(platform: UnsteadyPlatform, told: (change: ChannelChange) => void) {
    super();
    this.#platform = platform;
    this.#told = told;
  }

  override async start(sink: ChannelSink): Promise<void> {
    this.#sink = sink;
    this.#told("starts");
    const platform = this.#platform;
    const { signal } = (this.#starting = new AbortController());
    const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("the channel stopped while it started"))));
    stopped.catch(() => {});
    const begun = Date.now();
    const tooLate = () => platform.awakeBetween(begun, Date.now()) >= START_LIMIT_MS;
    let latest: ChannelChange = "connected";
    let started = false;
    try {
      const answer = platform.startAnswer;
      if (answer === "never") return await stopped;
      if (answer === "refused") throw new Error("invalid_auth");
      if (answer === "unreachable") throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      await Promise.race([pause(answer.opensAfter), stopped]);
      platform.owedFrom = Math.min(platform.owedFrom, Date.now());
      const connection = (change: ConnectionChange) => {
        latest = change.state === "back" ? "connected" : "disconnected";
        if (started) this.#told(latest);
        sink.connection(change);
      };
      this.connection = new Connection({ ...sink, connection });
      await Promise.race([pause(answer.readyAfter), stopped]);
    } catch (error) {
      if (!signal.aborted || tooLate()) platform.owedFrom = Math.min(platform.owedFrom, begun);
      throw error;
    }
    if (tooLate()) return;
    started = true;
    this.#told(latest);
  }

  async sendsCard(place: string): Promise<void> {
    const post = this.#platform.post(place);
    await this.#sink?.store(`message:${post.id}`, post);
  }

  override async stop(): Promise<void> {
    this.#sink = undefined;
    this.#starting.abort();
    this.connection?.ends();
    this.connection = undefined;
  }

  override async backfill(sink?: ChannelSink, missed?: MissedMessages): Promise<void> {
    if (!this.#platform.history.lists) throw new Error("the places did not load");
    const listed = this.#platform.written;
    for (const place of this.#platform.places) {
      await missed!.read(`mem:#${place}`, async (since) => {
        for await (const page of this.#platform.pages(place, since, listed)) {
          for (const post of page) await sink!.receive(`history:${post.id}`, post);
        }
      });
    }
  }

  override async translate(raw: unknown): Promise<Happening[]> {
    const post = raw as Post;
    return [{ ...message(post.place, post.id, { at: post.at }), message: addressOf(post), raw }];
  }
}
