import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkingSign } from "../src/core/channel.ts";
import { type ChildSign, WORKING_CAP_MS, Working } from "../src/gateway/working.ts";

function recordedSign(every: number, options: { stop?: boolean } = {}) {
  const calls: string[] = [];
  let refuse = false;
  let hold: Promise<void> | undefined;
  let held: string | undefined;
  let release = () => {};
  const sign: WorkingSign = {
    every,
    show: async (at) => {
      calls.push(`show ${at}`);
      if (hold && (held ?? at) === at) await hold;
      if (refuse) throw new Error("missing permission");
    },
    ...(options.stop === false ? {} : { stop: async (at: string) => void calls.push(`stop ${at}`) }),
  };
  return {
    sign,
    calls,
    refuse: () => void (refuse = true),
    accept: () => void (refuse = false),
    slow: (at?: string) => {
      held = at;
      hold = new Promise<void>((resolve) => (release = resolve));
    },
    release: () => {
      hold = undefined;
      release();
    },
  };
}

function working(sign: WorkingSign, children: ChildSign[] = []) {
  const printed: { message: string; data?: Record<string, unknown> }[] = [];
  const shown = new Working({ sign: () => sign, children: () => children, print: (message, data) => void printed.push({ message, ...(data ? { data } : {}) }) });
  return { shown, printed };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("typing where the bot works", () => {
  it.each([
    ["Discord", 8_000],
    ["Slack", 5_000],
    ["Telegram", 4_000],
    ["Teams", 3_000],
  ])("shows %s's sign at once, then again every %i ms until it stops", async (_platform, every) => {
    const sign = recordedSign(every);
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    await vi.advanceTimersByTimeAsync(every - 1);
    expect(sign.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sign.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(every * 3);
    expect(sign.calls).toHaveLength(5);
    shown.stop("p:#a");
    await vi.advanceTimersByTimeAsync(every * 3);
    expect(sign.calls.slice(5)).toEqual(["stop p:#a/1"]);
    expect(shown.places).toEqual([]);
  });

  it("stops 10 minutes after it started without a send, counted from when it first showed", async () => {
    const sign = recordedSign(60_000);
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(WORKING_CAP_MS - 1);
    expect(shown.places).toEqual(["p:#a"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(shown.places).toEqual([]);
    expect(sign.calls.at(-1)).toBe("stop p:#a/1");
    const shows = sign.calls.filter((call) => call.startsWith("show")).length;
    await vi.advanceTimersByTimeAsync(WORKING_CAP_MS);
    expect(sign.calls.filter((call) => call.startsWith("show"))).toHaveLength(shows);

    shown.start("p:#b", "p:#b/1", Date.now() - 4 * 60_000);
    await vi.advanceTimersByTimeAsync(6 * 60_000 - 1);
    expect(shown.places).toEqual(["p:#b"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(shown.places).toEqual([]);
    sign.calls.length = 0;
    shown.start("p:#c", "p:#c/1", Date.now() - WORKING_CAP_MS);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sign.calls).toEqual([]);
  });

  it("starts again for a new message in the place: the sign moves there, and the 10 minutes count from it", async () => {
    const sign = recordedSign(5_000);
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    shown.start("p:#a", "p:#a/2");
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls.slice(-2)).toEqual(["stop p:#a/1", "show p:#a/2"]);
    shown.start("p:#a", "p:#a/2");
    await vi.advanceTimersByTimeAsync(WORKING_CAP_MS - 1);
    expect(shown.places).toEqual(["p:#a"]);
    expect(sign.calls.filter((call) => call.startsWith("stop"))).toEqual(["stop p:#a/1"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(shown.places).toEqual([]);
  });

  it("keeps places apart", async () => {
    const sign = recordedSign(5_000);
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    shown.start("p:#b", "p:#b/1");
    shown.stop("p:#a");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#b/1", "stop p:#a/1", "show p:#b/1"]);
    shown.stopAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls.at(-1)).toBe("stop p:#b/1");
  });

  it("stops after a show that was still on its way, and sends no second show while one waits", async () => {
    const sign = recordedSign(1_000);
    const { shown } = working(sign.sign);
    sign.slow();
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    shown.stop("p:#a");
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    sign.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1", "stop p:#a/1"]);
  });

  it("stops in a place the platform refuses, says so once, and does not try again until it starts anew", async () => {
    const sign = recordedSign(1_000);
    const { shown, printed } = working(sign.sign);
    sign.refuse();
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    expect(shown.places).toEqual([]);
    expect(printed).toEqual([{ message: "could not show that the bot works; stopped there", data: { place: "p:#a", error: "Error: missing permission" } }]);
    shown.start("p:#a", "p:#a/2");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/2"]);
  });

  it("is taken off when the work ends while a new request, after a refused one, is still on its way", async () => {
    const sign = recordedSign(60_000);
    const { shown } = working(sign.sign);
    sign.refuse();
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    sign.accept();
    sign.slow();
    shown.start("p:#a", "p:#a/1");
    shown.stop("p:#a");
    sign.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/1", "stop p:#a/1"]);
  });

  it("shows nothing where the channel has no sign, and calls no stop for a sign that fades", async () => {
    const none = new Working({ sign: () => undefined, print: () => {} });
    none.start("p:#a", "p:#a/1");
    expect(none.places).toEqual([]);
    const throws = new Working({ sign: () => { throw new Error("the gateway is stopped"); }, print: () => {} });
    throws.start("p:#a", "p:#a/1");
    expect(throws.places).toEqual([]);

    const sign = recordedSign(8_000, { stop: false });
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    shown.stop("p:#a");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sign.calls).toEqual(["show p:#a/1"]);
  });
});

describe("typing before a send", () => {
  it("stops the sign and waits for a show on its way, so the show never reaches the platform after the message", async () => {
    const sign = recordedSign(8_000);
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    sign.slow();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/1"]);
    let ready = false;
    const before = shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(ready).toBe(false);
    expect(shown.places).toEqual([]);
    sign.release();
    await before;
    sign.calls.push("send");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/1", "stop p:#a/1", "send"]);
  });

  it("does not wait without a show on its way, nor longer than its limit for one that hangs", async () => {
    const sign = recordedSign(8_000, { stop: false });
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    let ready = false;
    void shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    ready = false;
    void shown.beforeSend("p:#b").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);

    shown.start("p:#a", "p:#a/2");
    sign.slow();
    await vi.advanceTimersByTimeAsync(8_000);
    ready = false;
    void shown.beforeSend("p:#a", 500).then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(499);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toBe(true);
    sign.release();
  });

  it("never waits for a stop, and a show that waits behind one when the sign stops does not go", async () => {
    const calls: string[] = [];
    let clear = () => {};
    const sign: WorkingSign = {
      every: 90_000,
      show: async (at, signal) => void calls.push(`show ${at}${signal?.aborted ? " (stopped)" : ""}`),
      stop: (at) => {
        calls.push(`stop ${at}`);
        return new Promise<void>((resolve) => (clear = resolve));
      },
    };
    const { shown } = working(sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    let ready = false;
    void shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    ready = false;
    void shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    shown.start("p:#a", "p:#a/2");
    ready = false;
    void shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    clear();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(calls).toEqual(["show p:#a/1", "stop p:#a/1", "stop p:#a/2"]);
  });

  it("aborts the signal of a show on its way when the sign stops, so a show that first looks something up can drop", async () => {
    let signal: AbortSignal | undefined;
    let looked = () => {};
    const sign: WorkingSign = {
      every: 8_000,
      show: async (_at, given) => {
        signal = given;
        await new Promise<void>((resolve) => (looked = resolve));
      },
    };
    const { shown } = working(sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(false);
    const before = shown.beforeSend("p:#a");
    expect(signal?.aborted).toBe(true);
    looked();
    await before;
  });
});

describe("typing of a bot that stops", () => {
  it("shows nothing once closed: a start that comes later, from a wake still on its way, does nothing", async () => {
    const sign = recordedSign(1_000);
    const { shown } = working(sign.sign);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    shown.close();
    shown.start("p:#b", "p:#b/1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sign.calls).toEqual(["show p:#a/1", "stop p:#a/1"]);
    expect(shown.places).toEqual([]);
  });
});

describe("typing where a child works", () => {
  const childAt = (at: string): ChildSign => ({ place: "p:#a", at });

  it("stays on through the bot's own start, stop and send there, and is shown again at once after the send", async () => {
    const sign = recordedSign(60_000);
    const { shown } = working(sign.sign, [childAt("p:#a/1")]);
    shown.start("p:#a", "p:#a/1");
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    await shown.beforeSend("p:#a");
    sign.calls.push("send");
    shown.afterSend("p:#a");
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1", "send", "show p:#a/1"]);
    expect(shown.places).toEqual([]);
  });

  it("has no limit of 10 minutes, and asks whether the child still works before it shows again", async () => {
    const sign = recordedSign(5_000);
    const children = [childAt("p:#a/1")];
    const { shown } = working(sign.sign, children);
    shown.start("p:#a", "p:#a/1");
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(WORKING_CAP_MS * 3);
    expect(sign.calls).toHaveLength(1 + (WORKING_CAP_MS * 3) / 5_000);
    children.length = 0;
    await vi.advanceTimersByTimeAsync(WORKING_CAP_MS);
    expect(sign.calls.slice(1 + (WORKING_CAP_MS * 3) / 5_000)).toEqual(["stop p:#a/1"]);
  });

  it("is at each message with a child, and goes a second after the last child there has ended", async () => {
    const sign = recordedSign(60_000);
    const children = [childAt("p:#a/1"), childAt("p:#a/1"), childAt("p:#a/2")];
    const { shown } = working(sign.sign, children);
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/2"]);
    children.shift();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sign.calls).toHaveLength(2);
    children.shift();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sign.calls.slice(2)).toEqual(["stop p:#a/1"]);
  });

  it("does not go off and on again when the child's report reaches the bot within that second", async () => {
    const sign = recordedSign(60_000);
    const children = [childAt("p:#a/1")];
    const { shown } = working(sign.sign, children);
    shown.childrenChanged();
    children.length = 0;
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(500);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    await shown.beforeSend("p:#a");
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1", "stop p:#a/1"]);
  });

  it("is one sign where the app shows one for the whole chat, until the last child of the chat has ended", async () => {
    const sign = recordedSign(5_000);
    const children = [childAt("p:#a/1"), childAt("p:#a/2")];
    const { shown } = working({ ...sign.sign, where: () => "p:#a" }, children);
    shown.childrenChanged();
    shown.start("p:#a", "p:#a/3");
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    children.shift();
    shown.childrenChanged();
    await shown.beforeSend("p:#a");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    children.shift();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sign.calls.at(-1)).toBe("stop p:#a/1");
  });

  it("does not hold up the bot's message for a show on its way that may come after it", async () => {
    const sign = recordedSign(5_000);
    const { shown } = working(sign.sign, [childAt("p:#a/1")]);
    sign.slow();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(0);
    let ready = false;
    void shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
  });

  it("goes on after a request the app drops, where the bot's own sign does not, and both are taken off at the end", async () => {
    const sign = recordedSign(5_000);
    const children = [childAt("p:#a/1")];
    const { shown, printed } = working(sign.sign, children);
    shown.childrenChanged();
    shown.start("p:#b", "p:#b/1");
    await vi.advanceTimersByTimeAsync(0);
    sign.refuse();
    await vi.advanceTimersByTimeAsync(5_000);
    sign.accept();
    expect(shown.places).toEqual([]);
    sign.calls.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/1"]);
    children.length = 0;
    shown.childrenChanged();
    shown.stop("p:#b");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sign.calls.slice(2).sort()).toEqual(["stop p:#a/1", "stop p:#b/1"]);
    expect(printed).toEqual([{ message: "could not show that the bot works; stopped there", data: { place: "p:#b", error: "Error: missing permission" } }]);
  });

  it("does not bring the bot's own sign back once the child there has ended, when a request was dropped while both worked", async () => {
    const sign = recordedSign(5_000);
    const children = [childAt("p:#a/1")];
    const { shown } = working(sign.sign, children);
    shown.childrenChanged();
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(0);
    sign.refuse();
    await vi.advanceTimersByTimeAsync(5_000);
    sign.accept();
    await vi.advanceTimersByTimeAsync(5_000);
    children.length = 0;
    shown.childrenChanged();
    sign.calls.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sign.calls).toEqual([]);
    await shown.beforeSend("p:#a");
    expect(sign.calls).toEqual(["stop p:#a/1"]);
  });

  it("looks again at a sign that stays by itself only while a child works there", async () => {
    const sign = recordedSign(60_000);
    const children: ChildSign[] = [];
    const { shown } = working({ ...sign.sign, stays: true }, children);
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sign.calls).toEqual(["show p:#a/1"]);
    children.push(childAt("p:#a/1"));
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sign.calls).toEqual(["show p:#a/1", "show p:#a/1", "show p:#a/1"]);
  });

  it("asks an app that refuses 7 times, each time after a longer wait, also while the bot sends there, says so once, and asks once more for each new wake there", async () => {
    const sign = recordedSign(1_000);
    const children = [childAt("p:#a/1")];
    const { shown, printed } = working(sign.sign, children);
    sign.refuse();
    shown.childrenChanged();
    const asked: number[] = [];
    for (let second = 0; second < 600; second++) {
      await vi.advanceTimersByTimeAsync(second === 0 ? 0 : 1_000);
      if (sign.calls.length > asked.length) asked.push(second);
      await shown.beforeSend("p:#a");
      shown.afterSend("p:#a");
    }
    expect(asked).toEqual([0, 1, 3, 7, 15, 31, 63]);
    shown.childrenChanged();
    shown.start("p:#a", "p:#a/1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sign.calls).toHaveLength(8);
    expect(printed).toEqual([{ message: "could not show that the bot works; stopped there", data: { place: "p:#a", error: "Error: missing permission" } }]);
  });

  it("goes on for the child when a new wake there finds the app takes requests again", async () => {
    const sign = recordedSign(1_000);
    const { shown } = working(sign.sign, [childAt("p:#a/1")]);
    sign.refuse();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(600_000);
    sign.accept();
    sign.calls.length = 0;
    shown.start("p:#a", "p:#a/1");
    await shown.beforeSend("p:#a");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sign.calls).toEqual(Array.from({ length: 4 }, () => "show p:#a/1"));
  });

  it.each([
    ["was on before the app refused it 7 times", 1],
    ["may be on, as the app lost the answer to each request", 0],
  ])("is taken off when the last child ends, also a sign that %s", async (_what, taken) => {
    const sign = recordedSign(1_000);
    const children = [childAt("p:#a/1")];
    const { shown, printed } = working(sign.sign, children);
    if (!taken) sign.refuse();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(0);
    sign.refuse();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sign.calls).toHaveLength(7 + taken);
    sign.accept();
    children.length = 0;
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sign.calls.slice(7 + taken)).toEqual(["stop p:#a/1"]);
    expect(printed).toHaveLength(1);
  });

  it("is taken off when the app loses the answer to a child's request after the child has ended and the bot works on its report", async () => {
    const sign = recordedSign(60_000);
    const children = [childAt("p:#a/1")];
    const { shown } = working(sign.sign, children);
    sign.slow();
    sign.refuse();
    shown.childrenChanged();
    children.length = 0;
    shown.childrenChanged();
    shown.start("p:#a", "p:#a/1");
    sign.release();
    await vi.advanceTimersByTimeAsync(0);
    await shown.beforeSend("p:#a");
    expect(sign.calls).toEqual(["show p:#a/1", "stop p:#a/1"]);
  });

  it("is not held up by a slow request for another thread of the place, whether the bot's own or a child's", async () => {
    const sign = recordedSign(5_000);
    const children: ChildSign[] = [];
    const { shown } = working(sign.sign, children);
    const asks = async (thread: string) => {
      sign.calls.length = 0;
      shown.start("p:#a", thread);
      await vi.advanceTimersByTimeAsync(0);
      const first = sign.calls.slice();
      const sent = shown.beforeSend("p:#a");
      await vi.advanceTimersByTimeAsync(2_000);
      await sent;
      children.push(childAt(thread));
      shown.childrenChanged();
      shown.afterSend("p:#a");
      return first;
    };
    sign.slow("p:#a/1");
    expect(await asks("p:#a/1")).toEqual(["show p:#a/1"]);
    expect(await asks("p:#a/2")).toEqual(["show p:#a/2"]);
    sign.calls.length = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sign.calls).toEqual(["show p:#a/2"]);
    children.pop();
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sign.calls).toEqual(["show p:#a/2", "stop p:#a/2"]);
    sign.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sign.calls.slice(2)).toEqual(["stop p:#a/1", "show p:#a/1"]);
  });

  it("holds the bot's message for each show still on its way for a child that has ended", async () => {
    const sign = recordedSign(5_000);
    const children = [childAt("p:#a/1"), childAt("p:#a/2")];
    const { shown } = working(sign.sign, children);
    sign.slow("p:#a/1");
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(0);
    children.length = 0;
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(1_000);
    let ready = false;
    void shown.beforeSend("p:#a").then(() => void (ready = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(ready).toBe(false);
    sign.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
  });

  it("does not stop the bot's own sign elsewhere in the place when a request for an ended child fails", async () => {
    const calls: string[] = [];
    let fail = (_error: Error) => {};
    const sign: WorkingSign = {
      every: 5_000,
      show: (at) => {
        calls.push(`show ${at}`);
        return at === "p:#a/1" ? new Promise((_resolve, reject) => (fail = reject)) : Promise.resolve();
      },
    };
    const children = [childAt("p:#a/1")];
    const { shown } = working(sign, children);
    shown.childrenChanged();
    shown.start("p:#a", "p:#a/2");
    await vi.advanceTimersByTimeAsync(0);
    children.length = 0;
    shown.childrenChanged();
    fail(new Error("socket hang up"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shown.places).toEqual(["p:#a"]);
    expect(calls).toEqual(["show p:#a/1", "show p:#a/2", "show p:#a/2"]);
  });

  it("shows nothing once closed", async () => {
    const sign = recordedSign(1_000);
    const { shown } = working(sign.sign, [childAt("p:#a/1")]);
    shown.childrenChanged();
    await vi.advanceTimersByTimeAsync(0);
    shown.close();
    shown.childrenChanged();
    shown.afterSend("p:#a");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sign.calls).toEqual(["show p:#a/1", "stop p:#a/1"]);
  });
});
