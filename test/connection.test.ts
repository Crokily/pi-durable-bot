import { assert, describe, it } from "@effect/vitest";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Clock, Effect, Fiber } from "effect";
import type { ChannelAdapter, ChannelSink, Happening, MissedMessages } from "../src/core/channel.ts";
import type { Sql } from "../src/core/sql.ts";
import { formatTime } from "../src/core/time.ts";
import { Channels, type CoreSink } from "../src/gateway/channels.ts";
import { Inbox } from "../src/gateway/inbox.ts";
import { Timers } from "../src/gateway/timers.ts";
import { advance, MemoryChannel, message, type Recorder, type Services, settle, withCore } from "./support/core.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

interface Post {
  readonly id: string;
  readonly place: string;
  readonly at: number;
  readonly text: string;
}

class Platform {
  readonly posts: Post[] = [];
  readonly live = new Set<ConnectedChannel>();
  readonly starts: number[] = [];
  answersStart: "yes" | "never" | string = "yes";
  lostInStart = false;
  unreadable = new Set<string>();
  readonly reads: { place: string; since: number }[] = [];
  onRead?: (place: string) => Promise<void> | void;
  readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async post(place: string, text: string): Promise<void> {
    const post = { id: `p${this.posts.length + 1}`, place, at: this.now(), text };
    this.posts.push(post);
    for (const channel of this.live) await channel.sink!.receive(`event:${post.id}`, post);
  }

  lose(): void {
    this.live.clear();
  }
}

class ConnectedChannel extends MemoryChannel {
  readonly #platform: Platform;
  readonly retriesItself?: true;
  savedStarts?: ChannelAdapter["savedStarts"];
  stops = 0;

  constructor(platform: Platform, options: { retriesItself?: true } = {}) {
    super();
    this.#platform = platform;
    if (options.retriesItself) this.retriesItself = true;
  }

  override async start(sink: ChannelSink): Promise<void> {
    this.#platform.starts.push(this.#platform.now());
    const { answersStart } = this.#platform;
    if (answersStart === "never") return new Promise(() => {});
    if (answersStart !== "yes") throw Object.assign(new Error(answersStart), { code: answersStart.split(" ")[1] });
    await super.start(sink);
    if (this.#platform.lostInStart) return sink.connection({ state: "dropped", reason: "closed while it started" });
    this.#platform.live.add(this);
  }

  override async stop(): Promise<void> {
    this.stops++;
    this.#platform.live.delete(this);
  }

  override async backfill(sink?: ChannelSink, missed?: MissedMessages): Promise<void> {
    const listed = [...this.#platform.posts];
    for (const place of ["general", "random", "dm-alice"]) {
      await missed!.read(`mem:#${place}`, async (since) => {
        this.#platform.reads.push({ place, since });
        if (this.#platform.unreadable.has(place)) throw new Error("no permission");
        for (const post of listed) {
          if (post.place !== place || post.at < since) continue;
          await sink!.receive(`history:${post.id}`, post);
        }
        await this.#platform.onRead?.(place);
      });
    }
  }

  override async translate(raw: unknown): Promise<Happening[]> {
    const post = raw as Post;
    return [{ ...message(post.place, post.text, { person: "alice", at: post.at }), message: `mem:#${post.place}/${post.id}`, raw }];
  }
}

const sinkOf = Effect.gen(function* () {
  const inbox = yield* Inbox;
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  const receive: ChannelSink["receive"] = (id, raw, once) => run(inbox.receive("mem", id, raw, once, true));
  const store: ChannelSink["store"] = async (id, raw) => void (await run(inbox.receive("mem", id, raw)));
  return () => ({ receive, store, log: () => {} }) as unknown as CoreSink;
});

const running = Effect.fnUntraced(function* (channel: ConnectedChannel) {
  const inbox = yield* Inbox;
  yield* (yield* Channels).connect([channel], yield* sinkOf);
  yield* inbox.open;
  yield* (yield* Channels).readMissed(inbox.drain);
  yield* (yield* Timers).start;
  yield* settle;
});

type Life = <A, E>(body: (recorder: Recorder, sql: Sql) => Effect.Effect<A, E, Services>) => Effect.Effect<A, E>;

const onDisk = <A, E>(body: (life: Life, killed: Effect.Effect<void>) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "pots-connection-"))),
    (dir) => {
      let home = join(dir, "0");
      mkdirSync(home);
      const killed = Effect.sync(() => {
        const left = join(dir, String(Number(basename(home)) + 1));
        cpSync(home, left, { recursive: true });
        home = left;
      });
      return body((each) => Effect.suspend(() => withCore({ database: join(home, "bot.sqlite") }, each)) as never, killed);
    },
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );

const post = (platform: Platform, place: string, text: string) => Effect.promise(() => platform.post(place, text)).pipe(Effect.andThen(settle));
const platformNow = Effect.map(Clock.Clock, (clock) => new Platform(() => clock.currentTimeMillisUnsafe()));
const texts = (sql: Sql) => Effect.promise(async () => (await sql.all<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'message' ORDER BY id")).map((row) => row.text));
const changes = (sql: Sql) => Effect.promise(async () => (await sql.all<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'connection' AND channel = 'mem' AND wake = 'log' ORDER BY id")).map((row) => row.text));
const escaped = (text: string) => text.replace(/[()+]/g, "\\$&");
const wakes = (recorder: Recorder) => recorder.timers.filter(({ timer }) => timer.set_by === "connection").map(({ timer }) => timer.note);

const MISSED = (count: string) => `read ${count} that came while it was disconnected`;
const UNREAD = (count: string, places: string) => `${MISSED(count)}; not all could be read yet, and Pots keeps trying: ${places}`;

describe("a channel's connection", () => {
  it.effect("starts a channel again that gave up, with longer and longer waits, and reads what it missed", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        yield* advance(10 * MINUTE);
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* post(platform, "general", "before");
        yield* advance(10 * MINUTE);
        platform.lose();
        platform.answersStart = "invalid_auth";
        channel.sink!.connection({ state: "gave up", reason: "system busy" });
        const gaveUpAt = platform.now();
        yield* settle;
        yield* post(platform, "general", "missed");
        yield* advance(200 * SECOND, SECOND);
        assert.deepStrictEqual(platform.starts.slice(1).map((at) => (at - gaveUpAt) / SECOND), [5, 15, 35, 75, 155]);
        platform.answersStart = "yes";
        yield* advance(200 * SECOND, SECOND);
        assert.deepStrictEqual(yield* texts(sql), ["before", "missed"]);
        assert.deepStrictEqual(yield* changes(sql), ["connected", "disconnected, and only a new start can connect it: system busy", "connected", MISSED("1 message")]);
        assert.deepStrictEqual((yield* Channels).down(), []);
      }),
    ),
  );

  it.effect("waits at most 30 minutes between two starts, also when the first one failed", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        platform.answersStart = "invalid_auth";
        yield* running(new ConnectedChannel(platform));
        yield* advance(5 * 60 * MINUTE, 5 * SECOND);
        const waits = platform.starts.slice(1).map((at, index) => (at - platform.starts[index]!) / SECOND);
        assert.deepStrictEqual(waits.slice(0, 12), [5, 10, 20, 40, 80, 160, 320, 640, 1280, 1800, 1800, 1800]);
        const [down] = (yield* Channels).down();
        assert.deepStrictEqual(down, { id: "mem", since: 0, reason: "invalid_auth" });
      }),
    ),
  );

  it.effect("waits at most a minute while the platform cannot be reached, so it is back soon after the network is", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        platform.answersStart = "getaddrinfo ENOTFOUND";
        yield* running(new ConnectedChannel(platform));
        yield* advance(3 * 60 * MINUTE, 5 * SECOND);
        const waits = platform.starts.slice(1).map((at, index) => (at - platform.starts[index]!) / SECOND);
        assert.deepStrictEqual(waits.slice(0, 6), [5, 10, 20, 40, 60, 60]);
        assert.strictEqual(Math.max(...waits), 60);
      }),
    ),
  );

  it.effect("does not wait for a start that never ends", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        platform.answersStart = "never";
        const channel = new ConnectedChannel(platform);
        const connecting = yield* Effect.forkChild(running(channel));
        yield* advance(119 * SECOND, SECOND);
        assert.strictEqual(platform.starts.length, 1);
        platform.answersStart = "yes";
        yield* advance(10 * SECOND, SECOND);
        assert.deepStrictEqual(platform.starts, [0, 125 * SECOND]);
        assert.strictEqual(channel.stops, 1);
        assert.deepStrictEqual((yield* Channels).down(), []);
        yield* Fiber.join(connecting);
      }),
    ),
  );

  it.effect("starts a channel again that has been connecting again for 5 minutes, and not one that retries itself", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        platform.lose();
        channel.sink!.connection({ state: "dropped", reason: "no answer" });
        yield* advance(4 * MINUTE, SECOND);
        assert.strictEqual(platform.starts.length, 1);
        yield* advance(70 * SECOND, SECOND);
        assert.strictEqual(platform.starts.length, 2);
        assert.deepStrictEqual((yield* Channels).down(), []);

        yield* (yield* Channels).remove("mem");
        const patient = new ConnectedChannel(platform, { retriesItself: true });
        yield* (yield* Channels).add(patient, yield* sinkOf);
        patient.sink!.connection({ state: "dropped", reason: "the login ended" });
        yield* advance(2 * 60 * MINUTE, 10 * SECOND);
        assert.strictEqual(platform.starts.length, 3);
      }),
    ),
  );

  it.effect("ignores what an old connection reports, and keeps its events", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        const old = channel.sink!;
        old.connection({ state: "gave up", reason: "gone" });
        yield* advance(10 * SECOND, SECOND);
        assert.strictEqual(platform.starts.length, 2);
        old.connection({ state: "gave up", reason: "late" });
        yield* Effect.promise(() => old.receive("late-event", { id: "late", place: "general", at: platform.now(), text: "from the old connection" } satisfies Post));
        yield* advance(10 * SECOND, SECOND);
        assert.strictEqual(platform.starts.length, 2);
        assert.deepStrictEqual(yield* texts(sql), ["from the old connection"]);
      }),
    ),
  );

  it.effect("goes on when a channel does not stop", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        channel.stop = () => new Promise(() => {});
        yield* running(channel);
        channel.sink!.connection({ state: "gave up", reason: "gone" });
        yield* advance(20 * SECOND, SECOND);
        assert.deepStrictEqual(platform.starts, [0, 15 * SECOND]);
      }),
    ),
  );
});

describe("what the bot is told of a connection", () => {
  it.effect("wakes the bot once when a channel is down for 5 minutes, and once when it has caught up", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(MINUTE);
        platform.lose();
        platform.answersStart = "invalid_auth";
        channel.sink!.connection({ state: "gave up", reason: "system busy" });
        const at = platform.now();
        yield* advance(MINUTE, SECOND);
        yield* post(platform, "general", "missed one");
        yield* post(platform, "random", "missed two");
        yield* advance(3 * MINUTE + 50 * SECOND, SECOND);
        assert.deepStrictEqual(wakes(recorder), []);
        yield* advance(20 * MINUTE, SECOND);
        assert.deepStrictEqual(wakes(recorder), [
          `mem has been disconnected since ${formatTime(at)} (invalid_auth). Pots keeps trying, and wakes you once more when it is connected again and has read what it missed.`,
        ]);
        platform.answersStart = "yes";
        yield* advance(30 * MINUTE, SECOND);
        const backAt = platform.starts.at(-1)!;
        assert.deepStrictEqual(wakes(recorder).slice(1), [
          `mem is connected again. It was disconnected from ${formatTime(at)} to ${formatTime(backAt)} (invalid_auth). Pots read 2 messages that came while it was disconnected.`,
        ]);
        assert.deepStrictEqual(yield* texts(sql), ["missed one", "missed two"]);
      }),
    ),
  );

  it.effect("does not wake the bot for a short loss", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        for (let i = 0; i < 10; i++) {
          channel.sink!.connection({ state: "dropped", reason: "refresh" });
          yield* advance(MINUTE, SECOND);
          channel.sink!.connection({ state: "back", replayed: false });
          yield* advance(MINUTE, SECOND);
        }
        assert.deepStrictEqual(recorder.timers, []);
      }),
    ),
  );

  it.effect("does not count the time the computer slept", () =>
    Effect.gen(function* () {
      const real = yield* Clock.Clock;
      let slept = 0;
      const clock: Clock.Clock = {
        ...real,
        currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + slept,
        currentTimeMillis: Effect.map(real.currentTimeMillis, (now) => now + slept),
        sleep: (duration) => real.sleep(duration),
      };
      yield* withCore({}, (recorder) =>
        Effect.gen(function* () {
          const platform = yield* platformNow;
          const channel = new ConnectedChannel(platform);
          yield* running(channel);
          platform.answersStart = "no route";
          channel.sink!.connection({ state: "dropped", reason: "no route" });
          yield* advance(2 * MINUTE, SECOND);
          slept = 8 * 60 * MINUTE;
          yield* advance(2 * MINUTE, SECOND);
          assert.deepStrictEqual(recorder.timers, []);
          yield* advance(2 * MINUTE, SECOND);
          assert.strictEqual(wakes(recorder).length, 1);
        }),
      ).pipe(Effect.provideService(Clock.Clock, clock));
    }),
  );

  it.effect("tells of a loss and its end in one wake when the model could not answer meanwhile", () => {
    let fails = true;
    return withCore({ modelFails: async () => fails }, (recorder) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        platform.answersStart = "no route";
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        yield* advance(40 * MINUTE, SECOND);
        assert.deepStrictEqual(recorder.timers, []);
        platform.answersStart = "yes";
        yield* advance(30 * MINUTE, SECOND);
        fails = false;
        yield* advance(10 * MINUTE, SECOND);
        assert.strictEqual(wakes(recorder).length, 1);
        assert.match(wakes(recorder)[0]!, /^mem is connected again\. It was disconnected from .* \(no route\)\. Pots read 0 messages/);
      }),
    );
  });

  it.effect("tells of the end also after a restart of the gateway", () =>
    onDisk((life) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        yield* life((recorder) =>
          Effect.gen(function* () {
            platform.answersStart = "invalid_auth";
            yield* running(new ConnectedChannel(platform));
            yield* advance(6 * MINUTE, SECOND);
            assert.strictEqual(wakes(recorder).length, 1);
          }),
        );
        yield* life((recorder) =>
          Effect.gen(function* () {
            platform.answersStart = "yes";
            yield* running(new ConnectedChannel(platform));
            yield* advance(MINUTE, SECOND);
            assert.match(wakes(recorder).join(), new RegExp(`^mem is connected again. It was disconnected from ${escaped(formatTime(0))}`));
          }),
        );
        yield* life((recorder) =>
          Effect.gen(function* () {
            yield* running(new ConnectedChannel(platform));
            yield* advance(10 * MINUTE, SECOND);
            assert.deepStrictEqual(recorder.timers, []);
          }),
        );
      }),
    ),
  );
});

describe("what a channel missed", () => {
  it.effect("reads each place from its newest message before the loss, not from one that came after it", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(10 * MINUTE);
        yield* post(platform, "general", "old");
        const oldAt = platform.now();
        yield* advance(60 * MINUTE);
        yield* post(platform, "random", "last heard");
        const heardAt = platform.now();
        yield* advance(10 * MINUTE);
        platform.lose();
        yield* post(platform, "general", "missed");
        yield* post(platform, "dm-alice", "missed, in a place with no message yet");
        yield* advance(MINUTE);
        platform.live.add(channel);
        channel.sink!.connection({ state: "dropped", reason: "silent" });
        channel.sink!.connection({ state: "back", replayed: false });
        yield* post(platform, "general", "live again");
        yield* settle;
        assert.deepStrictEqual(platform.reads, [
          { place: "general", since: oldAt },
          { place: "random", since: heardAt - MINUTE },
          { place: "dm-alice", since: heardAt - MINUTE },
        ]);
        assert.deepStrictEqual((yield* texts(sql)).sort(), ["last heard", "live again", "missed", "missed, in a place with no message yet", "old"]);
      }),
    ),
  );

  it.effect("reads nothing when the platform sent it again", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: true });
        yield* advance(MINUTE);
        assert.deepStrictEqual(platform.reads, []);
      }),
    ),
  );

  it.effect("reads again what a new loss cut short, one round at a time", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(10 * MINUTE);
        let rounds = 0;
        let most = 0;
        const go = Promise.withResolvers<void>();
        platform.onRead = async () => {
          most = Math.max(most, ++rounds);
          await go.promise;
          rounds--;
        };
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: false });
        yield* settle;
        platform.lose();
        channel.sink!.connection({ state: "dropped", reason: "closed again" });
        yield* post(platform, "general", "in the second gap");
        channel.sink!.connection({ state: "back", replayed: false });
        yield* settle;
        go.resolve();
        yield* advance(MINUTE, SECOND);
        assert.strictEqual(most, 1);
        assert.deepStrictEqual(yield* texts(sql), ["in the second gap"]);
      }),
    ),
  );

  it.effect("reads a place again that could not be read, and only that place", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(10 * MINUTE);
        platform.lose();
        platform.unreadable.add("random");
        yield* post(platform, "random", "missed");
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: false });
        yield* advance(7 * SECOND, SECOND);
        assert.deepStrictEqual(platform.reads.map((read) => read.place), ["general", "random", "dm-alice", "random"]);
        platform.unreadable.clear();
        yield* advance(30 * SECOND, SECOND);
        assert.deepStrictEqual(platform.reads.map((read) => read.place), ["general", "random", "dm-alice", "random", "random"]);
        assert.deepStrictEqual(yield* texts(sql), ["missed"]);
        assert.deepStrictEqual((yield* changes(sql)).slice(2), ["connected", MISSED("1 message")]);
      }),
    ),
  );

  it.effect("tries a place it cannot read as long as the channel is connected, and tells the bot once which place", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(10 * MINUTE);
        platform.lose();
        platform.unreadable.add("random");
        yield* post(platform, "random", "missed");
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: false });
        const backAt = platform.now();
        yield* advance(3 * 60 * MINUTE, SECOND);
        const reads = platform.reads.filter((read) => read.place === "random");
        const tries = [0, 5, 15, 35, 75, 155, 315, 635, 1275, 2555, 4355, 6155, 7955, 9755];
        assert.deepStrictEqual(reads, tries.map(() => reads[0]!));
        const unread = UNREAD("0 messages", "mem:#random");
        const wake = `mem is connected again. It was disconnected from ${formatTime(backAt)} to ${formatTime(backAt)} (closed). Pots ${unread}.`;
        assert.deepStrictEqual((yield* changes(sql)).slice(2), ["connected", unread]);
        assert.deepStrictEqual(wakes(recorder), [wake]);

        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: false });
        yield* advance(10 * MINUTE, SECOND);
        assert.deepStrictEqual(wakes(recorder), [wake]);
        platform.unreadable.clear();
        yield* advance(30 * MINUTE, SECOND);
        assert.deepStrictEqual(yield* texts(sql), ["missed"]);
        assert.strictEqual((yield* changes(sql)).at(-1), MISSED("1 message"));
        assert.deepStrictEqual(wakes(recorder), [wake]);
      }),
    ),
  );

  it.effect("reads a place again from the start of the read that was cut short, also when the turn of the place came late", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(10 * MINUTE);
        const slow = new Map(["general", "dm-alice"].map((place) => [place, Promise.withResolvers<void>()]));
        platform.onRead = (place) => slow.get(place)?.promise;
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: false });
        yield* advance(10 * SECOND);
        platform.lose();
        yield* post(platform, "random", "missed after the places were listed");
        yield* advance(5 * MINUTE);
        slow.get("general")!.resolve();
        yield* settle;
        assert.deepStrictEqual(platform.reads.map((read) => read.place), ["general", "random", "dm-alice"]);
        assert.deepStrictEqual(yield* texts(sql), []);
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        channel.sink!.connection({ state: "back", replayed: false });
        slow.get("dm-alice")!.resolve();
        yield* advance(MINUTE, SECOND);
        assert.deepStrictEqual(yield* texts(sql), ["missed after the places were listed"]);
      }),
    ),
  );

  it.effect.each(["the loss is reported", "the gateway is killed"])("does not take what the bot itself posted for a sign that the connection lives: %s", (end) =>
    onDisk((life, killed) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        yield* life((_, sql) =>
          Effect.gen(function* () {
            const channel = new ConnectedChannel(platform);
            yield* running(channel);
            yield* advance(10 * MINUTE);
            platform.lose();
            yield* post(platform, "general", "missed");
            yield* advance(4 * MINUTE);
            yield* Effect.promise(() => channel.sink!.store("sent:card", { id: "card", place: "random", at: platform.now(), text: "a card" } satisfies Post));
            yield* settle;
            if (end === "the gateway is killed") return yield* killed;
            channel.sink!.connection({ state: "dropped", reason: "closed" });
            channel.sink!.connection({ state: "back", replayed: false });
            yield* advance(MINUTE, SECOND);
            assert.deepStrictEqual(yield* texts(sql), ["a card", "missed"]);
          }),
        );
        if (end === "the loss is reported") return;
        yield* life((_, sql) =>
          Effect.gen(function* () {
            yield* running(new ConnectedChannel(platform));
            yield* advance(MINUTE, SECOND);
            assert.deepStrictEqual(yield* texts(sql), ["a card", "missed"]);
          }),
        );
      }),
    ),
  );

  it.effect("reads the gap before a new start, also when the connection was lost in that start and then resumed", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        const channel = new ConnectedChannel(platform);
        yield* running(channel);
        yield* advance(10 * MINUTE);
        platform.lose();
        channel.sink!.connection({ state: "dropped", reason: "closed" });
        yield* post(platform, "general", "missed");
        platform.lostInStart = true;
        channel.sink!.connection({ state: "gave up", reason: "only a new start can connect it" });
        yield* advance(10 * SECOND, SECOND);
        assert.strictEqual(platform.starts.length, 2);
        channel.sink!.connection({ state: "back", replayed: true });
        yield* advance(MINUTE, SECOND);
        assert.deepStrictEqual(yield* texts(sql), ["missed"]);
      }),
    ),
  );

  it.effect("goes on where it was when the gateway is killed while it reads", () =>
    onDisk((life, killed) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        yield* life(() => Effect.andThen(running(new ConnectedChannel(platform)), advance(MINUTE)));
        platform.lose();
        yield* advance(30 * MINUTE);
        for (const place of ["general", "random", "dm-alice"]) yield* post(platform, place, `missed in ${place}`);
        yield* life((_, sql) =>
          Effect.gen(function* () {
            platform.onRead = (place) => (place === "random" ? new Promise<void>(() => {}) : undefined);
            yield* running(new ConnectedChannel(platform));
            assert.deepStrictEqual(platform.reads.map((read) => read.place), ["general", "random"]);
            assert.deepStrictEqual(yield* texts(sql), ["missed in general", "missed in random"]);
            yield* killed;
          }),
        );
        delete platform.onRead;
        platform.lose();
        yield* advance(30 * MINUTE);
        yield* post(platform, "general", "missed after the kill");
        yield* life((_, sql) =>
          Effect.gen(function* () {
            yield* running(new ConnectedChannel(platform));
            yield* advance(MINUTE, SECOND);
            assert.deepStrictEqual(yield* texts(sql), ["missed in general", "missed in random", "missed after the kill", "missed in dm-alice"]);
            assert.strictEqual((yield* changes(sql)).at(-1), MISSED("4 messages"));
          }),
        );
      }),
    ),
  );

  it.effect("reads what a connection missed that died unnoticed while it read, also when the gateway is killed then", () =>
    onDisk((life, killed) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        yield* life((_, sql) =>
          Effect.gen(function* () {
            const channel = new ConnectedChannel(platform);
            yield* running(channel);
            yield* advance(10 * MINUTE);
            platform.lose();
            yield* post(platform, "random", "missed");
            const slow = Promise.withResolvers<void>();
            platform.onRead = (place) => (place === "general" ? slow.promise : undefined);
            channel.sink!.connection({ state: "dropped", reason: "closed" });
            channel.sink!.connection({ state: "back", replayed: false });
            yield* settle;
            yield* post(platform, "general", "said after general was read");
            yield* advance(5 * MINUTE);
            slow.resolve();
            yield* settle;
            assert.deepStrictEqual(yield* texts(sql), ["missed"]);
            assert.strictEqual((yield* changes(sql)).at(-1), MISSED("1 message"));
            yield* killed;
          }),
        );
        delete platform.onRead;
        yield* life((_, sql) =>
          Effect.gen(function* () {
            yield* running(new ConnectedChannel(platform));
            yield* advance(MINUTE, SECOND);
            assert.deepStrictEqual(yield* texts(sql), ["missed", "said after general was read"]);
          }),
        );
      }),
    ),
  );

  it.effect("reads what people wrote while the first start failed, and nothing at a first start that works", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        yield* advance(60 * MINUTE);
        yield* post(platform, "general", "from before Pots");
        yield* advance(60 * MINUTE);
        yield* running(new ConnectedChannel(platform));
        assert.deepStrictEqual(platform.reads, []);
        yield* (yield* Channels).remove("mem");
        yield* Effect.promise(() => sql.run("DELETE FROM gw_connections"));
        platform.answersStart = "invalid_auth";
        yield* (yield* Channels).add(new ConnectedChannel(platform), yield* sinkOf);
        yield* post(platform, "general", "while it failed");
        platform.answersStart = "yes";
        yield* advance(MINUTE, SECOND);
        assert.deepStrictEqual(yield* texts(sql), ["while it failed"]);
      }),
    ),
  );

  it.effect("takes over a home of 0.9.12: when it last ran, and the places a channel had not read yet", () =>
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const platform = yield* platformNow;
        yield* advance(100 * MINUTE);
        yield* Effect.promise(() => sql.run("INSERT INTO gw_state (key, value) VALUES ('last_alive', ?)", String(90 * MINUTE)));
        const channel = new ConnectedChannel(platform);
        let forgot = 0;
        channel.savedStarts = () => (forgot ? undefined : { since: 80 * MINUTE, starts: { "mem:#random": 20 * MINUTE }, forget: () => void forgot++ });
        yield* running(channel);
        assert.deepStrictEqual(platform.reads, [
          { place: "general", since: 80 * MINUTE },
          { place: "random", since: 20 * MINUTE },
          { place: "dm-alice", since: 80 * MINUTE },
        ]);
        assert.strictEqual(forgot, 1);
        assert.deepStrictEqual(yield* Effect.promise(() => sql.all("SELECT * FROM gw_state")), []);
      }),
    ),
  );
});
