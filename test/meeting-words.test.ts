import "../kit/meeting/utterances.js";
import { describe, expect, test } from "vitest";
import { sameWords, sentences, voiceOf } from "../src/channels/meeting/voice.ts";

interface Out {
  readonly e: string;
  readonly id?: number;
  readonly who: string;
  readonly text?: string;
  readonly at: number;
  readonly from?: number;
}
interface Cutter {
  voice(who: string, at: number): void;
  sound(at: number): void;
  caption(caption: { id: number; who: string; text: string }, at: number): void;
  tick(at: number): void;
  between(): void;
  standsBack(on: boolean): void;
}
const { potsUtterances } = globalThis as unknown as { potsUtterances: (emit: (event: Out) => void) => Cutter };

type Step = readonly [from: number, to: number, kind: "sound" | "mark" | "text" | "between" | "back", ...rest: readonly (string | number)[]];

function run(steps: readonly Step[], until: number): Out[] {
  const out: Out[] = [];
  const cutter = potsUtterances((event) => out.push(event));
  for (let now = 0; now <= until; now += 50) {
    for (const [from, to, kind, who, text, id] of steps) {
      if (now < from || now > to) continue;
      if (kind === "sound") cutter.sound(now);
      else if (kind === "between") cutter.between();
      else if (kind === "back") cutter.standsBack(who === "on");
      else if (kind === "mark") cutter.voice(String(who), now);
      else if (now === from) cutter.caption({ id: Number(id ?? 1), who: String(who), text: String(text) }, now);
    }
    cutter.tick(now);
  }
  return out;
}

describe("what is said is cut into messages", () => {
  test("a sentence is a message half a second after the room is quiet, not when the text has stood still for long", () => {
    const out = run([[1_000, 3_000, "sound"], [1_500, 1_500, "text", "ann", "we start"], [2_900, 2_900, "text", "ann", "we start on Friday"]], 6_000);
    expect(out).toMatchObject([{ e: "message", who: "ann", text: "we start on Friday", at: 3_500 }]);
  });

  test("while the room is loud, a text that has stood still for two seconds is a message", () => {
    const out = run([[0, 9_000, "sound"], [1_000, 1_000, "text", "ann", "we start on Friday"]], 6_000);
    expect(out).toMatchObject([{ e: "message", text: "we start on Friday", at: 3_000 }]);
  });

  test("a sign that Meet adds at the end of the words does not go out again, and one inside a number does", () => {
    const corrected = (from: string, to: string) =>
      run([[0, 1_000, "sound"], [900, 900, "text", "ann", from], [3_000, 3_000, "text", "ann", to]], 6_000).map(({ e, text }) => [e, text]);
    for (const sign of [".", "?", "…", "……"]) expect(corrected("we take 15", `We take 15${sign}`)).toEqual([["message", "we take 15"]]);
    expect(corrected("we take 15", "We take 1.5")).toEqual([["message", "we take 15"], ["edit", "We take 1.5"]]);
    expect(corrected("well move", "We'll move")).toEqual([["message", "well move"], ["edit", "We'll move"]]);
    expect(corrected("it costs 3,000 now", "it costs 3,000 now and then")).toEqual([["message", "it costs 3,000 now"], ["edit", "it costs 3,000 now and then"]]);
  });

  test("while the bot stands back, words that begin after a pause are a message of their own, and the rest of a name or its correction is not", () => {
    const heard = (first: string, second: readonly string[], begins: number, back = "on") =>
      run(
        [[0, 0, "back", back], [0, 1_000, "sound"], [900, 900, "text", "ann", first], [begins, begins + 400 * second.length, "sound"], ...second.map((text, n): Step => [begins + 400 * n, begins + 400 * n, "text", "ann", text])],
        begins + 400 * second.length + 3_000,
      ).map(({ e, text }) => [e, text]);
    const lamp = "the lamp is broken";
    expect(heard(lamp, [`${lamp} well`, `${lamp} well where were we`], 3_000)).toEqual([["message", lamp], ["message", "well where were we"]]);
    expect(heard(lamp, [`${lamp} well`, `${lamp} well where were we`], 3_000, "off")).toEqual([["message", lamp], ["edit", `${lamp} well where were we`]]);
    expect(heard("我一会儿去搬。", ["我一会儿去斑你", "我一会儿去斑你还在吗"], 3_000)).toEqual([["message", "我一会儿去搬。"], ["edit", "我一会儿去"], ["message", "斑你还在吗"]]);
    expect(heard("先放那儿", ["先放那，可", "先放那，可莉在吗"], 3_000)).toEqual([["message", "先放那儿"], ["edit", "先放那，"], ["message", "可莉在吗"]]);
    expect(heard("四点", ["四点好", "下午四点好"], 3_000)).toEqual([["message", "四点"], ["edit", "下午四点好"]]);
    const rest = "，能不能帮我查一下明天的天气";
    const long = Array.from({ length: rest.length }, (_, n) => `那个可莉${rest.slice(0, n + 1)}`);
    for (const [first, second] of [["那个可", long], ["Mary", ["Mary Ann", "Mary Ann are you there"]], ["Bob", ["Bobby", "Bobby can you help"]]] as const)
      expect(heard(first, second, 1_550)).toEqual([["message", first], ["edit", second.at(-1)]]);
  });

  test("what someone says after the bot has answered is a new message", () => {
    const out = run(
      [
        [0, 1_000, "sound"],
        [900, 900, "text", "ann", "who does the app"],
        [3_000, 3_000, "between"],
        [6_000, 7_000, "sound"],
        [6_900, 6_900, "text", "ann", "who does the app tell us a story"],
      ],
      9_000,
    );
    expect(out.map(({ e, id, text }) => [e, id, text])).toEqual([
      ["message", 1, "who does the app"],
      ["message", 2, "tell us a story"],
    ]);
  });

  test("someone who goes on after a pause goes on in the same message, and what Meet corrects goes out again, corrected", () => {
    const out = run(
      [
        [0, 1_000, "sound"],
        [900, 900, "text", "ann", "we start"],
        [2_000, 3_000, "sound"],
        [2_900, 2_900, "text", "ann", "we start on Friday"],
        [4_500, 4_500, "text", "ann", "We start on Fridays"],
        [6_000, 6_000, "text", "ann", "We start, on Fridays."],
      ],
      8_000,
    );
    expect(out.map(({ e, id, text }) => [e, id, text])).toEqual([
      ["message", 1, "we start"],
      ["edit", 1, "we start on Friday"],
      ["edit", 1, "We start on Fridays"],
    ]);
  });

  test.each(["算了", "别", "不用", "No"])("one or two words after a pause are said too: %s", (word) => {
    const out = run([[0, 1_000, "sound"], [900, 900, "text", "ann", "把这个报价发给客户"], [3_000, 3_300, "sound"], [3_300, 3_300, "text", "ann", `把这个报价发给客户 ${word}`]], 6_000);
    expect(out.map(({ e, text }) => [e, text])).toEqual([
      ["message", "把这个报价发给客户"],
      ["edit", `把这个报价发给客户 ${word}`],
    ]);
  });

  test("when someone else has spoken in between, one more letter is given, and a correction goes to the message it corrects", () => {
    const steps: Step[] = [
      [0, 1_000, "sound"],
      [900, 900, "text", "ann", "it costs fifteen", 1],
      [2_000, 3_000, "sound"],
      [2_900, 2_900, "text", "bob", "fine", 2],
    ];
    expect(run([...steps, [4_000, 4_000, "text", "ann", "it costs fifteens", 1]], 6_000).map(({ e, id, text }) => [e, id, text]).at(-1)).toEqual(["message", 3, "s"]);
    const out = run([...steps, [4_000, 4_000, "text", "ann", "it costs fifty", 1], [7_000, 8_000, "sound"], [7_900, 7_900, "text", "ann", "it costs fifty and more", 1], [10_000, 10_000, "text", "ann", "It cost fifty and more", 1]], 12_000);
    expect(out.map(({ e, id, text }) => [e, id, text])).toEqual([
      ["message", 1, "it costs fifteen"],
      ["message", 2, "fine"],
      ["edit", 1, "it costs fifty"],
      ["message", 3, "and more"],
      ["edit", 1, "It cost fifty"],
    ]);
  });

  test("when another person has spoken, what the first one says next is a new message with only the new words", () => {
    const out = run(
      [
        [0, 1_000, "sound"],
        [900, 900, "text", "ann", "we start on Friday", 1],
        [2_000, 3_000, "sound"],
        [2_900, 2_900, "text", "bob", "fine", 2],
        [4_000, 5_000, "sound"],
        [4_900, 4_900, "text", "ann", "we start on Friday. At nine", 1],
      ],
      7_000,
    );
    expect(out.map(({ who, text }) => [who, text])).toEqual([
      ["ann", "we start on Friday"],
      ["bob", "fine"],
      ["ann", "At nine"],
    ]);
  });

  test("a new message has only the new words, also when the punctuation before them has changed", () => {
    const out = run(
      [
        [0, 1_000, "sound"],
        [900, 900, "text", "ann", "Open the dashboard, please, and look", 1],
        [2_000, 3_000, "sound"],
        [2_900, 2_900, "text", "bob", "fine", 2],
        [4_000, 5_000, "sound"],
        [4_900, 4_900, "text", "ann", "Open the dashboard please and look, at the chart", 1],
      ],
      7_000,
    );
    expect(out.map(({ who, text }) => [who, text])).toEqual([
      ["ann", "Open the dashboard, please, and look"],
      ["bob", "fine"],
      ["ann", "at the chart"],
    ]);
  });

  test("someone who speaks on in a new caption: its sound begins where the words of the one before ended", () => {
    const out = run(
      [
        [0, 9_000, "sound"],
        [0, 9_000, "mark", "ann"],
        [900, 900, "text", "ann", "we start on Friday", 1],
        [6_000, 6_000, "text", "ann", "and the plan is ready", 2],
      ],
      12_000,
    );
    expect(out.map(({ text, from }) => [text, from])).toEqual([
      ["we start on Friday", 0],
      ["and the plan is ready", 300],
    ]);
  });

  test("speech without a caption is reported once, with a name only when one person's mark was on", () => {
    const speech: Step[] = [[1_000, 3_000, "sound"], [1_000, 3_000, "mark", "ann"]];
    expect(run(speech, 8_000)).toMatchObject([{ e: "lost", who: "ann" }]);
    const both = run([...speech, [1_500, 2_400, "mark", "bob"]], 8_000);
    expect(both.map(({ e, who }) => [e, who])).toEqual([["lost", undefined]]);
    expect(run([...speech, [2_000, 2_000, "text", "ann", "we start on Friday"]], 8_000).map(({ e }) => e)).toEqual(["message"]);
  });
});

test.skipIf(process.platform === "linux")("on a Mac or Windows, words of any language are heard, or the bot is told that there is no voice for them", async () => {
  const speak = voiceOf(undefined, process.env)!;
  for (const text of ["今天是星期四。", "今日は木曜日です。", "Today is Thursday.", "Привет, сегодня четверг."]) {
    const sound = await speak(text, text).catch((error: Error) => error.message);
    if (typeof sound === "string") expect(sound).toContain("this Mac has no voice for the language");
    else if (sound.length > 0 || process.platform === "darwin") {
      const samples = sound.subarray(sound.indexOf("data") + 8);
      expect(Math.max(...Array.from({ length: samples.length >> 1 }, (_, n) => Math.abs(samples.readInt16LE(n * 2))))).toBeGreaterThan(1_000);
    }
  }
}, 60_000);

test("speech is made in whole sentences, and a short one goes with the next, the last one with the one before", () => {
  expect(sentences("明白：活还是各自负责的人干，我负责把所有 bot 的事整理好汇报给你，跟你讨论。Theo 那件我会后去 Probe 的记录里看，整理好发你。这条我想记进我的规则里，可以吗？")).toEqual([
    "明白：活还是各自负责的人干，我负责把所有 bot 的事整理好汇报给你，跟你讨论。",
    "Theo 那件我会后去 Probe 的记录里看，整理好发你。",
    "这条我想记进我的规则里，可以吗？",
  ]);
  expect(sentences("好。会后我让 Bob 把你刚录的 OBS 视频传过来。这个会结束后我就发你。还有别的要说吗？")).toEqual(["好。会后我让 Bob 把你刚录的 OBS 视频传过来。", "这个会结束后我就发你。还有别的要说吗？"]);
  expect(sentences("It costs 3.5 dollars. See **the plan** at [our page](https://pots.example/plan). Thanks.")).toEqual(["It costs 3.5 dollars. See the plan at our page. Thanks."]);
  expect(sentences("Run this:\n```bash\nnpm install\n```")).toEqual(["Run this: npm install"]);
  expect(sentences("好。")).toEqual(["好。"]);
});

test.each([
  ["can you see it", "Can you see it?"],
  ["好的 我们开始吧", "好的，我们开始吧。"],
  ["用AI做", "用 AI 做。"],
  ["it costs 1.5", "It costs 1.5."],
])("%s and %s are the same words", (a, b) => expect(sameWords(a, b)).toBe(true));

test.each([
  ["Well move", "We'll move"],
  ["it costs 15", "it costs 1.5"],
  ["on 3：15", "on 315"],
  ["第1、2点", "第12点"],
  ["5 percent, 5", "5 percent, 5%"],
  ["it is a part", "it is apart"],
  ["it is 5", "it is -5"],
])("%s and %s are not the same words", (a, b) => expect(sameWords(a, b)).toBe(false));
