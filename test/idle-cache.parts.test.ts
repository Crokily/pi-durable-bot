import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheEntry } from "../src/agent/agent.ts";
import { type IdleCacheHost, IdleCacheWatch } from "../src/bot/idle-cache.ts";
import { IDLE_CACHE_SOURCE, isIdleCacheWake, renderIdleCacheNote, renderTimerWake } from "../src/bot/prompt.ts";
import { formatClock } from "../src/core/time.ts";
import type { DueTimer } from "../src/gateway/timers.ts";

// The idle cache wake on its own, with a fake clock: when it looks, when it wakes, and what its note says. The gateway
// test in pi.test.ts shows the same from outside, with a real gateway and the fake model.

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 11, 14, 1, 0, 0);

/**
 * An hour's entry of a 312k context (300k prompt, 12k answer), priced at $8 a long cache write and $0.20 a cache read
 * per million: the wake reads the prompt and writes the answer, after the entry the next wake writes all of it.
 */
const entry = (data: Partial<CacheEntry> = {}): CacheEntry => ({
  at: START,
  lifetimeMs: HOUR,
  model: "anthropic/claude-opus-5-5",
  tokens: 312_000,
  cost: { wake: 0.156, again: 2.496, cacheWrite: true },
  ...data,
});
/** The request ID of the wake for an entry from START: when the entry ends. */
const idOf = (at = START, lifetimeMs = HOUR) => `${IDLE_CACHE_SOURCE}:${at + lifetimeMs}`;

/** A host whose entry, work and last wake the test sets; the wakes it set. */
function host(state: {
  entry?: CacheEntry;
  busy?: "run" | "held";
  ours?: boolean;
  paid?: { subscription: string } | "key";
  /** Runs while pi's sign-in is checked, as other things may happen then. */
  checking?: () => void | Promise<void>;
  /** Runs before the entry is given, as a close may come then. */
  reading?: () => void | Promise<void>;
}) {
  const wakes: { note: string; requestId: string }[] = [];
  const fake: IdleCacheHost = {
    entry: async () => {
      await state.reading?.();
      return state.entry;
    },
    busy: () => state.busy,
    lastWakeWasOurs: async () => state.ours ?? false,
    paidBy: async () => {
      await state.checking?.();
      return state.paid;
    },
    wake: async (note, requestId) => {
      wakes.push({ note, requestId });
    },
    print: () => {},
  };
  return { fake, wakes };
}

describe("the idle cache wake", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START + MIN);
  });
  afterEach(() => vi.useRealTimers());

  /** Let the clock run on to `at`, with the looks it starts. */
  const until = async (watch: IdleCacheWatch, at: number) => {
    await vi.advanceTimersByTimeAsync(at - Date.now());
    await watch.looked;
  };

  it("wakes once, 50 minutes after the last request of an hour's entry, with a request ID of the entry's end", async () => {
    const { fake, wakes } = host({ entry: entry() });
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await until(watch, START + 49 * MIN);
    expect(wakes).toEqual([]);
    await until(watch, START + 50 * MIN);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.requestId).toBe(idOf());
    expect(wakes[0]!.note).toContain("no model request for 50 min, and its context is about 312k tokens");
    // A look again in the same stretch sets it again with the same request ID, which the timers take once.
    watch.look();
    await watch.looked;
    expect(new Set(wakes.map((wake) => wake.requestId)).size).toBe(1);
    watch.close();
  });

  it("does not wake for a context under 200k tokens, nor once the entry is nearly gone", async () => {
    const small = host({ entry: entry({ tokens: 199_000 }) });
    const watch = new IdleCacheWatch(small.fake);
    watch.look();
    await until(watch, START + 70 * MIN);
    expect(small.wakes).toEqual([]);

    // A gateway that starts 59 minutes after the request: the wake would not reach the model in time.
    vi.setSystemTime(START + 59 * MIN);
    const late = host({ entry: entry() });
    const lateWatch = new IdleCacheWatch(late.fake);
    lateWatch.look();
    await lateWatch.looked;
    expect(late.wakes).toEqual([]);

    // One that starts 55 minutes after it still wakes, at once.
    vi.setSystemTime(START + 55 * MIN);
    const soon = host({ entry: entry() });
    const soonWatch = new IdleCacheWatch(soon.fake);
    soonWatch.look();
    await soonWatch.looked;
    expect(soon.wakes).toHaveLength(1);
    for (const each of [watch, lateWatch, soonWatch]) each.close();
  });

  it("waits for the main agent's run to end, and does not wake again for the run of its own wake", async () => {
    const state: Parameters<typeof host>[0] = { entry: entry(), busy: "run" };
    const { fake, wakes } = host(state);
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await until(watch, START + 50 * MIN);
    expect(wakes).toEqual([]);
    // The run ends: the bot looks again.
    state.busy = undefined;
    watch.look();
    await watch.looked;
    expect(wakes).toHaveLength(1);

    // The agent kept its context: the wake's run made the last request, and no other wake came since.
    state.entry = entry({ at: START + 51 * MIN });
    state.ours = true;
    watch.look();
    await until(watch, START + 110 * MIN);
    expect(wakes).toHaveLength(1);

    // Another wake came, and its run made the last request: a new stretch.
    state.entry = entry({ at: START + 111 * MIN });
    state.ours = false;
    watch.look();
    await until(watch, START + 161 * MIN);
    expect(wakes.map((wake) => wake.requestId)).toEqual([idOf(), idOf(START + 111 * MIN)]);
    watch.close();
  });

  it("wakes on time after the computer slept or the clock jumped ahead", async () => {
    const { fake, wakes } = host({ entry: entry() });
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await watch.looked;
    // The clock moves to 52 minutes with no timer run, as after a sleep: the next check, half a minute later at most, wakes.
    vi.setSystemTime(START + 52 * MIN);
    await vi.advanceTimersByTimeAsync(30_000);
    await watch.looked;
    expect(wakes).toHaveLength(1);
    watch.close();
  });

  it("looks again shortly while only a hold that clears by itself is in the way, until the wake would be late", async () => {
    // Another bot's provider wait holds the shared model from minute 49 to 51: no run of this bot ends to look again.
    const state: Parameters<typeof host>[0] = { entry: entry(), busy: "held" };
    const { fake, wakes } = host(state);
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await until(watch, START + 51 * MIN);
    expect(wakes).toEqual([]);
    state.busy = undefined;
    await until(watch, START + 51 * MIN + 30_000);
    expect(wakes).toHaveLength(1);
    watch.close();

    // A hold that lasts past the wake's last minute: no wake, and no timer left.
    vi.setSystemTime(START + 50 * MIN);
    const held = host({ entry: entry(), busy: "held" });
    const heldWatch = new IdleCacheWatch(held.fake);
    heldWatch.look();
    await until(heldWatch, START + 60 * MIN);
    expect(held.wakes).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    heldWatch.close();
  });

  it("does not wake before the due time when the clock went back while it looked", async () => {
    vi.setSystemTime(START + 50 * MIN);
    const state: Parameters<typeof host>[0] = { entry: entry(), checking: () => void vi.setSystemTime(START + 40 * MIN) };
    const { fake, wakes } = host(state);
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await watch.looked;
    expect(wakes).toEqual([]);
    state.checking = undefined;
    await until(watch, START + 50 * MIN);
    expect(wakes).toHaveLength(1);
    watch.close();
  });

  it("looks again just before it sets the wake: not when a run, another request or a hold came meanwhile", async () => {
    for (const change of [
      (state: Parameters<typeof host>[0]) => (state.busy = "run"),
      (state: Parameters<typeof host>[0]) => (state.entry = entry({ at: START + 51 * MIN })),
      (state: Parameters<typeof host>[0]) => (state.entry = undefined),
      (state: Parameters<typeof host>[0]) => (state.entry = entry({ model: "anthropic/claude-sonnet-5-5" })),
    ]) {
      vi.setSystemTime(START + 50 * MIN);
      const state: Parameters<typeof host>[0] = { entry: entry() };
      state.checking = () => void change(state);
      const { fake, wakes } = host(state);
      const watch = new IdleCacheWatch(fake);
      watch.look();
      await watch.looked;
      expect(wakes).toEqual([]);
      watch.close();
    }
    // Nor once the entry is nearly gone, when the check took that long.
    vi.setSystemTime(START + 58 * MIN);
    const state: Parameters<typeof host>[0] = { entry: entry(), checking: () => void vi.setSystemTime(START + 59 * MIN) };
    const { fake, wakes } = host(state);
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await watch.looked;
    expect(wakes).toEqual([]);
    watch.close();
  });

  it("sets nothing and leaves no timer once closed, also when it closes while it reads the entry", async () => {
    const { fake, wakes } = host({ entry: entry() });
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await watch.looked;
    expect(vi.getTimerCount()).toBe(1);
    watch.close();
    expect(vi.getTimerCount()).toBe(0);
    await until(watch, START + 55 * MIN);
    expect(wakes).toEqual([]);

    vi.setSystemTime(START + MIN);
    const state: Parameters<typeof host>[0] = { entry: entry() };
    const closing = new IdleCacheWatch(host(state).fake);
    state.reading = () => closing.close();
    closing.look();
    await closing.looked;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the idle cache wake's note", () => {
  const now = START + 52 * MIN;

  it("gives the facts with API prices and the subscription they count toward", () => {
    const note = renderIdleCacheNote(entry(), now, { subscription: "Anthropic (Claude Pro/Max)" });
    // The wake's own request keeps the entry another hour from now.
    expect(note).toContain(
      `Your main conversation has had no model request for 52 min, and its context is about 312k tokens. Its prompt cache (1 hour) would have run out at about ${formatClock(START + HOUR, now)}; this wake's request keeps it until about ${formatClock(now + HOUR, now)}, and Pots does not wake you for it again. `,
    );
    expect(note).toContain(
      "After it runs out, your next wake sends all of it again at the cache-write price (about $2.50 at API prices); this wake reads it from the cache and writes only your last answer after it (about $0.16). On the Anthropic (Claude Pro/Max) subscription, both count toward its usage limits, which every bot here shares. If you won't need this conversation's details word for word, now is a cheap moment to turn the page. Your call.",
    );
  });

  it("gives what an API key pays, and API prices when Pots cannot tell", () => {
    expect(renderIdleCacheNote(entry(), now, "key")).toContain("(about $2.50); this wake reads it from the cache and writes only your last answer after it (about $0.16). If you won't");
    expect(renderIdleCacheNote(entry(), now)).toContain("(about $2.50 at API prices); this wake reads it from the cache and writes only your last answer after it (about $0.16). If you won't");
  });

  it("says only what is known for a model without a price, or without a cache write price", () => {
    const unpriced = renderIdleCacheNote(entry({ cost: undefined }), now, { subscription: "Some Plan" });
    expect(unpriced).toContain("After it runs out, your next wake sends all of it again without the cache; this wake reads it from the cache. On the Some Plan subscription");
    expect(unpriced).not.toContain("$");
    expect(renderIdleCacheNote(entry({ cost: { wake: 0.03, again: 0.3, cacheWrite: false } }), now)).toContain("again at the full input price (about $0.30 at API prices)");
    expect(renderIdleCacheNote(entry({ lifetimeMs: 30 * MIN }), now)).toContain("Its prompt cache (30 min)");
  });

  const timer = (data: Partial<DueTimer> = {}): DueTimer => ({
    id: 9,
    due_at: now,
    note: renderIdleCacheNote(entry(), now),
    set_by: "agent",
    source: IDLE_CACHE_SOURCE,
    request_id: idOf(),
    run_id: null,
    child: null,
    created_at: now,
    ...data,
  });
  const status = { used: 312_000, window: 1_000_000, compactAt: 900_000 };

  it("is a timed wake that says Pots set it, and when the cache runs out", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const wake = renderTimerWake(timer(), status);
    expect(wake).toMatch(/^\[wake\] your main conversation's prompt cache was to run out at about \d\d:\d\d \(.+\): Pots set this wake at .+, once, while a wake still reads the cache\. The note gives the facts as of then\n/);
    expect(wake).toContain("\nNote: Your main conversation has had no model request for 52 min");
    vi.useRealTimers();
  });

  it("says the cache is gone when it reaches the agent only after the entry ended, as after a crash", () => {
    vi.useFakeTimers();
    vi.setSystemTime(START + 2 * HOUR);
    expect(renderTimerWake(timer(), status)).toMatch(/^\[wake\] Pots set this wake at .+, as your main conversation's prompt cache was to run out at about .+; it reached you only after that, so the cache is gone and the note's facts are as of then\n/);
    vi.useRealTimers();
  });

  it("is only Pots' own: the source alone, or a child's wake, says a command set it", () => {
    for (const other of [timer({ request_id: null }), timer({ request_id: "mine" }), timer({ set_by: "routine" })]) {
      expect(isIdleCacheWake(other)).toBe(false);
      expect(renderTimerWake(other, status)).not.toContain("Pots set this wake");
    }
    expect(isIdleCacheWake(timer({ child: "c1" }))).toBe(false);
    expect(isIdleCacheWake(timer())).toBe(true);
  });
});
