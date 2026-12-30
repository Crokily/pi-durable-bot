import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { type JudgeAnswer, type JudgeInput, type JudgeItem, type JudgeMessage, type JudgeThread, JudgeRefused } from "../src/core/judge.ts";
import type { ChannelSink } from "../src/core/channel.ts";
import { Channels } from "../src/gateway/channels.ts";
import { Attachments, FILE_WAIT_MS, MAX_FILE_BYTES } from "../src/gateway/files.ts";
import { MessageLog } from "../src/gateway/log.ts";
import { DELIVER_RETRY_MS, Waker } from "../src/gateway/waker.ts";
import type { PlaceWake } from "../src/core/wake.ts";
import type { Happening } from "../src/core/channel.ts";
import { readDefinition } from "../src/bot/definition.ts";
import { renderPlaceWake } from "../src/bot/prompt.ts";
import { localMinute } from "../src/core/time.ts";
import { advance, FILES_DIR, logHappening, MemoryChannel, message, type Recorder, settle, withCore } from "./support/core.ts";
import { WAIT_MS } from "./support/limits.ts";

const arrive = (place: string, text: string) =>
  Effect.gen(function* () {
    const waker = yield* Waker;
    const event = yield* logHappening(message(place, text));
    yield* waker.add(event);
    yield* settle;
    return event;
  });

const settleUntil = (done: () => boolean) =>
  Effect.gen(function* () {
    const end = Date.now() + WAIT_MS;
    while (!done() && Date.now() < end) yield* settle;
  });

const decisions = (ids: readonly number[]) =>
  MessageLog.use((log) => log.undecided).pipe(Effect.map((undecided) => ids.map((id) => (undecided.some((event) => event.id === id) ? null : "decided"))));

describe("files", () => {
  it.effect("a download that has not ended holds the wake FILE_WAIT_MS past its time, then stops, and the place's next group comes after it", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        let stopped: AbortSignal | undefined;
        const channel = new MemoryChannel();
        channel.fetchFile = (_file, signal) => {
          stopped = signal;
          return new Promise(() => {});
        };
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const url = "https://files.example/report.pdf";
        yield* waker.add(yield* logHappening({ ...message("general", "the report"), files: [{ name: "report.pdf", url, size: 2_000 }] }));
        yield* advance(5_000, 1_000);
        yield* arrive("general", "did you see it?");

        yield* advance(3_000 + FILE_WAIT_MS - 5_000 - 1, 1_000);
        assert.strictEqual(recorder.wakes.length, 0);
        yield* advance(1);
        assert.deepStrictEqual(
          recorder.wakes.map(({ wake, at }) => ({ text: wake.events[0]!.text, at })),
          [
            { text: "the report", at: 3_000 + FILE_WAIT_MS },
            { text: "did you see it?", at: 3_000 + FILE_WAIT_MS },
          ],
        );
        assert.deepStrictEqual(recorder.wakes[0]!.wake.events[0]!.files, [{ name: "report.pdf", size: 2_000, url, error: "it was not downloaded in time" }]);
        assert.strictEqual(stopped?.aborted, true);
      }),
    ));

  it.effect("a file larger than MAX_FILE_BYTES is not downloaded: the wake gives its URL", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        let fetched = 0;
        const channel = new MemoryChannel();
        channel.fetchFile = async () => {
          fetched++;
          return new Uint8Array();
        };
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const file = { name: "talk.mov", type: "video/quicktime", url: "https://files.example/talk.mov", size: MAX_FILE_BYTES + 1 };
        yield* waker.add(yield* logHappening({ ...message("general", "the talk"), files: [file] }));
        yield* advance(3_000);

        assert.deepStrictEqual(recorder.wakes[0]!.wake.events[0]!.files, [{ ...file, error: "it is larger than 10 MB" }]);
        assert.strictEqual(recorder.wakes[0]!.at, 3_000);
        assert.strictEqual(fetched, 0);
      }),
    ));

  it.effect("a file that passes MAX_FILE_BYTES as it downloads, when the channel gave no size, is not saved: the wake gives its URL", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        const channel = new MemoryChannel();
        channel.fetchFile = async () =>
          (async function* () {
            for (let i = 0; i < 11; i++) yield new Uint8Array(1024 * 1024);
          })();
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const file = { name: "talk.mov", url: "https://files.example/talk.mov" };
        yield* waker.add(yield* logHappening({ ...message("general", "the talk"), files: [file] }));
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length > 0);

        assert.deepStrictEqual(recorder.wakes[0]!.wake.events[0]!.files, [{ ...file, error: "it is larger than 10 MB" }]);
        assert.deepStrictEqual(readdirSync(FILES_DIR, { recursive: true }).filter((name) => String(name).includes("talk")), []);
      }),
    ));

  it.effect("two files of one message never share a path, also when their names differ only in case", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        const channel = new MemoryChannel();
        channel.fetchFile = async (file) => new TextEncoder().encode(`content of ${file.url}`);
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const files = ["3-x.txt", "x.txt", "x.txt", "X.txt"].map((name, index) => ({ name, url: `url-${index}` }));
        yield* waker.add(yield* logHappening({ ...message("general", "@bot four files"), files }));
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length > 0);

        const saved = recorder.wakes[0]!.wake.events[0]!.files!;
        assert.strictEqual(new Set(saved.map((file) => file.path!.toLowerCase())).size, 4);
        assert.deepStrictEqual(
          saved.map((file) => readFileSync(file.path!, "utf8")),
          files.map((file) => `content of ${file.url}`),
        );
      }),
    ));

  it.effect("two messages whose addresses differ only in punctuation never share a file", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        let fetched = 0;
        const channel = new MemoryChannel();
        channel.fetchFile = async () => new TextEncoder().encode(`download ${++fetched}`);
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const file = { name: "x.txt", url: "https://files.example/x.txt" };
        for (const [index, [place, address]] of ([
          ["a_b", "mem:#a_b/c"],
          ["a", "mem:#a/b_c"],
        ] as const).entries()) {
          yield* waker.add(yield* logHappening({ ...message(place, "@bot a file"), message: address, files: [file] }));
          yield* advance(3_000);
          yield* settleUntil(() => recorder.wakes.length === index + 1);
        }

        const saved = recorder.wakes.map((wake) => wake.wake.events[0]!.files![0]!.path!);
        assert.notStrictEqual(saved[0], saved[1]);
        assert.deepStrictEqual(saved.map((path) => readFileSync(path, "utf8")), ["download 1", "download 2"]);
      }),
    ));

  it.effect("a file that an edit puts in another's place is downloaded, not taken from the one saved before", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        const channel = new MemoryChannel();
        channel.fetchFile = async (file) => new TextEncoder().encode(`content of ${file.url}`);
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const sent = message("general", "@bot two files");
        yield* waker.add(yield* logHappening({ ...sent, files: [{ name: "x.txt", url: "url-1" }, { name: "x.txt", url: "url-2" }] }));
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length === 1);
        yield* waker.add(yield* logHappening({ ...sent, kind: "edit", text: "@bot one file", files: [{ name: "x.txt", url: "url-2" }] }));
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length === 2);

        const [edited] = recorder.wakes[1]!.wake.events.at(-1)!.files!;
        assert.strictEqual(readFileSync(edited!.path!, "utf8"), "content of url-2");
      }),
    ));

  it.effect("files of events from before a start are saved once their channel connects", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        yield* waker.add(yield* logHappening({ ...message("general", "@bot the report"), files: [{ name: "report.txt", url: "report" }] }));
        const channel = new MemoryChannel();
        channel.fetchFile = async () => new TextEncoder().encode("the numbers");
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length > 0);

        const [file] = recorder.wakes[0]!.wake.events[0]!.files!;
        assert.strictEqual(file!.error, undefined);
        assert.strictEqual(readFileSync(file!.path!, "utf8"), "the numbers");
      }),
    ));

  it.effect("a message deleted while its files download comes as deleted", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        let finish = () => {};
        const channel = new MemoryChannel();
        channel.fetchFile = () => new Promise((resolve) => (finish = () => resolve(new TextEncoder().encode("the numbers"))));
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const sent = { ...message("general", "@bot the report"), files: [{ name: "report.txt", url: "report" }] };
        yield* waker.add(yield* logHappening(sent));
        yield* advance(3_000);
        yield* logHappening({ ...message("general", ""), kind: "delete", message: sent.message });
        finish();
        yield* settleUntil(() => recorder.wakes.length > 0);

        assert.strictEqual(recorder.wakes[0]!.wake.events[0]!.deleted, true);
      }),
    ));
});

describe("debounce", () => {
  it.effect("waits 3 seconds after the last event of a place, then wakes once for all of them", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "one");
        yield* advance(1_000);
        yield* arrive("general", "two");
        yield* advance(1_000);
        yield* arrive("general", "three");

        yield* advance(2_999);
        assert.strictEqual(recorder.wakes.length, 0);
        yield* advance(1);
        assert.strictEqual(recorder.wakes.length, 1);
        assert.strictEqual(recorder.wakes[0]!.at, 5_000);
        assert.strictEqual(recorder.wakes[0]!.wake.events.length, 3);
        assert.strictEqual(recorder.wakes[0]!.wake.reason, "heard");
      }),
    ));

  it.effect("never waits longer than 20 seconds after the first event", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        for (let second = 0; second <= 24; second += 2) {
          if (recorder.wakes.length === 0) yield* arrive("general", `still talking at ${second}`);
          yield* advance(2_000);
        }
        assert.strictEqual(recorder.wakes[0]!.at, 20_000);
        assert.strictEqual(recorder.wakes[0]!.wake.events.length, 10);
      }),
    ));

  it.effect("keeps places apart", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "here");
        yield* advance(2_000);
        yield* arrive("random", "there");
        yield* advance(1_000);
        assert.deepStrictEqual(recorder.wakes.map((entry) => [entry.wake.place.name, entry.at]), [["general", 3_000]]);
        yield* advance(2_000);
        assert.deepStrictEqual(recorder.wakes.map((entry) => [entry.wake.place.name, entry.at]), [["general", 3_000], ["random", 5_000]]);
      }),
    ));
});

describe("at once", () => {
  const connect = Effect.gen(function* () {
    yield* (yield* Channels).connect([new MemoryChannel()], () => ({}) as ChannelSink);
  });
  const seen = (recorder: Recorder) =>
    recorder.wakes.map(({ wake, at }) => ({ reason: wake.reason, texts: wake.events.map((event) => event.text), at }));

  it.effect("a mention wakes at once, with the events that waited before it; what comes after starts the next group", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        yield* connect;
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "lunch?");
        yield* advance(1_000);
        yield* arrive("general", "@bot are you there?");
        yield* settleUntil(() => recorder.wakes.length === 1);
        assert.deepStrictEqual(seen(recorder), [{ reason: "mention", texts: ["lunch?", "@bot are you there?"], at: 1_000 }]);

        yield* arrive("general", "it is about the build");
        yield* advance(2_999);
        assert.strictEqual(recorder.wakes.length, 1);
        yield* advance(1);
        assert.deepStrictEqual(seen(recorder).at(-1), { reason: "heard", texts: ["it is about the build"], at: 4_000 });
      }),
    ));

  it.effect("in a DM each message wakes at once; while the bot works there, the next one goes to it as it works", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        yield* connect;
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("dm-alice", "ping");
        yield* settleUntil(() => recorder.wakes.length === 1);
        recorder.working.add("mem:#dm-alice");
        yield* arrive("dm-alice", "and one more thing");
        yield* settleUntil(() => recorder.wakes.length === 2);
        assert.deepStrictEqual(seen(recorder), [
          { reason: "dm", texts: ["ping"], at: 0 },
          { reason: "steer", texts: ["and one more thing"], at: 0 },
        ]);
      }),
    ));

  it.effect("a mention after a start waits for the wake that a crash left undelivered in its place", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        const before = yield* logHappening(message("general", "@bot the first request"));
        const wake: PlaceWake = {
          id: `mention:mem:#general:${before.id}`,
          reason: "mention",
          place: { address: "mem:#general", kind: "channel", name: "general" },
          events: [{ id: before.id, kind: "message", at: 0, mentionsMe: true, text: "@bot the first request" }],
        };
        yield* (yield* MessageLog).recordWake(wake, [before.id], "mention");
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        yield* waker.redeliver;
        yield* connect;
        yield* arrive("general", "@bot and a follow-up");
        assert.strictEqual(recorder.wakes.length, 0);
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length === 2);
        assert.deepStrictEqual(seen(recorder), [
          { reason: "mention", texts: ["@bot the first request"], at: 3_000 },
          { reason: "mention", texts: ["@bot and a follow-up"], at: 3_000 },
        ]);
      }),
    ));

  it.effect("a wake the bot did not take goes over again with its ID, without a restart; the place's next group comes after it", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        yield* connect;
        const bot = recorder.target();
        const tries: string[] = [];
        const deliver = bot.deliver;
        bot.deliver = async (wake, caller) => {
          tries.push(wake.id);
          if (tries.length === 1) throw new Error("the bot is starting");
          const delivered = await deliver(wake, caller);
          if (tries.length === 2) throw new Error("the bot took it, then failed");
          return delivered;
        };
        (yield* Waker).setTarget(bot);
        const first = yield* arrive("dm-alice", "are you there?");
        yield* arrive("dm-alice", "hello?");
        yield* advance(DELIVER_RETRY_MS[0]);
        assert.deepStrictEqual(seen(recorder), [{ reason: "dm", texts: ["are you there?"], at: DELIVER_RETRY_MS[0] }]);
        yield* advance(DELIVER_RETRY_MS[1]);
        yield* settleUntil(() => recorder.wakes.length === 3);
        const id = `dm:mem:#dm-alice:${first.id}`;
        assert.deepStrictEqual(tries.slice(0, 3), [id, id, id]);
        assert.deepStrictEqual(seen(recorder).length, 3);
        assert.deepStrictEqual(seen(recorder).slice(1), [
          { reason: "dm", texts: ["are you there?"], at: DELIVER_RETRY_MS[0] + DELIVER_RETRY_MS[1] },
          { reason: "dm", texts: ["hello?"], at: DELIVER_RETRY_MS[0] + DELIVER_RETRY_MS[1] },
        ]);
        assert.deepStrictEqual(yield* (yield* MessageLog).pendingWakes, []);
      }),
    ));

  it.effect("when the waker stops, a wake the bot did not take stops trying and waits for the next start", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        yield* connect;
        const bot = recorder.target();
        bot.deliver = async () => {
          throw new Error("the bot is down");
        };
        const waker = yield* Waker;
        waker.setTarget(bot);
        const event = yield* arrive("dm-alice", "are you there?");
        yield* waker.stop;
        assert.deepStrictEqual(
          (yield* (yield* MessageLog).pendingWakes).map((wake) => wake.id),
          [`dm:mem:#dm-alice:${event.id}`],
        );
      }),
    ));

  it.effect("before its channel runs, as for events from before a start, a mention waits as other events do", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "@bot from before the start");
        yield* connect;
        yield* advance(2_999);
        assert.strictEqual(recorder.wakes.length, 0);
        yield* advance(1);
        assert.deepStrictEqual(seen(recorder), [{ reason: "mention", texts: ["@bot from before the start"], at: 3_000 }]);
      }),
    ));
});

describe("answers to the bot", () => {
  const connect = Effect.gen(function* () {
    yield* (yield* Channels).connect([new MemoryChannel()], () => ({}) as ChannelSink);
  });
  const saysNo = () => {
    const judge = { asked: 0, judge: async () => ((judge.asked += 1), { related: 0, respond: 0 }) };
    return judge;
  };
  const used = (kind: string, on: string, text: string): Happening => ({
    kind,
    at: 0,
    place: { address: "mem:#general", name: "general", kind: "channel" },
    message: on,
    person: { address: "mem:@alice", name: "alice" },
    fromMe: false,
    text,
  });

  it.effect("a click wakes the bot at once, not through the judge, also on a message the log does not have, and the wake says which button and who", () => {
    const judge = saysNo();
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        yield* connect;
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const ephemeral = "mem:#general/m-ephemeral";
        yield* waker.add(yield* logHappening(used("interaction", ephemeral, 'clicked button "Test" (action_id deploy:test, value test)')));
        yield* settleUntil(() => recorder.wakes.length === 1);
        assert.deepStrictEqual(
          recorder.wakes.map(({ wake, at }) => ({ reason: wake.reason, at, message: wake.events[0]!.message })),
          [{ reason: "interaction", at: 0, message: ephemeral }],
        );
        assert.strictEqual(judge.asked, 0);
        const text = renderPlaceWake(recorder.wakes[0]!.wake, { used: 1000, window: 200_000, compactAt: 180_000 });
        assert.include(text, "[wake] someone used a button, a menu, a command or a form of yours");
        assert.include(text, `interaction, alice (mem:@alice), message ${ephemeral}`);
        assert.include(text, 'Text: clicked button "Test" (action_id deploy:test, value test)');
      }),
    );
  });

  it.effect("a command wakes the bot at once too; a reaction on the bot's own message waits for people to stop, and the judge decides", () => {
    const judge = saysNo();
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        yield* connect;
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const asked = message("general", "Where to?", { fromMe: true });
        yield* logHappening(asked);
        const reaction = yield* logHappening({ ...used("reaction_added", asked.message!, ":eyes:") });
        yield* waker.add(reaction);
        yield* settle;
        assert.strictEqual(recorder.wakes.length, 0);
        yield* advance(3_000);
        assert.strictEqual(judge.asked, 1);
        assert.strictEqual(recorder.wakes.length, 0);
        assert.deepStrictEqual(yield* decisions([reaction.id]), ["decided"]);

        const { message: _message, ...command } = used("command", "", "/pots status");
        yield* waker.add(yield* logHappening(command));
        yield* settleUntil(() => recorder.wakes.length === 1);
        assert.deepStrictEqual(
          recorder.wakes.map(({ wake, at }) => ({ reason: wake.reason, at, text: wake.events[0]!.text })),
          [{ reason: "interaction", at: 3_000, text: "/pots status" }],
        );
        assert.strictEqual(judge.asked, 1);
      }),
    );
  });

  it.effect("a form's submission wakes the bot at once, also when the log does not have the message; the click that opened it is only logged", () => {
    const judge = saysNo();
    return withCore({ judge }, (recorder, sql) =>
      Effect.gen(function* () {
        yield* connect;
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const opened = yield* logHappening(used("form_opened", "mem:#general/m-unknown", "opened form deploy for them: clicked button \"Fill in\""));
        assert.strictEqual(opened, undefined);
        const row = yield* Effect.promise(() => sql.get<{ wake: string }>("SELECT wake FROM gw_events WHERE kind = 'form_opened'"));
        assert.strictEqual(row?.wake, "log");
        yield* waker.add(yield* logHappening(used("form", "mem:#general/m-unknown", "submitted form deploy (extra: prod)\nwhy: the login fix")));
        yield* settleUntil(() => recorder.wakes.length === 1);
        assert.deepStrictEqual(
          recorder.wakes.map(({ wake, at }) => ({ reason: wake.reason, at, text: wake.events[0]!.text })),
          [{ reason: "interaction", at: 0, text: "submitted form deploy (extra: prod)\nwhy: the login fix" }],
        );
        assert.strictEqual(judge.asked, 0);
      }),
    );
  });
});

describe("events that do not wake the bot, and events Pots has no word for", () => {
  const status = { used: 1000, window: 200_000, compactAt: 180_000 };
  const dm = { address: "mem:#dm-ann", name: "Ann", kind: "dm" as const };
  const ann = { address: "mem:@ann", name: "Ann" };
  const receipt = (of: Happening, text: string, at: number): Happening => ({ kind: "receipt", at, place: dm, message: of.message!, person: ann, fromMe: false, text });
  const at = (minute: number) => new Date(2026, 11, 1, 14, minute).getTime();

  it.effect("receipts wake nobody; the next wake shows them beside the bot's own message, and a later one only when a new one came, also a late one", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const own = { ...message("dm-ann", "Can you ship today?", { fromMe: true, at: at(0) }), place: dm };
        yield* logHappening(own);
        for (const [text, minute] of [["sent", 0], ["delivered", 1], ["read", 5]] as const) assert.isUndefined(yield* logHappening(receipt(own, text, at(minute))));
        yield* advance(30_000);
        assert.strictEqual(recorder.wakes.length, 0);
        const rows = yield* Effect.promise(() => sql.all("SELECT kind, place, message, person, at, text, wake FROM gw_events WHERE kind = 'receipt' AND text = 'read'"));
        assert.deepStrictEqual(rows, [{ kind: "receipt", place: dm.address, message: own.message, person: ann.address, at: at(5), text: "read", wake: "log" }]);

        yield* waker.add(yield* logHappening({ ...message("dm-ann", "yes", { person: "ann" }), place: dm }));
        yield* advance(3_000);
        yield* waker.add(yield* logHappening({ ...message("dm-ann", "sent it", { person: "ann", at: at(6) }), place: dm }));
        yield* advance(3_000);
        assert.strictEqual(recorder.wakes.length, 2);
        const [first, second] = recorder.wakes.map(({ wake }) => renderPlaceWake(wake, status));
        assert.match(first!, new RegExp(`- message ${own.message}: sent .*14:00.*, delivered .*14:01.*, read .*14:05.*\n  Text: Can you ship today\\?`));
        assert.notInclude(second!, "receipts");

        yield* logHappening(receipt(own, "played", at(4)));
        yield* waker.add(yield* logHappening({ ...message("dm-ann", "ok?", { person: "ann", at: at(6) }), place: dm }));
        yield* advance(3_000);
        assert.match(renderPlaceWake(recorder.wakes[2]!.wake, status), /, played .*14:04.*, read .*14:05/);
      }),
    ));

  it.effect("a receipt that names a person's own message, as Teams' last read message can, is logged and not shown as the bot's", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const theirs = { ...message("dm-ann", "yes", { person: "ann" }), place: dm };
        yield* waker.add(yield* logHappening(theirs));
        yield* advance(3_000);
        yield* logHappening(receipt(theirs, "read", at(5)));
        yield* waker.add(yield* logHappening({ ...message("dm-ann", "and the other one?", { person: "ann" }), place: dm }));
        yield* advance(3_000);
        assert.strictEqual(recorder.wakes.length, 2);
        assert.notInclude(renderPlaceWake(recorder.wakes[1]!.wake, status), "receipts");
        assert.strictEqual((yield* Effect.promise(() => sql.all("SELECT id FROM gw_events WHERE kind = 'receipt'"))).length, 1);
      }),
    ));

  it.effect("a message that answers the bot's own shows its receipts in the reply line, once", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const own = { ...message("dm-ann", "Can you ship today?", { fromMe: true, at: at(0) }), place: dm };
        yield* logHappening(own);
        yield* logHappening(receipt(own, "read", at(5)));
        yield* waker.add(yield* logHappening({ ...message("dm-ann", "yes", { person: "ann" }), place: dm, replyTo: own.message }));
        yield* advance(3_000);
        const text = renderPlaceWake(recorder.wakes[0]!.wake, status);
        assert.match(text, new RegExp(`Reply to you, message ${own.message}, read .*14:05.*: Can you ship today\\?`));
        assert.strictEqual(text.split("14:05").length, 2);
      }),
    ));

  it.effect("a change the platform sends unasked is only logged, also with no judge and while the bot works there", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        recorder.working.add("mem:#general");
        const place = { address: "mem:#general", kind: "channel" as const };
        assert.isUndefined(yield* logHappening({ kind: "state", at: 7, place, fromMe: false, text: "CHANNEL_UPDATE", raw: { topic: "x" } }));
        yield* advance(30_000);
        assert.strictEqual(recorder.wakes.length, 0);
        const rows = yield* Effect.promise(() => sql.all("SELECT kind, place, at, text, raw, wake FROM gw_events"));
        assert.deepStrictEqual(rows, [{ kind: "state", place: place.address, at: 7, text: "CHANNEL_UPDATE", raw: '{"topic":"x"}', wake: "log" }]);
      }),
    ));

  it.effect("an event Pots has no word for goes to the judge and the bot with the platform's name and data for it, and the wake says where the log has them", () => {
    const inputs: JudgeInput[] = [];
    const judge = { judge: async (input: JudgeInput) => (inputs.push(input), { related: 1, respond: 1 }) };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const raw = { file_token: "doc1", comment_id: "7" };
        const event = yield* logHappening({ kind: "other", at: 0, person: ann, fromMe: false, text: "doc.comment_added", raw });
        yield* waker.add(event);
        const long = yield* logHappening({ kind: "other", at: 0, fromMe: false, text: "history", raw: { all: "x".repeat(50_000) } });
        yield* waker.add(long);
        yield* advance(3_000);
        yield* settleUntil(() => recorder.wakes.length === 1);
        assert.deepInclude(inputs[0]!.events[0]!, { what: "other", author: "Ann", text: "doc.comment_added", data: JSON.stringify(raw) });
        const text = renderPlaceWake(recorder.wakes[0]!.wake, status);
        assert.include(text, "other event, Ann (mem:@ann)\n  Text: doc.comment_added");
        assert.include(text, `Data (raw of event ${event.id} in gw_events): ${JSON.stringify(raw)}`);
        assert.include(text, `Data (raw of event ${long.id} in gw_events): {"all":"xxx`);
        assert.include(text, "… (50010 characters in all)");
        assert.isBelow(text.length, 6_000);
      }),
    );
  });
});

describe("an event Pots has no word for, in a DM, such as a person opening the chat", () => {
  const opened: Happening = { ...message("dm-alice", "chat.opened"), kind: "other", message: undefined };
  const open = Effect.gen(function* () {
    const event = yield* logHappening(opened);
    yield* (yield* Waker).add(event);
    return event;
  });

  it.effect("goes to the judge, and its no wakes nobody; the person's message wakes the bot at once with the event before it", () => {
    let asked = 0;
    return withCore({ judge: { judge: async () => ((asked += 1), { related: 0, respond: 0 }) } }, (recorder) =>
      Effect.gen(function* () {
        yield* (yield* Channels).connect([new MemoryChannel()], () => ({}) as ChannelSink);
        (yield* Waker).setTarget(recorder.target());
        const event = yield* open;
        yield* advance(3_000);
        yield* settleUntil(() => asked === 1);
        yield* settle;
        assert.strictEqual(asked, 1);
        assert.deepStrictEqual(yield* decisions([event!.id]), ["decided"]);
        assert.deepStrictEqual(recorder.wakes, []);

        yield* open;
        yield* arrive("dm-alice", "hi");
        yield* settleUntil(() => recorder.wakes.length === 1);
        assert.strictEqual(asked, 1);
        assert.deepStrictEqual(
          recorder.wakes.map(({ wake, at }) => ({ reason: wake.reason, kinds: wake.events.map((each) => each.kind), at })),
          [{ reason: "dm", kinds: ["other", "message"], at: 3_000 }],
        );
      }),
    );
  });

  it.effect("wakes a bot with no judge, as any other event does", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        yield* (yield* Channels).connect([new MemoryChannel()], () => ({}) as ChannelSink);
        (yield* Waker).setTarget(recorder.target());
        yield* open;
        yield* advance(3_000);
        assert.deepStrictEqual(recorder.wakes.map(({ wake, at }) => [wake.reason, wake.events[0]!.text, at]), [["heard", "chat.opened", 3_000]]);
      }),
    ));
});

describe("reasons", () => {
  it.effect("a mention, a DM, no judge, and a place the bot works on", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "@bot look");
        yield* arrive("dm-alice", "hi");
        yield* arrive("random", "lunch?");
        recorder.working.add("mem:#busy");
        yield* arrive("busy", "and also this");
        yield* advance(3_000);
        const reasons = Object.fromEntries(recorder.wakes.map((entry) => [entry.wake.place.name, entry.wake.reason]));
        assert.deepStrictEqual(reasons, { general: "mention", "dm-alice": "dm", random: "heard", busy: "steer" });
      }),
    ));

  it.effect("the judge's no is logged and wakes nobody", () =>
    withCore({ judge: { judge: async () => ({ related: 0.9, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        const event = yield* arrive("random", "lunch?");
        yield* advance(3_000);
        assert.strictEqual(recorder.wakes.length, 0);
        assert.deepStrictEqual(yield* decisions([event.id]), ["decided"]);
      }),
    ));
});

describe("the judge", () => {
  const flaky = (failures: number) => {
    const asked: { at: number; input: JudgeInput }[] = [];
    let now = () => 0;
    return {
      asked,
      setClock: (clock: () => number) => (now = clock),
      judge: {
        judge: async (input: JudgeInput): Promise<JudgeAnswer> => {
          asked.push({ at: now(), input });
          if (asked.length <= failures) throw new Error("the judge is down");
          return { related: 0.9, respond: 0.9 };
        },
      },
    };
  };

  it.effect("is asked again after 2 and 8 more seconds when it fails", () => {
    const judge = flaky(2);
    return withCore({ judge: judge.judge }, (recorder) =>
      Effect.gen(function* () {
        judge.setClock(() => recorder.now());
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "the pricing page is wrong");
        yield* advance(3_000);
        yield* advance(2_000);
        yield* advance(8_000);
        assert.deepStrictEqual(judge.asked.map((entry) => entry.at), [3_000, 5_000, 13_000]);
        assert.strictEqual(recorder.wakes[0]!.at, 13_000);
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { related: 0.9, respond: 0.9 });
        assert.strictEqual(judge.asked[0]!.input.responsibilities, "pricing");
        assert.strictEqual((judge.asked[0]!.input.placeView.find((item) => "new" in item) as JudgeMessage | undefined)?.text, "the pricing page is wrong");
      }),
    );
  });

  it.effect("gives the events to the bot when it cannot decide", () => {
    const judge = flaky(3);
    return withCore({ judge: judge.judge }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "something");
        yield* advance(3_000);
        yield* advance(10_000);
        assert.strictEqual(judge.asked.length, 3);
        assert.strictEqual(recorder.wakes[0]!.wake.reason, "relevant");
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { error: "Error: the judge is down" });
      }),
    );
  });

  it.effect("is not asked again when its model refused the request as it is", () => {
    const asked: number[] = [];
    let now = () => 0;
    const judge = {
      judge: async (): Promise<JudgeAnswer> => {
        asked.push(now());
        throw new JudgeRefused("System One API error (402): no credits", false);
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        now = () => recorder.now();
        (yield* Waker).setTarget(recorder.target());
        yield* arrive("general", "something");
        yield* advance(3_000);
        assert.deepStrictEqual(asked, [3_000]);
        assert.strictEqual(recorder.wakes[0]!.at, 3_000);
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { error: "Error: System One API error (402): no credits" });
      }),
    );
  });

  for (const [setting, woken] of [
    [undefined, true],
    [0.5, false],
  ] as const) {
    it.effect(`answers of 0.4 wake the bot by bot.json's default threshold, not by an explicit 0.5 (judgeThreshold ${setting ?? "unset"})`, () => {
      const dir = mkdtempSync(join(tmpdir(), "pots-threshold-"));
      const file = join(dir, "bot.json");
      writeFileSync(file, JSON.stringify({ name: "coworker", model: "p/m", channels: [], ...(setting !== undefined ? { settings: { judgeThreshold: setting } } : {}) }));
      const { definition } = readDefinition(file);
      rmSync(dir, { recursive: true, force: true });
      return withCore({ settings: { judgeThreshold: definition.settings.judgeThreshold }, judge: { judge: async () => ({ related: 0.4, respond: 0.4 }) } }, (recorder) =>
        Effect.gen(function* () {
          (yield* Waker).setTarget(recorder.target());
          yield* arrive("general", "something");
          yield* advance(3_000);
          assert.strictEqual(recorder.wakes.length, woken ? 1 : 0);
        }),
      );
    });
  }

  it.effect("is asked again at once with half the earlier messages when the input is too long for its model", () => {
    const asked: { at: number; texts: (string | undefined)[] }[] = [];
    let now = () => 0;
    const judge = {
      judge: async (input: JudgeInput): Promise<JudgeAnswer> => {
        asked.push({ at: now(), texts: input.placeView.map((m) => (m as JudgeMessage).text?.slice(0, 5)) });
        if (input.placeView.length > 4) throw new JudgeRefused("System One API error (400): max_tokens_exceeded", true);
        return { related: 0.9, respond: 0.9 };
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        now = () => recorder.now();
        (yield* Waker).setTarget(recorder.target());
        for (const word of ["one", "two", "three", "four", "five", "six"]) yield* logHappening(message("general", `${word} ${"x".repeat(1_000)}`));
        yield* arrive("general", "seven");
        yield* advance(3_000);
        assert.deepStrictEqual(
          asked.map((entry) => entry.texts),
          [
            ["one x", "two x", "three", "four ", "five ", "six x", "seven"],
            ["five ", "six x", "seven"],
          ],
        );
        assert.deepStrictEqual(
          asked.map((entry) => entry.at),
          [3_000, 3_000],
        );
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { related: 0.9, respond: 0.9 });
      }),
    );
  });

  it.effect("is sent at once as much of the place as its model takes, by the judge's estimate", () => {
    const asked: string[][] = [];
    const judge = {
      fits: async (input: JudgeInput) => input.placeView.length <= 3,
      judge: async (input: JudgeInput): Promise<JudgeAnswer> => {
        asked.push(input.placeView.map((m) => (m as JudgeMessage).text!.slice(0, 5)));
        return { related: 0.9, respond: 0.9 };
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        for (const word of ["one", "two", "three", "four", "five", "six"]) yield* logHappening(message("general", `${word} ${"x".repeat(1_000)}`));
        yield* arrive("general", "seven");
        yield* advance(3_000);
        assert.deepStrictEqual(asked, [["five ", "six x", "seven"]]);
      }),
    );
  });

  it.effect("gives the events to the bot at once when not even the new events fit the judge's model", () => {
    let asked = 0;
    const judge = {
      fits: async () => false,
      judge: async (): Promise<JudgeAnswer> => {
        asked++;
        return { related: 0, respond: 0 };
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* logHappening(message("general", "one"));
        yield* arrive("general", "two");
        yield* advance(3_000);
        assert.strictEqual(asked, 0);
        assert.strictEqual(recorder.wakes[0]!.at, 3_000);
        assert.strictEqual(recorder.wakes[0]!.wake.reason, "relevant");
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { error: "the new events alone are longer than the judge's model takes" });
      }),
    );
  });

  it.effect("gives the events to the bot when the input is too long for its model also with no earlier messages", () => {
    let asked = 0;
    const judge = {
      judge: async (): Promise<JudgeAnswer> => {
        asked++;
        throw new JudgeRefused("System One API error (400): max_tokens_exceeded", true);
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* logHappening(message("general", "one"));
        yield* arrive("general", "two");
        yield* advance(3_000);
        assert.strictEqual(asked, 2);
        assert.strictEqual(recorder.wakes[0]!.at, 3_000);
        assert.strictEqual(recorder.wakes[0]!.wake.reason, "relevant");
      }),
    );
  });

  const inLongThread = Effect.gen(function* () {
    const root = { ...message("general", "the plan"), message: "mem:#general/root" };
    yield* logHappening(root);
    const inThread = { thread: root.message, threadRoot: root.message };
    for (let n = 1; n <= 30; n++) yield* logHappening({ ...message("general", `reply ${n} ${"x".repeat(200)}`), ...inThread });
    const waker = yield* Waker;
    yield* waker.add(yield* logHappening({ ...message("general", "one more"), ...inThread }));
    yield* advance(3_000);
  });
  const newestOfThread = (input: JudgeInput) => {
    const pane = input.threadPane!;
    const texts = pane.replies.map((reply) => (reply as JudgeMessage).text!.split(" x")[0]);
    const shown = texts.length;
    return { first: (pane.firstMessage as JudgeMessage).text, notShown: pane.earlierRepliesNotShown, shown, texts, newest: [...Array.from({ length: 30 }, (_, i) => `reply ${i + 1}`), "one more"].slice(-shown) };
  };

  it.effect("judges a new message in a thread longer than its model takes by the thread's first message, how many replies it leaves out, and the newest", () => {
    const asked: JudgeInput[] = [];
    const judge = {
      judge: async (input: JudgeInput): Promise<JudgeAnswer> => {
        asked.push(input);
        if (JSON.stringify(input).length > 4_000) throw new JudgeRefused('System One API error (400): {"detail":{"error_type":"max_tokens_exceeded"}}', true);
        return { related: 0.1, respond: 0.1 };
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* inLongThread;
        assert.strictEqual(recorder.wakes.length, 0);
        const { first, notShown, shown, texts, newest } = newestOfThread(asked.at(-1)!);
        assert.strictEqual(first, "the plan");
        assert.strictEqual(notShown, 31 - shown);
        assert.deepStrictEqual(texts, newest);
        assert.isTrue((asked.at(-1)!.threadPane!.replies.at(-1) as JudgeMessage).new);
      }),
    );
  });

  it.effect("is sent at once the thread's first message and as many of its newest replies as its model takes, by the judge's estimate, when the whole thread does not fit", () => {
    const asked: JudgeInput[] = [];
    const judge = {
      fits: async (input: JudgeInput) => JSON.stringify(input).length <= 4_000,
      judge: async (input: JudgeInput): Promise<JudgeAnswer> => (asked.push(input), { related: 0.9, respond: 0.9 }),
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* inLongThread;
        assert.strictEqual(asked.length, 1);
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { related: 0.9, respond: 0.9 });
        const { first, notShown, shown, texts, newest } = newestOfThread(asked[0]!);
        assert.strictEqual(first, "the plan");
        assert.isAbove(shown, 1);
        assert.strictEqual(notShown, 31 - shown);
        assert.deepStrictEqual(texts, newest);
      }),
    );
  });

  it.effect("is not asked again with the same input when what is too long is only the new events", () => {
    let asked = 0;
    const judge = {
      judge: async (): Promise<JudgeAnswer> => {
        asked++;
        throw new JudgeRefused("System One API error (400): max_tokens_exceeded", true);
      },
    };
    return withCore({ judge }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        for (let n = 1; n <= 21; n++) yield* waker.add(yield* logHappening(message("general", `new ${n}`)));
        yield* advance(3_000);
        assert.strictEqual(asked, 1);
        assert.strictEqual(recorder.wakes[0]!.wake.reason, "relevant");
      }),
    );
  });

  it.effect("gives the events to the bot when something on the way to the judge throws", () =>
    withCore({ judge: { judge: async () => ({ related: 0.9, respond: 0.9 }) } }, (recorder) =>
      Effect.gen(function* () {
        const target = recorder.target();
        (yield* Waker).setTarget({
          ...target,
          name: target.name,
          responsibilities: () => {
            throw new Error("cannot read responsibilities.md");
          },
        });
        yield* arrive("general", "something");
        yield* advance(3_000);
        assert.strictEqual(recorder.wakes[0]!.wake.reason, "relevant");
        assert.deepStrictEqual(recorder.wakes[0]!.wake.judged, { error: "Error: cannot read responsibilities.md" });
      }),
    ));
});

describe("what the judge sees", () => {
  const said = (id: string, at: number, person: string, text: string, fields: Partial<Happening> = {}): Happening => ({
    kind: "message",
    at,
    place: { address: "mem:#general", name: "general", kind: "channel", description: "Releases" },
    message: `mem:#general/${id}`,
    person: { address: `mem:@${person}`, name: person, bot: person === "helper" },
    fromMe: person === "bot",
    text,
    ...fields,
  });

  it.effect("the place as the app shows it: its last messages, the open thread with its first message and replies, the line above a reply, reactions, and no deleted message", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { judge: async (input) => (asked.push(input), { related: 0.9, respond: 0.9 }) } }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const inThread = { thread: "mem:#general/root", threadRoot: "mem:#general/root" };
        yield* logHappening(said("root", 1_000, "alice", "the release plan"));
        yield* logHappening(said("r1", 2_000, "helper", "looks good", inThread));
        yield* logHappening(said("old", 3_000, "carol", "an old question"));
        for (let i = 0; i < 20; i++) yield* logHappening(said(`c${i}`, 10_000 + i * 1_000, "dave", `chat ${i}`));
        yield* logHappening({ kind: "delete", at: 40_000, place: said("c19", 0, "dave", "").place!, message: "mem:#general/c19", fromMe: false });
        yield* logHappening({ ...said("root", 41_000, "carol", ":+1:"), kind: "reaction_added" });
        yield* advance(50_000);
        yield* waker.add(yield* logHappening(said("new", 50_000, "carol", "is it still on?", inThread)));
        yield* waker.add(yield* logHappening(said("answer", 51_000, "bob", "yes", { replyTo: "mem:#general/old" })));
        yield* advance(3_000);

        const input = asked[0]!;
        assert.deepStrictEqual(input.place, { name: "general", kind: "channel", description: "Releases" });
        assert.strictEqual(input.now, localMinute(53_000));
        const texts = input.placeView.map((m) => `${(m as JudgeMessage).id} ${(m as JudgeMessage).new ? "new " : ""}${(m as JudgeMessage).text}`);
        assert.deepStrictEqual(texts, [...Array.from({ length: 19 }, (_, i) => `m${i + 1} chat ${i}`), "m20 new yes"]);
        assert.deepStrictEqual(input.placeView.at(-1), {
          id: "m20",
          new: true,
          time: localMinute(51_000),
          author: "bob",
          authorIs: "person",
          quote: { author: "carol", text: "an old question" },
          text: "yes",
        });
        assert.deepStrictEqual(input.threadPane, {
          firstMessage: { id: "m21", unread: true, time: localMinute(1_000), author: "alice", authorIs: "person", text: "the release plan", reactions: { ":+1:": ["carol"] } },
          replies: [
            { id: "m22", unread: true, time: localMinute(2_000), author: "helper", authorIs: "bot", text: "looks good" },
            { id: "m23", new: true, time: localMinute(50_000), author: "carol", authorIs: "person", text: "is it still on?" },
          ],
        });
        assert.deepStrictEqual(input.events, [
          { what: "message", message: "m23", where: "thread pane (thread of m21)", author: "carol", time: localMinute(50_000) },
          { what: "message", message: "m20", where: "place view", author: "bob", time: localMinute(51_000) },
        ]);
        const [inTheThread, reply] = recorder.wakes[0]!.wake.events;
        assert.deepStrictEqual(inTheThread!.threadStart, { fromMe: false, text: "the release plan", person: { address: "mem:@alice", name: "alice" } });
        assert.deepStrictEqual(reply!.replyTo, { message: "mem:#general/old", fromMe: false, text: "an old question", person: { address: "mem:@carol", name: "carol" } });
        const text = renderPlaceWake(recorder.wakes[0]!.wake, { used: 1000, window: 200_000, compactAt: 180_000 });
        assert.include(text, "  First message of the thread, by alice (mem:@alice): the release plan");
        assert.include(text, "  Reply to carol (mem:@carol), message mem:#general/old: an old question");
      }),
    );
  });

  it.effect("unread: what came after the bot last saw the place, by its last wake there or what it did there itself", () => {
    const asked: JudgeInput[] = [];
    let answer = { related: 0.9, respond: 0.9 };
    return withCore({ judge: { judge: async (input) => (asked.push(input), answer) } }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        yield* waker.add(yield* logHappening(said("a", 1_000, "alice", "first")));
        yield* advance(4_000);
        answer = { related: 0.1, respond: 0.1 };
        yield* waker.add(yield* logHappening(said("b", 10_000, "alice", "second")));
        yield* advance(4_000);
        answer = { related: 0.9, respond: 0.9 };
        yield* waker.add(yield* logHappening(said("c", 20_000, "alice", "third")));
        yield* advance(4_000);
        const marks = (input: JudgeInput) => input.placeView.map((m) => [(m as JudgeMessage).text, (m as JudgeMessage).new ? "new" : (m as JudgeMessage).unread ? "unread" : ""]);
        assert.deepStrictEqual(marks(asked[2]!), [
          ["first", ""],
          ["second", "unread"],
          ["third", "new"],
        ]);
        yield* logHappening(said("d", 30_000, "bot", "on it"));
        yield* waker.add(yield* logHappening(said("e", 40_000, "alice", "thanks")));
        yield* advance(4_000);
        assert.deepStrictEqual(marks(asked[3]!).slice(-2), [
          ["on it", ""],
          ["thanks", "new"],
        ]);
      }),
    );
  });

  it.effect("the images of the new messages, saved when they came", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { takesImages: async () => true, judge: async (input) => (asked.push(input), { related: 0.9, respond: 0.9 }) } }, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        const channel = new MemoryChannel();
        channel.fetchFile = async (file) => new TextEncoder().encode(`content of ${file.url}`);
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        yield* waker.add(
          yield* logHappening(
            said("shot", 1_000, "alice", "see", {
              files: [
                { name: "shot.png", type: "image/png", url: "https://files.example/shot.png" },
                { name: "notes.txt", type: "text/plain", url: "https://files.example/notes.txt" },
              ],
            }),
          ),
        );
        yield* advance(4_000);
        yield* settleUntil(() => asked.length > 0);
        const input = asked[0]!;
        const files = (input.placeView[0] as JudgeMessage).files;
        assert.deepStrictEqual(
          files?.map((file) => [file.name, file.image]),
          [
            ["shot.png", 0],
            ["notes.txt", undefined],
          ],
        );
        assert.strictEqual(input.images?.length, 1);
        assert.match(input.images![0]!.path, /shot\.png$/);
      }),
    );
  });

  it.effect("the images as the message is now: none of one deleted since, the new file of an edit, found by which file it is", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { takesImages: async () => true, judge: async (input) => (asked.push(input), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        rmSync(FILES_DIR, { recursive: true, force: true });
        const channel = new MemoryChannel();
        channel.fetchFile = async (file) => new TextEncoder().encode(`content of ${file.url}`);
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const image = (name: string) => ({ name, type: "image/png", url: `https://files.example/${name}` });
        const shot = said("shot", 1_000, "alice", "see", { files: [image("a.png"), image("b.png")] });
        yield* waker.add(yield* logHappening(shot));
        yield* waker.add(yield* logHappening({ ...shot, kind: "edit", at: 1_500, files: [image("b.png"), image("c.png")] }));
        const gone = said("gone", 2_000, "alice", "this one", { files: [image("d.png")] });
        yield* waker.add(yield* logHappening(gone));
        yield* logHappening({ kind: "delete", at: 2_500, place: gone.place!, message: gone.message!, fromMe: false });
        yield* advance(4_000);
        yield* settleUntil(() => asked.length > 0);
        const input = asked[0]!;
        assert.deepStrictEqual(input.images?.map((each) => basename(each.path)), ["b.png", "c.png"]);
        const files = (input.placeView.find((item) => (item as JudgeMessage).text === "see") as JudgeMessage).files;
        assert.deepStrictEqual(files?.map((file) => [file.name, file.image]), [
          ["b.png", 0],
          ["c.png", 1],
        ]);
      }),
    );
  });

  it.effect("images that do not come hold the judge FILE_WAIT_MS once, all together; the wake gives what they came to without downloading them again", () => {
    const asked: number[] = [];
    let fetched = 0;
    let now = () => 0;
    return withCore({ judge: { takesImages: async () => true, judge: async () => (asked.push(now()), { related: 0.9, respond: 0.9 }) } }, (recorder) =>
      Effect.gen(function* () {
        now = () => recorder.now();
        const channel = new MemoryChannel();
        channel.fetchFile = () => {
          fetched++;
          return new Promise(() => {});
        };
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        for (const name of ["a", "b", "c"]) {
          yield* waker.add(yield* logHappening(said(name, 1_000, "alice", name, { files: [{ name: `${name}.png`, type: "image/png", url: `https://files.example/${name}.png` }] })));
        }
        yield* advance(3_000 + FILE_WAIT_MS, 1_000);
        yield* settleUntil(() => recorder.wakes.length > 0);
        assert.deepStrictEqual(asked, [3_000 + FILE_WAIT_MS]);
        assert.strictEqual(recorder.wakes[0]!.at, 3_000 + FILE_WAIT_MS);
        assert.strictEqual(fetched, 3);
        assert.deepStrictEqual(recorder.wakes[0]!.wake.events.map((event) => event.files![0]!.error), Array(3).fill("it was not downloaded in time"));
      }),
    );
  });

  it.effect("a message that gives one image twice, whose download stalls: the judge waits for it once, FILE_WAIT_MS, and decides", () => {
    const asked: number[] = [];
    let now = () => 0;
    return withCore({ judge: { takesImages: async () => true, judge: async () => (asked.push(now()), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        now = () => recorder.now();
        const channel = new MemoryChannel();
        channel.fetchFile = () => new Promise(() => {});
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const image = { name: "a.png", type: "image/png", url: "https://files.example/a.png" };
        const event = yield* logHappening(said("a", 1_000, "alice", "a", { files: [image, image] }));
        yield* waker.add(event);
        yield* advance(3_000 + FILE_WAIT_MS + 1_000, 1_000);
        yield* settleUntil(() => asked.length > 0);
        assert.deepStrictEqual(asked, [3_000 + FILE_WAIT_MS]);
        assert.deepStrictEqual(yield* decisions([event.id]), ["decided"]);
      }),
    );
  });

  it.effect("no download keeps the judge from deciding: one that fails, one that throws at once, one stopped from outside", () => {
    const asked: number[] = [];
    let now = () => 0;
    return withCore({ judge: { takesImages: async () => true, judge: async () => (asked.push(now()), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        now = () => recorder.now();
        const channel = new MemoryChannel();
        channel.fetchFile = (file) => {
          if (file.name === "throws.png") throw new Error("no such file");
          if (file.name === "fails.png") return Promise.reject(new Error("403"));
          return new Promise(() => {});
        };
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const image = (name: string) => ({ name, type: "image/png", url: `https://files.example/${name}` });
        const event = yield* logHappening(said("a", 1_000, "alice", "a", { files: [image("throws.png"), image("fails.png"), image("stalls.png")] }));
        yield* waker.add(event);
        yield* advance(3_000, 1_000);
        yield* (yield* Attachments).drop(event);
        yield* advance(FILE_WAIT_MS + 1_000, 1_000);
        yield* settleUntil(() => asked.length > 0);
        assert.strictEqual(asked.length, 1);
        assert.deepStrictEqual(yield* decisions([event.id]), ["decided"]);
      }),
    );
  });

  for (const change of ["edit", "delete"] as const) {
    it.effect(`a message ${change === "edit" ? "edited" : "deleted"} while its image downloads: the judge sees it as it is once the image came`, () => {
      const asked: JudgeInput[] = [];
      return withCore({ judge: { takesImages: async () => true, judge: async (input) => (asked.push(input), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
        Effect.gen(function* () {
          rmSync(FILES_DIR, { recursive: true, force: true });
          let arrive: (() => void) | undefined;
          const channel = new MemoryChannel();
          channel.fetchFile = () => new Promise((resolve) => (arrive = () => resolve(new TextEncoder().encode("png"))));
          yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
          const waker = yield* Waker;
          waker.setTarget(recorder.target());
          const shot = said("shot", 1_000, "alice", "see this", { files: [{ name: "a.png", type: "image/png", url: "https://files.example/a.png" }] });
          yield* waker.add(yield* logHappening(shot));
          yield* advance(3_000, 1_000);
          if (change === "edit") yield* logHappening({ ...shot, kind: "edit", at: 3_500, text: "never mind", files: [] });
          else yield* logHappening({ kind: "delete", at: 3_500, place: shot.place!, message: shot.message!, fromMe: false });
          arrive?.();
          yield* settleUntil(() => asked.length > 0);
          const input = asked[0]!;
          assert.deepStrictEqual(input.images ?? [], []);
          const item = input.placeView.find((each) => (each as JudgeMessage).id === input.events[0]!.message) as JudgeMessage | undefined;
          if (change === "edit") assert.strictEqual(item?.text, "never mind");
          else assert.ok(!JSON.stringify(input).includes("see this"));
        }),
      );
    });
  }

  it.effect("a judge whose model takes no images does not wait for files", () => {
    const asked: number[] = [];
    let now = () => 0;
    return withCore({ judge: { takesImages: async () => false, judge: async () => (asked.push(now()), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        now = () => recorder.now();
        const channel = new MemoryChannel();
        channel.fetchFile = () => new Promise(() => {});
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        yield* waker.add(yield* logHappening(said("a", 1_000, "alice", "a", { files: [{ name: "a.png", type: "image/png", url: "https://files.example/a.png" }] })));
        yield* advance(4_000, 1_000);
        assert.deepStrictEqual(asked, [3_000]);
      }),
    );
  });

  for (const first of ["edit", "copy without thread"] as const) {
    it.effect(`a reply whose first copy is ${first === "edit" ? "an edit" : "one without its thread"} shows in its thread, while a reply in another thread opens the pane`, () => {
      const asked: JudgeInput[] = [];
      return withCore({ judge: { judge: async (input) => (asked.push(input), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
        Effect.gen(function* () {
          const waker = yield* Waker;
          waker.setTarget(recorder.target());
          const inThread = (root: string) => ({ thread: `mem:#general/${root}`, threadRoot: `mem:#general/${root}` });
          yield* logHappening(said("A", 1_000, "alice", "topic A"));
          yield* logHappening(said("B", 2_000, "bob", "topic B"));
          yield* advance(5_000);
          const ask = said("r1", 5_000, "carol", "Coworker, please check", inThread("A"));
          if (first === "edit") yield* waker.add(yield* logHappening({ ...ask, kind: "edit" }));
          else {
            const { thread: _, threadRoot: __, ...bare } = ask;
            yield* waker.add(yield* logHappening(bare));
            yield* logHappening(ask);
          }
          yield* waker.add(yield* logHappening(said("r2", 5_100, "bob", "about B", inThread("B"))));
          yield* advance(3_000);
          const { events, placeView, threadPane } = asked[0]!;
          const text = (item: JudgeItem) => (item as JudgeMessage).text;
          assert.deepStrictEqual(placeView.map(text), ["topic A", "topic B"]);
          const replies = (placeView[0] as JudgeMessage).threadReplies?.map((each) => [(each as JudgeMessage).id, text(each)]);
          assert.deepStrictEqual(replies, [[events[0]!.message, "Coworker, please check"]]);
          assert.strictEqual(text(threadPane!.firstMessage), "topic B");
          assert.deepStrictEqual(threadPane!.replies.map(text), ["about B"]);
        }),
      );
    });
  }

  it.effect("a thread with a name and no first message in the log: the wake names it, and the judge shows it as a thread of its own", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { judge: async (input) => (asked.push(input), { related: 0.9, respond: 0.9 }) } }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const topic = { thread: "mem:#general/topic", threadRoot: "mem:#general/topic", threadName: "Deploys" };
        yield* logHappening({ kind: "system", at: 1_000, place: said("x", 0, "alice", "").place!, thread: "mem:#general/topic", threadName: "Deploys", fromMe: false, text: 'created the topic "Deploys"' });
        yield* advance(5_000);
        yield* waker.add(yield* logHappening(said("t1", 5_000, "alice", "deploy failed", topic)));
        yield* advance(3_000);
        const thread: JudgeThread = { id: "t1", time: localMinute(5_000), threadName: "Deploys", firstMessage: "not in the log", replies: { count: 1, by: ["alice"], last: localMinute(5_000), open: true } };
        assert.deepStrictEqual(asked[0]!.placeView, [thread]);
        assert.deepStrictEqual(asked[0]!.threadPane, {
          firstMessage: thread,
          replies: [{ id: "m1", new: true, time: localMinute(5_000), author: "alice", authorIs: "person", text: "deploy failed" }],
        });
        const [event] = recorder.wakes[0]!.wake.events;
        assert.strictEqual(event!.threadName, "Deploys");
        assert.strictEqual(event!.threadStart, undefined);
        assert.match(renderPlaceWake(recorder.wakes[0]!.wake, { used: 1000, window: 200_000, compactAt: 180_000 }), /thread mem:#general\/topic "Deploys"/);
        yield* waker.add(yield* logHappening({ kind: "system", at: 20_000, place: said("x", 0, "alice", "").place!, message: "mem:#general/n1", thread: "mem:#general/topic", person: { address: "mem:@alice", name: "alice" }, fromMe: false, text: "closed the topic" }));
        yield* advance(20_000);
        assert.deepStrictEqual(asked[1]!.events, [{ what: "system", where: "thread pane (thread of t1)", author: "alice", time: localMinute(20_000), text: "closed the topic" }]);
      }),
    );
  });
});

describe("stop", () => {
  it.effect("leaves waiting events undecided for the next start", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const event = yield* arrive("general", "wait");
        yield* waker.stop;
        yield* advance(10_000);
        assert.strictEqual(recorder.wakes.length, 0);
        assert.deepStrictEqual(yield* decisions([event.id]), [null]);
      }),
    ));
});

describe("the log", () => {
  it.effect("an edit older than the one logged (a backfill that read the message before a later edit) changes nothing", () =>
    withCore({}, () =>
      Effect.gen(function* () {
        const log = yield* MessageLog;
        const sent = message("general", "first", { at: 1_000 });
        yield* logHappening(sent);
        yield* logHappening({ ...sent, kind: "edit", at: 3_000, text: "third" });
        const [stale] = yield* log.apply("mem", "event-stale-edit", [{ ...sent, kind: "edit", at: 2_000, text: "second" }]);
        assert.strictEqual(stale, undefined);
        assert.deepStrictEqual(yield* log.message(sent.message!).pipe(Effect.map((row) => [row?.text, row?.edited_at])), ["third", 3_000]);
        yield* logHappening({ ...sent, kind: "edit", at: 3_000, text: "third, again" });
        assert.strictEqual((yield* log.message(sent.message!))?.text, "third, again");
      }),
    ));
});
