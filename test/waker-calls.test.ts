import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ChannelSink, Happening, Heard, LiveCalls, Scene, StoodBack } from "../src/core/channel.ts";
import { renderPlaceWake } from "../src/bot/prompt.ts";
import type { JudgeAnswer, JudgeInput } from "../src/core/judge.ts";
import { Channels } from "../src/gateway/channels.ts";
import { Waker } from "../src/gateway/waker.ts";
import { type CoreOptions, advance, logHappening, MemoryChannel, message, type Recorder, settle, withCore } from "./support/core.ts";

const YES: JudgeAnswer = { related: 1, respond: 1 };
const NO: JudgeAnswer = { related: 0, respond: 0 };

const LIVE: LiveCalls = {
  thinking: () => undefined,
  scene: async () => undefined,
  picture: () => undefined,
  leave: async () => {},
  spokenAloud: (message) => !message.includes("/typed-"),
  speaksOn: async () => false,
  decided: () => {},
  runEnded: () => {},
  stoodBack: () => undefined,
  comesBack: async () => {},
};

const inCall = (options: CoreOptions, body: (recorder: Recorder, channel: MemoryChannel) => Effect.Effect<void, unknown, Channels | Waker | Effect.Services<ReturnType<typeof logHappening>>>, scene?: Scene) =>
  withCore(options, (recorder) =>
    Effect.gen(function* () {
      const channel = new MemoryChannel();
      channel.live = { ...LIVE, scene: async () => scene };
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

const texts = ({ wakes }: Recorder) => wakes.map(({ wake }) => wake.events.map(({ text }) => text));
const typed = (text: string): Happening => {
  const said = message("call-1", `(typed in the chat) ${text}`);
  return { ...said, message: said.message!.replace("/m", "/typed-") };
};

describe("someone who has not finished", () => {
  const talk = (options: CoreOptions, body: (recorder: Recorder, speaking: Set<string>, decided: [Heard[], boolean][]) => ReturnType<Parameters<typeof inCall>[1]>) =>
    inCall(options, (recorder, channel) => {
      const speaking = new Set<string>();
      const decided: [Heard[], boolean][] = [];
      channel.live = {
        ...channel.live!,
        speaksOn: async ({ person }) => speaking.has(person!),
        decided: (words, woke) => void decided.push([[...words], woke]),
      };
      return body(recorder, speaking, decided);
    });
  const half = () => message("call-1", "could you open the plan that we");

  it.effect("wakes the bot once, with all of it", () => {
    const judge = answers(YES);
    return talk({ judge }, (recorder, speaking, decided) =>
      Effect.gen(function* () {
        const first = half();
        speaking.add("mem:@alice");
        yield* say(first);
        yield* advance(3_000, 200);
        assert.deepStrictEqual(texts(recorder), []);
        speaking.clear();
        yield* say({ ...goesOn(first, "could you open the plan that we made on Friday?"), at: 3_000 });
        yield* advance(20_000, 200);
        assert.deepStrictEqual(texts(recorder), [["could you open the plan that we made on Friday?"]]);
        assert.strictEqual(judge.asked.length, 2);
        assert.deepStrictEqual(decided.map(([words, woke]) => [words.map(({ message, at }) => [message, at]), woke]), [[[[first.message, 3_000]], true]]);
      }),
    );
  });

  it.effect("does not wake it when all of it is not for the bot", () =>
    talk({ judge: answers(YES, NO) }, (recorder, speaking, decided) =>
      Effect.gen(function* () {
        const first = half();
        speaking.add("mem:@alice");
        yield* say(first);
        speaking.clear();
        yield* say(goesOn(first, "could you open the plan that we made, Ann?"));
        yield* advance(20_000, 200);
        assert.deepStrictEqual(texts(recorder), []);
        assert.deepStrictEqual(decided.map(([, woke]) => woke), [false]);
      }),
    ));

  it.effect("the call hears what was decided on a voice without words, too", () =>
    talk({ judge: answers(NO) }, (_recorder, _speaking, decided) =>
      Effect.gen(function* () {
        const { message: _, ...lost } = message("call-1", "(someone spoke here, and Meet wrote no words for it; the second ear failed)");
        yield* say({ ...lost, kind: "system", at: 3_000 });
        assert.deepStrictEqual(decided, [[[{ at: 3_000 }], false]]);
      }),
    ));

  it.effect("wakes it as soon as they are silent when no more words come, and someone who has finished at once", () =>
    talk({ judge: answers(YES) }, (recorder, speaking) =>
      Effect.gen(function* () {
        speaking.add("mem:@alice");
        yield* say(half());
        yield* advance(2_000, 200);
        speaking.clear();
        yield* advance(1_000, 200);
        yield* say({ ...message("call-1", "and the price?", { person: "bob" }), at: 3_000 });
        assert.deepStrictEqual(recorder.wakes.map(({ wake, at }) => [wake.events[0]!.person?.name, at]), [["alice", 2_200], ["bob", 3_000]]);
      }),
    ));

  it.effect.each([
    ["the judge finds the rest needs the bot, too", async () => YES],
    ["the judge does not answer about the rest", () => new Promise<JudgeAnswer>(() => {})],
  ] as const)("is waited for ten seconds at most, when %s", ([, second]) => {
    let asked = 0;
    return talk({ judge: { judge: async () => (asked++ ? second() : YES) } }, (recorder, speaking) =>
      Effect.gen(function* () {
        const first = half();
        speaking.add("mem:@alice");
        yield* say(first);
        yield* advance(4_000, 200);
        yield* say({ ...goesOn(first, "could you open the plan that we made and then"), at: 4_000 });
        yield* advance(12_000, 200);
        assert.deepStrictEqual(recorder.wakes.map(({ wake, at }) => [wake.events.map(({ text }) => text), at]), [[["could you open the plan that we made and then"], 10_000]]);
      }),
    );
  });

  it.effect("holds back nothing that is typed, and what was held goes with it", () =>
    talk({ judge: answers(YES) }, (recorder, speaking) =>
      Effect.gen(function* () {
        speaking.add("mem:@alice");
        yield* say(half());
        assert.deepStrictEqual(texts(recorder), []);
        yield* say(typed("the plan is in the folder"));
        assert.deepStrictEqual(texts(recorder), [["could you open the plan that we", "(typed in the chat) the plan is in the folder"]]);
        yield* advance(20_000, 200);
        assert.strictEqual(recorder.wakes.length, 1);
      }),
    ));

  it.effect("wakes the bot once when the rest came while the judge decided about the middle", () => {
    let answer = (_: JudgeAnswer) => {};
    let asked = 0;
    const judge = { judge: async () => (++asked === 2 ? new Promise<JudgeAnswer>((resolve) => (answer = resolve)) : YES) };
    return talk({ judge }, (recorder, speaking) =>
      Effect.gen(function* () {
        const first = half();
        speaking.add("mem:@alice");
        yield* say(first);
        yield* say(goesOn(first, "could you open the plan that we made"));
        yield* say(goesOn(first, "could you open the plan that we made on Friday?"));
        speaking.clear();
        answer(YES);
        yield* advance(20_000, 200);
        assert.deepStrictEqual(texts(recorder), [["could you open the plan that we made on Friday?"]]);
      }),
    );
  });

  it.effect("wakes the bot once when the rest came as new captions while the judge decided, and typed words stay apart", () => {
    let answer = (_: JudgeAnswer) => {};
    let asked = 0;
    const judge = { judge: async () => (++asked === 1 ? new Promise<JudgeAnswer>((resolve) => (answer = resolve)) : YES) };
    return talk({ judge }, (recorder) =>
      Effect.gen(function* () {
        yield* say(half());
        yield* say(message("call-1", "we made on Friday?"));
        yield* say(message("call-1", "the soup is hot", { person: "ann" }));
        yield* say(typed("and the notes, please"));
        answer(YES);
        yield* advance(20_000, 200);
        assert.deepStrictEqual(texts(recorder), [["could you open the plan that we", "we made on Friday?"], ["the soup is hot", "(typed in the chat) and the notes, please"]]);
      }),
    );
  });

  it.effect("is waited for ten seconds at most, also while something else is judged", () => {
    let asked = 0;
    return talk({ judge: { judge: async () => (asked++ ? new Promise<JudgeAnswer>(() => {}) : YES) } }, (recorder, speaking) =>
      Effect.gen(function* () {
        speaking.add("mem:@alice");
        yield* say(half());
        yield* advance(9_000, 200);
        yield* say({ ...typed("the coffee is ready, Ann"), at: 9_000 });
        yield* advance(12_000, 200);
        assert.deepStrictEqual(recorder.wakes.map(({ wake, at }) => [wake.events[0]!.text, at]), [["could you open the plan that we", 10_000]]);
      }),
    );
  });

  it.effect("is waited for without a judge, too", () =>
    talk({}, (recorder, speaking) =>
      Effect.gen(function* () {
        const first = half();
        speaking.add("mem:@alice");
        yield* say(first);
        speaking.clear();
        yield* say(goesOn(first, "could you open the plan that we made?"));
        yield* advance(1_000, 200);
        assert.deepStrictEqual(texts(recorder), [["could you open the plan that we made?"]]);
      }),
    ));
});

describe("a bot that has stepped back", () => {
  const steppedBack = (options: CoreOptions, body: (recorder: Recorder, live: { back?: StoodBack | undefined; speaking?: string }, judge: ReturnType<typeof answers>) => ReturnType<Parameters<typeof inCall>[1]>, list: JudgeAnswer[] = [NO]) => {
    const judge = answers(...list);
    return inCall({ judge, settings: { judgeThreshold: 0.35 }, ...options }, (recorder, channel) => {
      const live: { back?: StoodBack | undefined; speaking?: string } = { back: { since: 1_000, names: ["Bob", "鲍勃"] } };
      const more: Partial<LiveCalls> = {
        scene: async () => ({ inside: true, people: ["Ann"], sends: "said aloud", recordings: [], ...(live.back ? { stoodBack: live.back } : {}) }),
        stoodBack: () => live.back,
        speaksOn: async ({ person }) => person === live.speaking,
        comesBack: async (_, since) => {
          if (live.back?.since === since) live.back = undefined;
        },
      };
      channel.live = { ...channel.live!, ...more };
      return body(recorder, live, judge);
    });
  };
  const at = 2_000;
  const first = ({ wakes }: Recorder, wake = 0) => renderPlaceWake(wakes[wake]!.wake, { used: 1, window: 2, compactAt: 2 }).split("\n")[0]!;
  const fromThePage = { ...message("call-1", "Bob, your microphone is off", { at }), mentionsMe: true, kind: "system", message: undefined, person: undefined } as Happening;

  it.effect("is woken by its name at once, without the judge, and is back then", () =>
    Effect.gen(function* () {
      for (const words of ["okay bob, what do you think", "那让鲍勃看看吧", "Bob's plan"])
        yield* steppedBack({}, (recorder, live, judge) =>
          Effect.gen(function* () {
            yield* say(message("call-1", words, { at }));
            assert.deepStrictEqual(texts(recorder), [[words]]);
            assert.strictEqual(judge.asked.length, 0);
            assert.match(first(recorder), /^\[wake\] someone said your name in the call\. You had stepped back at .*; that is over now$/);
            assert.isUndefined(live.back);
            yield* say(message("call-1", "bob is a nice name", { at }));
            assert.strictEqual(judge.asked.length, 1);
            assert.strictEqual(recorder.wakes.length, 1);
          }),
        );
    }));

  it.effect("is woken once by its name, with all of what that person says, and without the judge", () =>
    steppedBack({}, (recorder, live, judge) =>
      Effect.gen(function* () {
        live.speaking = "mem:@alice";
        const called = message("call-1", "Bob", { at });
        yield* say(called);
        yield* advance(2_000, 200);
        assert.deepStrictEqual(texts(recorder), []);
        delete live.speaking;
        yield* say({ ...goesOn(called, "Bob, when is our next meeting?"), at: 4_000 });
        yield* advance(20_000, 200);
        assert.deepStrictEqual(texts(recorder), [["Bob, when is our next meeting?"]]);
        assert.strictEqual(judge.asked.length, 0);
        assert.match(first(recorder), /someone said your name in the call/);
        assert.isUndefined(live.back);
      }),
    ));

  const hangs = { judge: () => new Promise<JudgeAnswer>(() => {}) };
  it.effect.each([
    ["the judge finds the rest is not for it", {}],
    ["nobody judges the rest in time", { judge: hangs, callJudge: hangs }],
  ] as const)("is not woken by a name that the captions have corrected away, when %s", ([, options]) =>
    steppedBack(options, (recorder, live) =>
      Effect.gen(function* () {
        live.speaking = "mem:@alice";
        const misheard = message("call-1", "Bob", { at });
        yield* say(misheard);
        delete live.speaking;
        yield* say({ ...goesOn(misheard, "pop the balloon"), at: 3_000 });
        yield* advance(20_000, 200);
        assert.deepStrictEqual(texts(recorder), []);
        assert.isDefined(live.back);
      }),
    ));

  it.effect("is woken by typed words with its name, too, and not by a part of another word, nor by what was said before it stepped back", () =>
    steppedBack({}, (recorder, _, judge) =>
      Effect.gen(function* () {
        const before = message("call-1", "step back please", { at: 500 });
        yield* say(before);
        yield* say({ ...goesOn(before, "Bob, step back please"), at });
        yield* say(message("call-1", "the bobbin is on the table", { at }));
        assert.strictEqual(judge.asked.length, 3);
        assert.deepStrictEqual(texts(recorder), []);
        yield* say({ ...typed("Bob?"), at });
        assert.deepStrictEqual(texts(recorder), [["(typed in the chat) Bob?"]]);
      }),
    ));

  it.effect("is woken without its name only when the judge is sure that both hold, and still stands back then, until it answers", () => {
    const list = [{ related: 0.9, respond: 0.4 }, { related: 0.4, respond: 0.9 }, { related: 0.5, respond: 0.5 }, { related: 0.4, respond: 0.4 }];
    return steppedBack(
      {},
      (recorder, live) =>
        Effect.gen(function* () {
          for (const words of ["one", "two", "three", "four"]) yield* say(message("call-1", words, { at }));
          assert.deepStrictEqual(texts(recorder), [["three"]]);
          assert.match(first(recorder), /found that .* \(related 0\.50, respond 0\.50\)\. You have stepped back at .*; that ends when you say or show something in the call$/);
          live.back = undefined;
          yield* say(message("call-1", "five", { at }));
          assert.deepStrictEqual(texts(recorder), [["three"], ["five"]]);
        }),
      list,
    );
  });

  it.effect("is back when its name is said while it works there, and not by anything else that comes then", () =>
    steppedBack(
      {},
      (recorder, live) =>
        Effect.gen(function* () {
          recorder.working.add("mem:#call-1");
          yield* say(message("call-1", "could you turn it on", { at }));
          yield* say(fromThePage);
          for (const wake of [0, 1]) assert.match(first(recorder, wake), /^\[new events\] .*\. You have stepped back at/);
          assert.isDefined(live.back);
          yield* say(message("call-1", "I mean you, Bob", { at }));
          assert.match(first(recorder, 2), /^\[new events\] .*\. You had stepped back at .*; that is over now$/);
          assert.isUndefined(live.back);
        }),
      [YES],
    ));

  it.effect("is back when its name and something else that wakes it come together", () => {
    let answer = (_: JudgeAnswer) => {};
    const judge = { judge: () => new Promise<JudgeAnswer>((resolve) => (answer = resolve)) };
    return steppedBack({ judge }, (recorder, live) =>
      Effect.gen(function* () {
        yield* say(message("call-1", "the lamp is broken", { at }));
        yield* say(message("call-1", "Bob, can you hear us?", { at }));
        yield* say(fromThePage);
        answer(NO);
        yield* settle;
        yield* settle;
        assert.deepStrictEqual(texts(recorder), [["Bob, can you hear us?", "Bob, your microphone is off"]]);
        assert.match(first(recorder), /^\[wake\] something in the call that concerns you\. You had stepped back at .*; that is over now$/);
        assert.isUndefined(live.back);
      }),
    );
  });

  it.effect("is not woken by everything when nobody is there to judge or every judge fails, and still by its name", () =>
    Effect.gen(function* () {
      const fails = { judge: async () => Promise.reject(new Error("429")) };
      for (const options of [{}, { judge: fails, callJudge: fails }])
        yield* inCall(options, (recorder, channel) =>
          Effect.gen(function* () {
            channel.live = { ...channel.live!, stoodBack: () => ({ since: 1_000, names: ["Bob"] }) };
            yield* say(message("call-1", "the lamp is broken", { at }));
            assert.deepStrictEqual(texts(recorder), []);
            yield* say(message("call-1", "Bob, are you there?", { at }));
            assert.deepStrictEqual(texts(recorder), [["Bob, are you there?"]]);
            assert.deepStrictEqual(recorder.wakes[0]!.wake.since?.newest.map(({ text }) => text), ["the lamp is broken"]);
          }),
        );
    }));

  it.effect("does not wait for its name with a judge that wanted to be asked later, nor for what is said when it is back", () => {
    const callJudge = answers({ ...NO, again: { inMs: 60_000, words: [] } }, YES);
    return steppedBack({ judge: undefined, callJudge } as CoreOptions, (recorder) =>
      Effect.gen(function* () {
        yield* say(message("call-1", "the lamp is broken", { at }));
        yield* say(message("call-1", "Bob?", { at }));
        yield* say(message("call-1", "what does the plan cost?", { at }));
        assert.deepStrictEqual(texts(recorder), [["Bob?"], ["what does the plan cost?"]]);
      }),
    );
  });

  it.effect("is still that for words that wait when Pots starts, before its call is there again", () =>
    withCore({ judge: answers({ related: 0.4, respond: 0.4 }), settings: { judgeThreshold: 0.35 } }, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        yield* say(message("call-1", "turn that lamp on", { at }));
        const channel = new MemoryChannel();
        channel.live = { ...LIVE, stoodBack: () => ({ since: 1_000, names: ["Bob"] }) };
        yield* (yield* Channels).connect([channel], () => ({}) as ChannelSink);
        yield* advance(5_000, 500);
        assert.deepStrictEqual(texts(recorder), []);
      }),
    ));
});
