import "../kit/meeting/speech.js";
import "../kit/meeting/voices.js";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { voice } from "./support/voice.ts";

interface Room {
  readonly voice: { readonly since: number | undefined; readonly at: number };
  readonly words: number;
  readonly writes: boolean;
  readonly works: boolean;
}
interface Speech {
  tick(at: number, room: Room): void;
  add(id: string, first: boolean, last: boolean, piece: { text: string; seconds: number; sound: string }): boolean;
  ended(at: number): void;
  stop(at: number, why: string): boolean;
  hurry(ids: readonly string[]): void;
  gave(words: string, at: number): void;
  decided(words: readonly (readonly [string, number])[], woke: boolean): void;
  done(): void;
  instead(at: number): boolean;
}
type Out = { readonly at: number; readonly e: string; readonly [key: string]: unknown };
const { potsSpeech, potsVoices } = globalThis as unknown as {
  potsSpeech: (emit: (event: Omit<Out, "at">) => void, sound: { play(sound: string, from: number): void; hush(): void; begins(): void }) => Speech;
  potsVoices: (weights: Uint8Array) => { hear(samples: Float32Array, rate: number, until: number): void; heard(): { since: number | undefined; at: number } };
};

type Step =
  | readonly [from: number, to: number, kind: "voice" | "writes" | "works"]
  | readonly [at: number, kind: "words"]
  | readonly [at: number, act: (speech: Speech, at: number) => unknown];

const CLAUSES = ["We begin on Friday,", "Ann does the texts,", "and Bob the pictures."];

function run(steps: readonly Step[], until: number, ids = ["plan"]): Out[] {
  const out: Out[] = [];
  let now = 0;
  let ends = Infinity;
  const speech = potsSpeech((event) => out.push({ at: now, ...event } as Out), {
    play: (sound, from) => {
      out.push({ at: now, e: "play", sound, from });
      ends = now + 2_000 - from;
    },
    hush: () => {
      out.push({ at: now, e: "hush" });
      ends = Infinity;
    },
    begins: () => {},
  });
  for (const id of ids) CLAUSES.forEach((text, at) => speech.add(id, at === 0, at === CLAUSES.length - 1, { text, seconds: 2, sound: text }));
  const heard = { since: undefined as number | undefined, at: -Infinity };
  let words = -Infinity;
  for (; now <= until; now += 50) {
    if (now >= ends) {
      ends = Infinity;
      speech.ended(now);
    }
    const is = { voice: false, writes: false, works: false };
    for (const step of steps) {
      if (step.length === 3) is[step[2]] ||= now >= step[0] && now <= step[1];
      else if (step[0] !== now) continue;
      else if (step[1] === "words") words = now;
      else step[1](speech, now);
    }
    if (is.voice) Object.assign(heard, { since: heard.since ?? now, at: now });
    else heard.since = undefined;
    speech.tick(now, { voice: { ...heard }, words, writes: is.writes, works: is.works });
  }
  return out;
}

const played = (out: readonly Out[]) => out.filter(({ e }) => e === "play").map(({ sound, from }) => [CLAUSES.indexOf(String(sound)), from]);
const times = (out: readonly Out[], e: string) => out.filter((event) => event.e === e).map(({ at }) => at);
const gave = (id: string): ((speech: Speech, at: number) => unknown) => (speech, at) => speech.gave(id, at);

describe("what the bot says gives way to people", () => {
  test("it begins when nobody has spoken for a second, and says its clauses one after the other", () => {
    const out = run([[0, 1_000, "voice"]], 12_000);
    expect(times(out, "saying")).toEqual([2_000]);
    expect(played(out)).toEqual([[0, 0], [1, 0], [2, 0]]);
    expect(times(out, "said")).toEqual([8_000]);
  });

  test("it does not begin while words are written for a voice that is too low to be heard, and does not wait for words that come late", () => {
    expect(times(run([[0, "words"], [800, "words"], [1_600, "words"]], 5_000), "saying")).toEqual([2_600]);
    expect(times(run([[0, 1_000, "voice"], [1_900, "words"]], 5_000), "saying")).toEqual([2_000]);
  });

  test("half a second of a voice stops it, a shorter one does not, and without words it goes on from the beginning of the clause", () => {
    expect(times(run([[3_000, 3_400, "voice"], [3_600, 4_000, "voice"]], 12_000), "hush")).toEqual([]);
    const out = run([[3_000, 3_800, "voice"]], 20_000);
    expect(times(out, "hush")).toEqual([3_500]);
    expect(played(out)).toEqual([[0, 0], [1, 0], [1, 0], [2, 0]]);
    expect(out.findLast(({ sound }) => sound === CLAUSES[1])!.at).toBe(5_800);
    expect(out.at(-1)).toMatchObject({ e: "said" });
  });

  test("after a stop that had no words, only words stop the same message again", () => {
    const echo: Step[] = [[3_000, 3_800, "voice"], [6_500, 7_500, "voice"], [8_200, 9_200, "voice"]];
    expect(times(run(echo, 20_000), "hush")).toEqual([3_500]);
    expect(times(run([...echo, [8_800, "words"]], 20_000), "hush")).toEqual([3_500, 8_800]);
  });

  test("a clause that people speak into again and again is begun twice, and then goes on from where it was", () => {
    const steps: Step[] = [2_500, 6_000, 9_000, 12_000].flatMap((at, n): Step[] => [
      [at, at + 600, "voice"],
      [at + 700, gave(`words ${n}`)],
      [at + 900, (speech) => speech.decided([[`words ${n}`, at + 700]], false)],
    ]);
    const out = run(steps, 30_000);
    const second = played(out).filter(([clause]) => clause === 1).map(([, from]) => from as number);
    expect(second.slice(0, 2)).toEqual([0, 0]);
    expect(second.slice(2).every((from, at, all) => from > (all[at - 1] ?? 0))).toBe(true);
    expect(out.at(-1)).toMatchObject({ e: "said" });
  });

  test("words that were not for the bot let it go on as soon as that is clear", () => {
    const out = run([[3_000, 4_000, "voice"], [3_500, 4_500, "writes"], [4_550, gave("ann")], [5_500, (speech) => speech.decided([["ann", 4_550]], false)]], 20_000);
    expect(times(out, "play")).toEqual([0, 2_000, 5_500, 7_500]);
  });

  test("words that woke the bot hold it until the bot is done, however long that takes", () => {
    const steps: Step[] = [[3_000, 4_000, "voice"], [4_550, gave("ann")], [5_500, (speech) => speech.decided([["ann", 4_550]], true)], [5_000, 60_000, "works"]];
    expect(times(run(steps, 70_000), "play")).toEqual([0, 2_000, 60_050, 62_050]);
    expect(times(run([...steps, [30_000, (speech) => speech.done()]], 70_000), "play")).toEqual([0, 2_000, 30_000, 32_000]);
  });

  test("a later word that is not for the bot does not let it go on while the bot works on the one that was", () => {
    const steps: Step[] = [
      [3_000, 4_000, "voice"],
      [4_550, gave("ann")],
      [5_500, (speech) => speech.decided([["ann", 4_550]], true)],
      [5_000, 20_000, "works"],
      [7_000, gave("bob")],
      [8_000, (speech) => speech.decided([["bob", 7_000]], false)],
    ];
    expect(times(run(steps, 30_000), "play")).toEqual([0, 2_000, 20_050, 22_050]);
  });

  test("an answer about words as they were does not let it go on when they have gone on since", () => {
    const steps: Step[] = [[3_000, 4_000, "voice"], [4_500, gave("ann")], [6_000, gave("ann")], [6_500, (speech) => speech.decided([["ann", 4_500]], false)]];
    expect(times(run([...steps, [9_000, (speech) => speech.decided([["ann", 6_000]], false)]], 20_000), "play")).toEqual([0, 2_000, 9_000, 11_000]);
  });

  test("when nobody tells for whom the words were, it goes on ten seconds after them", () => {
    expect(times(run([[3_000, 4_000, "voice"], [4_550, gave("ann")]], 30_000), "play")).toEqual([0, 2_000, 14_550, 16_550]);
  });

  test("something else that the bot says now takes the place of what it held, and of what waited behind that", () => {
    const woke: Step[] = [[3_000, 4_000, "voice"], [4_550, gave("ann")], [5_500, (speech) => speech.decided([["ann", 4_550]], true)], [5_000, 9_000, "works"]];
    const out = run([...woke, [7_000, (speech, at) => speech.instead(at)]], 30_000, ["plan", "more"]);
    expect(out.slice(-2)).toMatchObject([
      { at: 7_000, e: "cut", id: "plan", said: "We begin on Friday,Ann does the t", why: "stopped" },
      { at: 7_000, e: "unsaid", id: "more", why: "stopped" },
    ]);
    expect(run([[3_000, 4_000, "voice"], [3_700, (speech, at) => speech.instead(at)]], 30_000).at(-1)).toMatchObject({ e: "said" });
  });

  test("what must be said at once waits for nobody and is not stopped by a voice", () => {
    const out = run([[0, 9_000, "voice"], [3_000, "words"], [500, (speech) => speech.hurry(["plan"])]], 12_000);
    expect(times(out, "saying")).toEqual([500]);
    expect(times(out, "hush")).toEqual([]);
  });

  test("the last words of a sentence that come late do not stop what has just begun", () => {
    expect(times(run([[0, 1_000, "voice"], [2_500, "words"]], 12_000), "hush")).toEqual([]);
    expect(times(run([[0, 1_000, "voice"], [2_300, 2_500, "voice"], [2_600, "words"]], 12_000), "hush")).toEqual([2_600]);
  });

  test("when nobody pauses for long the bot is told once, also when a part of it was heard", () => {
    const talk = Array.from({ length: 40 }, (_, n): Step => [3_000 + n * 1_000, 3_600 + n * 1_000, "voice"]);
    const decided: Step[] = [[4_000, gave("ann")], [4_500, (speech) => speech.decided([["ann", 4_000]], false)]];
    expect(run([...talk, ...decided], 40_000).filter(({ e }) => e === "waits")).toMatchObject([{ at: 12_550, seconds: 8, said: "We begin on Friday,Ann does the t" }]);
    expect(run([[0, 30_000, "voice"]], 30_000)).toMatchObject([{ at: 8_050, e: "waits", seconds: 8 }]);
  });
});

describe("a voice is told from other sounds", () => {
  const weights = new Uint8Array(readFileSync(new URL("../kit/meeting/voices.f16", import.meta.url)));
  const heardIn = (samples: Float32Array, rate = 16_000) => {
    const voices = potsVoices(weights);
    const each: { since: number | undefined; at: number }[] = [];
    const step = rate / 20;
    for (let from = 0; from < samples.length; from += step) {
      voices.hear(samples.subarray(from, from + step), rate, ((from + step) / rate) * 1_000);
      each.push(voices.heard());
    }
    return each;
  };
  const at = (ms: number, sound: Float32Array, length: number) => {
    const all = new Float32Array(length * 16);
    all.set(sound, ms * 16);
    return all;
  };
  const noise = (ms: number, loud: number) => {
    let seed = 3;
    return Float32Array.from({ length: ms * 16 }, () => ((seed = (seed * 48_271) % 2_147_483_647) / 1_073_741_823.5 - 1) * loud);
  };

  test("it says since when someone speaks, and when that was over", () => {
    const heard = heardIn(at(1_000, voice(1_500), 4_000));
    expect(heard.filter((_, n) => n < 19).every(({ since }) => since === undefined)).toBe(true);
    const { since } = heard[35]!;
    expect(since).toBeGreaterThan(900);
    expect(since).toBeLessThan(1_150);
    expect(heard.at(-1)!.since).toBeUndefined();
    expect(heard.at(-1)!.at).toBeGreaterThan(2_300);
    expect(heard.at(-1)!.at).toBeLessThan(2_800);
  });

  test("a tone, noise and knocks are no voice, however loud they are", () => {
    const tone = Float32Array.from({ length: 48_000 }, (_, n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / 16_000));
    const knocks = new Float32Array(48_000);
    for (let from = 4_000; from < 44_000; from += 5_000) knocks.set(noise(60, 0.8).map((sample, n) => sample * Math.exp(-n / 200)), from);
    for (const sound of [tone, noise(3_000, 0.3), knocks]) expect(heardIn(sound).at(-1)!.at).toBe(-Infinity);
  });

  test("a voice in noise is a voice, and at another rate, too", () => {
    const mixed = noise(3_000, 0.05);
    at(1_000, voice(1_500), 3_000).forEach((sample, n) => (mixed[n]! += sample));
    expect(heardIn(mixed)[35]!.since).toBeDefined();
    const wide = Float32Array.from({ length: mixed.length * 3 }, (_, n) => mixed[Math.floor(n / 3)]!);
    expect(heardIn(wide, 48_000)[35]!.since).toBeDefined();
  });
});
