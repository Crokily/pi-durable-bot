import { readdirSync, readFileSync, rmSync } from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { JudgeAnswer, JudgeInput } from "../src/core/judge.ts";
import type { ChannelSink } from "../src/core/channel.ts";
import { Channels } from "../src/gateway/channels.ts";
import { FILE_WAIT_MS, MAX_FILE_BYTES } from "../src/gateway/files.ts";
import { MessageLog } from "../src/gateway/log.ts";
import { Waker } from "../src/gateway/waker.ts";
import type { PlaceWake } from "../src/core/wake.ts";
import type { Happening } from "../src/core/channel.ts";
import { renderPlaceWake } from "../src/bot/prompt.ts";
import { localDayTime, localTime } from "../src/core/time.ts";
import { advance, FILES_DIR, logHappening, MemoryChannel, message, type Recorder, settle, withCore } from "./support/core.ts";

// The waker on Effect's TestClock: the debounce and the judge's retries happen at exact times, without waiting.

/** Log a happening at the current test time and give it to the waker. */
const arrive = (place: string, text: string) =>
  Effect.gen(function* () {
    const waker = yield* Waker;
    const event = yield* logHappening(message(place, text));
    yield* waker.add(event);
    yield* settle;
    return event;
  });

/**
 * Let real work, such as writing files, finish while the TestClock stands still. Up to 5 seconds on the wall clock, not
 * a number of turns: on a slow machine a download takes more turns of the event loop.
 */
const settleUntil = (done: () => boolean) =>
  Effect.gen(function* () {
    const end = Date.now() + 5_000;
    while (!done() && Date.now() < end) yield* settle;
  });

/** For each event: "decided", or null while it waits for a decision. */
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
        // Without the file, the wake would go out at 3 s.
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
        // A stream: the size is known only as the bytes come.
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
        // Neither the file nor a part of it stays.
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
        // The same name, place and URL; only the message differs, and its address in letters and digits does not.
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
        // The edit takes out the first: the second is now first, with the same name.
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
        // Events at 0, 2, ..., 18 s; the one at 20 s came after the wake and starts the next group.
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
        // Recorded, but not handed to the bot, before the crash.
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
  /** A judge that says no, and counts how often it is asked. */
  const saysNo = () => {
    const judge = { asked: 0, judge: async () => ((judge.asked += 1), { related: 0, respond: 0 }) };
    return judge;
  };
  /** Something someone did with a message of the place #general. */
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
        // An ephemeral message, such as Slack's chat.postEphemeral, is never logged as a message: only its click comes.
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
        // The judge sees what the bot is responsible for and the new message.
        assert.strictEqual(judge.asked[0]!.input.responsibilities, "pricing");
        assert.strictEqual(judge.asked[0]!.input.conversation.find((message) => message.new)?.text, "the pricing page is wrong");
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
  /** A happening in #general at a time, by a person, with more fields. */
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

  it.effect("the place's last messages, an old thread's first and earlier messages, a message a reply answers, reactions, and no deleted message", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { judge: async (input) => (asked.push(input), { related: 0.9, respond: 0.9 }) } }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const inThread = { thread: "mem:#general/root", threadRoot: "mem:#general/root" };
        yield* logHappening(said("root", 1_000, "alice", "the release plan"));
        yield* logHappening(said("r1", 2_000, "helper", "looks good", inThread));
        yield* logHappening(said("old", 3_000, "carol", "an old question"));
        // 20 more messages push those out of the place's last 20; one of them is deleted.
        for (let i = 0; i < 20; i++) yield* logHappening(said(`c${i}`, 10_000 + i * 1_000, "dave", `chat ${i}`));
        yield* logHappening({ kind: "delete", at: 40_000, place: said("c19", 0, "dave", "").place!, message: "mem:#general/c19", fromMe: false });
        yield* logHappening({ ...said("root", 41_000, "carol", ":+1:"), kind: "reaction_added" });
        yield* advance(50_000);
        yield* waker.add(yield* logHappening(said("new", 50_000, "carol", "is it still on?", inThread)));
        yield* waker.add(yield* logHappening(said("answer", 51_000, "bob", "yes", { replyTo: "mem:#general/old" })));
        yield* advance(3_000);

        const input = asked[0]!;
        assert.deepStrictEqual(input.place, { name: "general", kind: "channel", description: "Releases" });
        assert.strictEqual(input.now, localDayTime(53_000));
        const texts = input.conversation.map((m) => `${m.id} ${m.new ? "new " : ""}${m.text}`);
        // The thread's first message and its earlier reply, the answered message, the place's last messages without the deleted one.
        assert.deepStrictEqual(texts, [
          "m1 the release plan",
          "m2 looks good",
          "m3 an old question",
          ...Array.from({ length: 19 }, (_, i) => `m${i + 4} chat ${i}`),
          "m23 new is it still on?",
          "m24 new yes",
        ]);
        assert.deepStrictEqual(input.conversation[0], { id: "m1", time: localTime(1_000), author: "alice", authorIs: "person", in: "channel", text: "the release plan", reactions: { ":+1:": ["carol"] } });
        assert.deepStrictEqual(input.conversation[1], { id: "m2", time: localTime(2_000), author: "helper", authorIs: "bot", thread: "m1", text: "looks good" });
        assert.deepStrictEqual(input.conversation.at(-1), { id: "m24", new: true, time: localTime(51_000), author: "bob", authorIs: "person", in: "channel", replyTo: "m3", text: "yes" });
        assert.deepStrictEqual(input.events, [
          { what: "new message", message: "m23", by: "carol", time: localTime(50_000) },
          { what: "new message", message: "m24", by: "bob", time: localTime(51_000) },
        ]);
        // The wake gives the thread's first message and the message a reply answers.
        const [inTheThread, reply] = recorder.wakes[0]!.wake.events;
        assert.deepStrictEqual(inTheThread!.threadStart, { fromMe: false, text: "the release plan", person: { address: "mem:@alice", name: "alice" } });
        assert.deepStrictEqual(reply!.replyTo, { message: "mem:#general/old", fromMe: false, text: "an old question", person: { address: "mem:@carol", name: "carol" } });
        const text = renderPlaceWake(recorder.wakes[0]!.wake, { used: 1000, window: 200_000, compactAt: 180_000 });
        assert.include(text, "  First message of the thread, by alice (mem:@alice): the release plan");
        assert.include(text, "  Reply to carol (mem:@carol), message mem:#general/old: an old question");
      }),
    );
  });

  it.effect("a thread with a name and no first message in the log: the wake names it, and the judge gives it an id of its own", () => {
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
        assert.deepStrictEqual(asked[0]!.conversation, [{ id: "m1", new: true, time: localTime(5_000), author: "alice", authorIs: "person", thread: "t1", threadName: "Deploys", text: "deploy failed" }]);
        const [event] = recorder.wakes[0]!.wake.events;
        assert.strictEqual(event!.threadName, "Deploys");
        assert.strictEqual(event!.threadStart, undefined);
        assert.match(renderPlaceWake(recorder.wakes[0]!.wake, { used: 1000, window: 200_000, compactAt: 180_000 }), /thread mem:#general\/topic "Deploys"/);
        // A notice in the topic, which is no message: the judge still sees which topic.
        yield* waker.add(yield* logHappening({ kind: "system", at: 20_000, place: said("x", 0, "alice", "").place!, message: "mem:#general/n1", thread: "mem:#general/topic", person: { address: "mem:@alice", name: "alice" }, fromMe: false, text: "closed the topic" }));
        yield* advance(20_000);
        assert.deepStrictEqual(asked[1]!.events, [{ what: "a notice from the platform", thread: "t1", threadName: "Deploys", by: "alice", time: localTime(20_000), text: "closed the topic" }]);
      }),
    );
  });
  it.effect("an edit and a reaction in an old thread: the judge sees the thread's earlier messages", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { judge: async (input) => (asked.push(input), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        const waker = yield* Waker;
        waker.setTarget(recorder.target());
        const inThread = { thread: "mem:#general/root", threadRoot: "mem:#general/root" };
        yield* logHappening(said("root", 1_000, "alice", "the release plan"));
        yield* logHappening(said("r1", 2_000, "bob", "which day?", inThread));
        yield* logHappening(said("r2", 3_000, "alice", "Friday", inThread));
        // 20 more messages in the place push the thread out of its last 20.
        for (let i = 0; i < 20; i++) yield* logHappening(said(`c${i}`, 10_000 + i * 1_000, "dave", `chat ${i}`));
        yield* advance(40_000);
        yield* waker.add(yield* logHappening({ ...said("r2", 40_000, "alice", "Saturday", inThread), kind: "edit" }));
        yield* advance(3_000);
        yield* waker.add(yield* logHappening({ ...said("r1", 50_000, "carol", ":+1:", inThread), kind: "reaction_added" }));
        yield* advance(3_000);
        for (const input of asked) {
          const texts = input.conversation.filter((m) => m.thread !== undefined || m.text === "the release plan").map((m) => m.text);
          assert.deepStrictEqual(texts, ["the release plan", "which day?", "Saturday"]);
        }
        assert.strictEqual(asked.length, 2);
        assert.deepStrictEqual(asked[0]!.events, [{ what: "edited the message", message: "m3", by: "alice", time: localTime(40_000) }]);
        assert.deepStrictEqual(asked[1]!.events, [{ what: "added a reaction", message: "m2", by: "carol", time: localTime(50_000), emoji: ":+1:" }]);
      }),
    );
  });

  it.effect("who the people are and what the bot works on: its names here, the other bots of this Pots, its children and timed wakes", () => {
    const asked: JudgeInput[] = [];
    return withCore({ judge: { judge: async (input) => (asked.push(input), { related: 0.1, respond: 0.1 }) } }, (recorder) =>
      Effect.gen(function* () {
        const channel = new MemoryChannel();
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        const waker = yield* Waker;
        waker.setTarget({
          ...recorder.target(),
          colleagues: async () => [{ name: "Helper", responsibilities: "Marketing", people: ["mem:@helper", "other:@helper"] }],
          work: async () => ({
            children: [
              { title: "fix the build", place: "mem:#general", at: "mem:#general/plan" },
              { title: "answer bob", place: "mem:#dm-bob" },
            ],
            wakes: [{ due: 90_000, note: "look in on the build fix" }],
          }),
        });
        // The log has the bot's own person with the platform's names for it.
        yield* logHappening(said("hello", 500, "bot", "hello", { person: { address: "mem:@bot", name: "Coworker", realName: "Coworker Bot", bot: true } }));
        yield* logHappening({ ...message("dm-bob", "hi", { person: "bob", at: 600 }) });
        yield* logHappening(said("plan", 1_000, "alice", "the build is red", { person: { address: "mem:@alice", name: "alice", realName: "Alice Smith", bot: false } }));
        yield* advance(2_000);
        yield* waker.add(yield* logHappening(said("more", 2_000, "helper", "I can post about it")));
        yield* advance(3_000);
        const input = asked[0]!;
        assert.deepStrictEqual(input.people, [
          { name: "Coworker", is: "me", alsoCalled: ["Coworker Bot"] },
          { name: "alice", is: "person", realName: "Alice Smith" },
          { name: "helper", is: "bot", responsibilities: "Marketing" },
        ]);
        assert.deepStrictEqual(input.work, {
          tasks: [
            { task: "fix the build", place: "this place", message: "m2" },
            { task: "answer bob", place: "dm-bob (dm)" },
          ],
          reminders: [{ due: localTime(90_000), note: "look in on the build fix" }],
        });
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
