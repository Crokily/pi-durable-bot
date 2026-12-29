import { cpSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { vi } from "vitest";
import { Agent, type Database, openDatabase } from "../../src/agent/agent.ts";
import { createCodemode } from "../../src/agent/codemode.ts";
import { type Address, type ChannelSink, MAY_HAVE_BEEN_SENT, type SentMessage } from "../../src/core/channel.ts";
import type { PlaceWake } from "../../src/core/wake.ts";
import { Gateway } from "../../src/gateway/gateway.ts";
import { FILES_DIR, MemoryChannel, SETTINGS } from "./core.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
export const START = Date.UTC(2026, 0, 1);

const MESSAGES = [
  { id: "m1", place: "dm-ann", person: "ann", text: "word-1", at: START + 100 },
  { id: "m2", place: "dm-bo", person: "bo", text: "word-2", at: START + 600 },
  { id: "m3", place: "general", person: "cy", text: "@bot word-3", at: START + 1_200 },
];
const wordIn = (text: string) => /word-\d/.exec(text)![0];

interface ChatApp {
  unconfirmed: typeof MESSAGES;
  readonly posts: MemoryChannel["platform"];
}

export interface Moment {
  readonly dir: string;
  readonly app: ChatApp;
  readonly now: number;
}

export const beginning = (dir: string): Moment => ({ dir, app: { unconfirmed: [...MESSAGES], posts: [] }, now: START });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Channel extends MemoryChannel {
  override readonly platform: ChatApp["posts"];
  readonly #app: ChatApp;
  readonly #changed: () => void;
  #open = false;

  constructor(app: ChatApp, canLook: boolean, changed: () => void) {
    super();
    this.#app = app;
    this.platform = app.posts;
    this.#changed = changed;
    if (!canLook) Object.assign(this, { findSent: undefined });
  }

  override async start(sink: ChannelSink): Promise<void> {
    this.#open = true;
    void this.#handOverUntilConfirmed(sink);
  }

  override async stop(): Promise<void> {
    this.#open = false;
  }

  async #handOverUntilConfirmed(sink: ChannelSink) {
    while (this.#open) {
      const [next] = this.#app.unconfirmed;
      const early = next ? next.at - Date.now() : MINUTE;
      if (!next || early > 0) {
        await pause(early);
        continue;
      }
      try {
        await sink.receive(next.id, next);
      } catch {
        await pause(SECOND);
        continue;
      }
      this.#app.unconfirmed = this.#app.unconfirmed.slice(1);
      this.#changed();
    }
  }

  override async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const place = this.placeOf(to)!.slice("mem:#".length);
    const post = { id: `s${this.platform.length + 1}`, place, text, sendId };
    this.platform.push(post);
    this.#changed();
    return { message: `mem:#${place}/${post.id}`, place: `mem:#${place}`, raw: post };
  }
}

type Part = { type: string; id?: string; text?: string; arguments?: { text?: string } };
type Said = { role: string; toolCallId?: string; content: string | Part[] };
const partsOf = ({ content }: Said): Part[] => (typeof content === "string" ? [{ type: "text", text: content }] : content);
const textOf = (message: Said) => partsOf(message).map(({ text }) => text ?? "").join("\n");

const asks = ({ place, events }: PlaceWake) => events.map(({ text }) => `${place.address}: ${wordIn(text!)}`).join("\n");

function modelThatAnswersEachWord(told: Set<string>) {
  const { provider, setResponses } = fauxProvider({ provider: "faux", models: [{ id: "model", contextWindow: 200_000 }] });
  const respond = async ({ messages }: { messages: readonly Said[] }) => {
    await pause(SECOND);
    const open = new Map(messages.filter(({ role }) => role === "user").flatMap((message) => [...textOf(message).matchAll(/^(\S+): (word-\d)$/gm)].map(([, to, word]) => [word!, to!] as const)));
    for (const call of messages.filter(({ role }) => role === "assistant").flatMap(partsOf).filter(({ type }) => type === "toolCall")) {
      const word = call.arguments!.text!;
      const result = textOf(messages.find(({ toolCallId }) => toolCallId === call.id)!);
      if (result.includes(MAY_HAVE_BEEN_SENT)) told.add(word);
      if (result.includes(MAY_HAVE_BEEN_SENT) || result.startsWith("sent: ")) open.delete(word);
    }
    if (open.size === 0) return fauxAssistantMessage([fauxText("done")]);
    return fauxAssistantMessage([...open].map(([text, to]) => fauxToolCall("send", { to, text })), { stopReason: "toolUse" });
  };
  setResponses(Array.from({ length: 100 }, () => respond as never));
  const models = createModels();
  models.setProvider(provider);
  return models;
}

interface RunningBot {
  failed(): boolean;
  idle(): boolean;
  stop(): Promise<void>;
}

const readsFiles = () => process.getActiveResourcesInfo().some((resource) => resource.startsWith("FSReq"));

export class Life {
  readonly moments: Moment[] = [];
  readonly writes: { readonly call: number; readonly sql: string }[] = [];
  readonly #told = new Set<string>();
  readonly #from: Moment;
  readonly #canLook: boolean;
  readonly #failingCall: number | undefined;
  readonly #folderForMoment: (() => string) | undefined;
  #calls = 0;

  constructor(from: Moment, options: { canLook: boolean; failingCall?: number; folderForMoment?: () => string }) {
    this.#from = from;
    this.#canLook = options.canLook;
    this.#failingCall = options.failingCall;
    this.#folderForMoment = options.folderForMoment;
  }

  #changed() {
    if (!this.#folderForMoment) return;
    const dir = this.#folderForMoment();
    cpSync(this.#from.dir, dir, { recursive: true, filter: (path) => !path.endsWith("-shm") });
    this.moments.push({ dir, app: structuredClone(this.#from.app), now: Date.now() });
  }

  async #settle() {
    for (let quietTurns = 0; quietTurns < 3; ) {
      const calls = this.#calls;
      await new Promise<void>((resolve) => void setImmediate(resolve));
      quietTurns = calls === this.#calls && !readsFiles() ? quietTurns + 1 : 0;
    }
  }

  async #until(done: () => boolean, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; ; await vi.advanceTimersToNextTimerAsync()) {
      await this.#settle();
      if (done()) return true;
      if (Date.now() >= end || vi.getTimerCount() === 0) return false;
    }
  }

  async #ended(work: Promise<unknown>): Promise<boolean> {
    let ended = false;
    void work.catch(() => {}).finally(() => (ended = true));
    return this.#until(() => ended, 5 * MINUTE);
  }

  async #open(): Promise<Database> {
    const file = join(this.#from.dir, "bot.sqlite");
    const sql = await openDatabase(file, { busyTimeoutMs: 0 });
    await sql.exec("PRAGMA synchronous = OFF");
    const other = new DatabaseSync(file);
    const version = () => other.prepare("PRAGMA data_version").get()!.data_version;
    let known = version();
    const watched = <A extends unknown[], T>(run: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
      const call = this.#calls++;
      if (call === this.#failingCall) other.exec("BEGIN IMMEDIATE");
      try {
        return await run(...args);
      } finally {
        if (call === this.#failingCall) other.exec("ROLLBACK");
        if (version() !== known) {
          known = version();
          this.writes.push({ call, sql: typeof args[0] === "string" ? args[0].trim().slice(0, 60) : "a transaction" });
          this.#changed();
        }
      }
    };
    return {
      get storageError() {
        return sql.storageError;
      },
      exec: watched(sql.exec),
      run: watched(sql.run),
      runCounted: watched(sql.runCounted),
      get: watched(sql.get) as Database["get"],
      all: watched(sql.all) as Database["all"],
      transaction: watched(sql.transaction) as Database["transaction"],
      close: async () => {
        other.close();
        await sql.close();
      },
    };
  }

  async #start(): Promise<RunningBot> {
    const sql = await this.#open();
    let gateway: Gateway | undefined;
    let agent: Agent | undefined;
    const stop = async () => {
      await agent?.close().catch(() => {});
      await gateway?.stop().catch(() => {});
      await sql.close();
    };
    try {
      gateway = await Gateway.open(sql, {
        bot: "coworker",
        judge: () => undefined,
        settings: () => SETTINGS,
        fireTimer: async ({ id }) => ({ submission: `timer-${id}` }),
        filesDir: FILES_DIR,
        print: () => {},
      });
      agent = await Agent.open({
        database: sql,
        models: modelThatAnswersEachWord(this.#told),
        model: "faux/model",
        thinking: "off",
        compaction: () => ({}),
        workspace: this.#from.dir,
        shellEnv: {},
        screen: { current: () => ({ key: "none", label: "no screen", env: {} }), bot: this.#from.dir, name: () => "Coworker" },
        sections: [{ name: "identity", render: () => "You are a test bot." }],
        children: { max: () => 1, sections: [{ name: "child", render: () => "You are a child." }], place: () => undefined, failed: async () => "0" },
        codemode: createCodemode(),
        actions: { send: (to, text, sendId) => gateway!.send(sendId, to, text), react: async () => {}, call: async () => null },
        log: () => {},
      });
      const deliver = async (wake: PlaceWake) => ({ submission: (await agent!.submit({ id: wake.id, text: asks(wake), steer: true })).id });
      await gateway.start({ name: "Coworker", isWorkingOn: () => false, responsibilities: async () => "", deliver }, [new Channel(this.#from.app, this.#canLook, () => this.#changed())]);
      await agent.resume();
    } catch (error) {
      await stop();
      throw error;
    }
    return { failed: () => agent.failure !== undefined || sql.storageError !== undefined, idle: () => agent.runInputs === undefined, stop };
  }

  async live(): Promise<string[]> {
    while (!(await this.#runToTheEnd())) vi.setSystemTime(Date.now() + MINUTE);
    return this.#problems();
  }

  async #runToTheEnd(): Promise<boolean> {
    let bot: RunningBot | undefined;
    await this.#ended(this.#start().then((started) => (bot = started)));
    if (!bot) return false;
    const { failed, idle, stop } = bot;
    const { app } = this.#from;
    const answered = (word: string) => this.#told.has(word) || app.posts.some(({ text }) => text === word);
    const done = () => app.unconfirmed.length === 0 && idle() && MESSAGES.every(({ text }) => answered(wordIn(text)));
    await this.#until(() => failed() || done(), 10 * MINUTE);
    await this.#until(failed, MINUTE);
    const whole = !failed();
    await this.#ended(stop());
    return whole;
  }

  #problems(): string[] {
    const { app, dir } = this.#from;
    const log = new DatabaseSync(join(dir, "bot.sqlite"));
    const logged = log.prepare("SELECT text, from_me FROM gw_messages").all() as { text: string; from_me: number }[];
    log.close();
    return MESSAGES.flatMap(({ text }) => {
      const word = wordIn(text);
      const told = this.#told.has(word);
      const posts = app.posts.filter((post) => post.text === word).length;
      const rows = (fromMe: number) => logged.filter((row) => row.from_me === fromMe && wordIn(row.text) === word).length;
      return [
        ...(posts === 1 || (posts === 0 && told) ? [] : [`${word}: ${posts} answers`]),
        ...(rows(0) === 1 ? [] : [`${word}: ${rows(0)} times in the log`]),
        ...(rows(1) === posts || told ? [] : [`${word}: ${posts} answers, ${rows(1)} of them in the log`]),
      ];
    });
  }
}
