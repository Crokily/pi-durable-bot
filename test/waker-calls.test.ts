import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ChannelSink, Happening, Scene } from "../src/core/channel.ts";
import { renderPlaceWake } from "../src/bot/prompt.ts";
import type { JudgeAnswer, JudgeInput } from "../src/core/judge.ts";
import { Channels } from "../src/gateway/channels.ts";
import { Waker } from "../src/gateway/waker.ts";
import { type CoreOptions, advance, logHappening, MemoryChannel, message, type Recorder, settle, withCore } from "./support/core.ts";

const YES: JudgeAnswer = { related: 1, respond: 1 };
const NO: JudgeAnswer = { related: 0, respond: 0 };

const inCall = (options: CoreOptions, body: (recorder: Recorder, channel: MemoryChannel) => Effect.Effect<void, unknown, Channels | Waker | Effect.Services<ReturnType<typeof logHappening>>>, scene?: Scene) =>
  withCore(options, (recorder) =>
    Effect.gen(function* () {
      const channel = new MemoryChannel();
      channel.live = { thinking: () => undefined, scene: async () => scene, picture: () => undefined, leave: async () => {} };
      yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
      (yield* Waker).setTarget(recorder.target());
      yield* body(recorder, channel);
    }),
  );

const say = (happening: Happening) =>
  Effect.gen(function* () {
    yield* (yield* Waker).add(yield* logHappening(happening));
    yield* settle;
    yield* settle;
  });

const goesOn = (first: Happening, text: string): Happening => ({ ...first, kind: "edit", text });
const answers = (...list: JudgeAnswer[]) => {
  const judge = { asked: [] as JudgeInput[], judge: async (input: JudgeInput) => (judge.asked.push(input), list[Math.min(judge.asked.length, list.length) - 1]!) };
  return judge;
};

describe("a live call", () => {
  it.effect("what is said is judged at once, also while the bot works there", () => {
    const judge = answers(NO, YES);
    return inCall({ judge }, (recorder) =>
      Effect.gen(function* () {
        recorder.working.add("mem:#call-1");
        yield* say(message("call-1", "I send you the contract", { person: "ann" }));
        yield* say(message("call-1", "what does the plan cost?"));
        assert.strictEqual(judge.asked.length, 2);
        assert.deepStrictEqual(recorder.wakes.map(({ wake, at }) => [wake.events.map((event) => event.text), at]), [[["what does the plan cost?"], 0]]);
      }),
    );
  });

  it.effect("the wake has who is in the call, and all that happened there since the last one, in one line of time", () => {
    const scene: Scene = { inside: true, people: ["Ann"], sends: "said aloud", recordings: [] };
    return inCall(
      { judge: answers(YES, NO) },
      (recorder) =>
        Effect.gen(function* () {
          const asked = message("call-1", "what does the plan cost?");
          const came = (kind: "join" | "leave", person: string): Happening => ({ ...message("call-1", "", { person }), kind, message: undefined, text: undefined }) as Happening;
          const mine = message("call-1", "twenty thousand, and the most of it", { fromMe: true, person: "bot" });
          const day = message("call-1", "we meet on Thursday", { person: "ann" });
          yield* say(asked);
          yield* logHappening(mine);
          yield* say(came("join", "bob"));
          yield* say(day);
          yield* logHappening({ ...mine, kind: "edit", text: "twenty thousand … (stopped here)" });
          yield* say({ ...message("call-1", "Bob started presenting"), kind: "system", message: undefined, person: undefined } as Happening);
          yield* say(goesOn(day, "we meet on Friday"));
          yield* say(goesOn(asked, "what does the new plan cost?"));
          yield* say(came("leave", "bob"));
          yield* say({ ...message("call-1", "are you still there?"), mentionsMe: true });
          const { wake } = recorder.wakes.at(-1)!;
          assert.deepStrictEqual(wake.scene, scene);
          assert.deepStrictEqual(wake.since?.newest.map(({ kind, person, fromMe, text, changed }) => [kind, fromMe ? "me" : person?.name, text, changed]), [
            ["join", "bob", undefined, undefined],
            ["edit", "me", "twenty thousand … (stopped here)", undefined],
            ["system", undefined, "Bob started presenting", undefined],
            ["edit", "ann", "we meet on Friday", undefined],
            ["edit", "alice", "what does the new plan cost?", true],
            ["leave", "bob", undefined, undefined],
          ]);
          assert.deepStrictEqual(wake.events.map(({ text }) => text), ["are you still there?"]);
        }),
      scene,
    );
  });

  it.effect("one word that takes a request back reaches the bot, also while it works on it", () => {
    const ask = message("call-1", "send the offer to the client");
    return inCall({ judge: answers(YES) }, (recorder) =>
      Effect.gen(function* () {
        yield* say(ask);
        recorder.working.add("mem:#call-1");
        yield* say(goesOn(ask, "send the offer to the client no"));
        assert.deepStrictEqual(recorder.wakes.map(({ wake }) => wake.events.map(({ text }) => text)), [["send the offer to the client"], ["send the offer to the client no"]]);
      }),
    );
  });

  it.effect("what is said while the judge decides is judged next, a message that went on once, with its newest words", () => {
    let answer = (_: JudgeAnswer) => {};
    const asked: JudgeInput[] = [];
    const judge = { judge: async (input: JudgeInput) => (asked.push(input), asked.length === 1 ? new Promise<JudgeAnswer>((resolve) => (answer = resolve)) : YES) };
    const second = message("call-1", "could you open the");
    return inCall({ judge }, (recorder) =>
      Effect.gen(function* () {
        yield* say(message("call-1", "the contract is ready", { person: "ann" }));
        yield* say(second);
        yield* say(goesOn(second, "could you open the plan for us?"));
        assert.strictEqual(asked.length, 1);
        answer(NO);
        yield* advance(0);
        yield* advance(0);
        assert.strictEqual(asked.length, 2);
        assert.deepStrictEqual(recorder.wakes.map(({ wake }) => wake.events.map((event) => event.text)), [["could you open the plan for us?"]]);
      }),
    );
  });

  it.effect("a wake shows what a message has become while the judge decided, and those words do not wake again", () => {
    let answer = (_: JudgeAnswer) => {};
    let asked = 0;
    const judge = { judge: async () => (++asked === 1 ? new Promise<JudgeAnswer>((resolve) => (answer = resolve)) : YES) };
    const first = message("call-1", "could you open");
    return inCall({ judge }, (recorder) =>
      Effect.gen(function* () {
        yield* say(first);
        yield* say(goesOn(first, "could you open the plan?"));
        yield* say(message("call-1", "and close the door", { person: "ann" }));
        answer(YES);
        yield* advance(0);
        yield* advance(0);
        const told = () => recorder.wakes.map(({ wake }) => wake.events.map((event) => event.text));
        assert.deepStrictEqual(told(), [["could you open the plan?"], ["and close the door"]]);
        assert.isUndefined(recorder.wakes[0]!.wake.since);
        yield* say(goesOn(first, "could you open the plan? no, the other one"));
        assert.deepStrictEqual(told().slice(2), [["could you open the plan? no, the other one"]]);
      }),
    );
  });

  it.effect("without a judge, the bot's own model judges a call; other places wake as before", () => {
    const callJudge = answers(NO);
    return inCall({ callJudge }, (recorder) =>
      Effect.gen(function* () {
        yield* say(message("call-1", "I send you the contract"));
        yield* say(message("general", "I send you the contract"));
        yield* advance(3_000, 500);
        assert.strictEqual(callJudge.asked.length, 1);
        assert.deepStrictEqual(recorder.wakes.map(({ wake }) => wake.place.address), ["mem:#general"]);
      }),
    );
  });

  it.effect("the wake says whose judgment it is, and why the judge gave none", () => {
    const first = (options: CoreOptions) =>
      Effect.gen(function* () {
        let why = "";
        yield* inCall(options, (recorder) => Effect.gen(function* () {
          yield* say(message("call-1", "what does the plan cost?"));
          yield* advance(20_000, 500);
          why = renderPlaceWake(recorder.wakes[0]!.wake, { used: 1, window: 2, compactAt: 2 }).split("\n")[0]!;
        }));
        return why;
      });
    return Effect.gen(function* () {
      const own = answers(YES);
      assert.match(yield* first({ judge: answers(YES) }), /no mention\. The judge found/);
      assert.match(yield* first({ callJudge: own }), /Your own model, which judges this call because you have no judge set, found/);
      assert.match(yield* first({ judge: { judge: async () => Promise.reject(new Error("429 quota used up")) }, callJudge: own }), /The judge could not decide this time \(.*429 quota used up.*\), so your own model judges this call\. It found/);
    });
  });

  it.effect("a judge that fails or hangs does not keep a question waiting: the bot's own model judges", () =>
    Effect.gen(function* () {
      for (const judge of [async () => Promise.reject(new Error("503")), () => new Promise<never>(() => {})])
        yield* inCall({ judge: { judge }, callJudge: answers(YES) }, (recorder) =>
          Effect.gen(function* () {
            yield* say(message("call-1", "what does the plan cost?"));
            yield* advance(8_000, 500);
            assert.strictEqual(recorder.wakes.length, 1);
          }),
        );
    }));

  it.effect("ten minutes of talk with a judge that fails: the bot's own model is asked as often as it said, and at once at the words it named", () => {
    let asked = 0;
    const judge = { judge: async () => (asked++, Promise.reject(new Error("429"))) };
    const again = { inMs: 30_000, words: ["抛弃", "cost"] };
    const callJudge = { asked: [] as JudgeInput[], judge: async (input: JudgeInput) => (callJudge.asked.push(input), /抛弃/.test(JSON.stringify(input)) ? { ...YES, again } : { ...NO, again }) };
    return inCall({ judge, callJudge }, (recorder) =>
      Effect.gen(function* () {
        for (let n = 0; n < 120; n++) {
          yield* say(message("call-1", `sentence ${n}`, { person: "ann" }));
          yield* advance(5_000, 1_000);
        }
        assert.strictEqual(recorder.wakes.length, 0);
        assert.isAtLeast(callJudge.asked.length, 18);
        assert.isAtMost(callJudge.asked.length, 22);
        assert.isAtMost(asked, 22);
        const at = recorder.now();
        yield* say(message("call-1", "抛弃，把计划投屏"));
        yield* advance(0);
        assert.deepStrictEqual(recorder.wakes.map(({ at }) => at), [at]);
        const { events, since } = recorder.wakes[0]!.wake;
        const heard = [...(since?.newest.map(({ text }) => text) ?? []), ...events.map(({ text }) => text)];
        for (let n = 0; n < 120; n++) assert.include(heard, `sentence ${n}`);
      }),
    );
  });

  it.effect("when no judge answers at all, everything comes to the bot, as in other places", () => {
    const fails = { judge: async () => Promise.reject(new Error("429")) };
    return inCall({ judge: fails, callJudge: fails }, (recorder) =>
      Effect.gen(function* () {
        yield* say(message("call-1", "the contract is ready", { person: "ann" }));
        assert.deepStrictEqual(recorder.wakes.map(({ wake }) => [wake.events.map(({ text }) => text), wake.judged && "error" in wake.judged]), [[["the contract is ready"], true]]);
      }),
    );
  });

  it.effect("after the bot has spoken, its own model is asked at once again", () => {
    const callJudge = answers({ ...NO, again: { inMs: 60_000, words: [] } });
    return inCall({ callJudge }, () =>
      Effect.gen(function* () {
        for (let n = 0; n < 4; n++) yield* say(message("call-1", `sentence ${n}`));
        assert.strictEqual(callJudge.asked.length, 1);
        yield* (yield* Waker).ownMessage("mem:#call-1", 0);
        yield* say(message("call-1", "and that one?"));
        assert.strictEqual(callJudge.asked.length, 2);
        assert.strictEqual(callJudge.asked[1]!.events.length, 4);
      }),
    );
  });
});
