import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheEntry } from "../src/agent/agent.ts";
import { type IdleCacheHost, IdleCacheWatch } from "../src/bot/idle-cache.ts";
import { IDLE_CACHE_SOURCE, renderIdleCacheNote, renderTimerWake } from "../src/bot/prompt.ts";
import type { DueTimer } from "../src/gateway/timers.ts";

// The idle cache wake on its own, with a fake clock: when it looks, when it wakes, and what its note says. The gateway
// test in pi.test.ts shows the same from outside, with a real gateway and the fake model.

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 11, 14, 1, 0, 0);

/** An hour's entry of a 312k context, priced as pi prices Opus 5.5: $4 in, so $8 a long cache write, and $0.20 a cache read per million. */
const entry = (data: Partial<CacheEntry> = {}): CacheEntry => ({
  at: START,
  lifetimeMs: HOUR,
  model: "anthropic/claude-opus-5-5",
  tokens: 312_000,
  cost: { read: 0.0624, again: 2.496, cacheWrite: true },
  ...data,
});

/** A host whose entry, work and last wake the test sets; the wakes it set. */
function host(state: { entry?: CacheEntry; busy?: boolean; ours?: boolean; paid?: { subscription: string } | "key" }) {
  const wakes: { note: string; requestId: string }[] = [];
  const fake: IdleCacheHost = {
    entry: async () => state.entry,
    busy: () => state.busy ?? false,
    lastWakeWasOurs: async () => state.ours ?? false,
    paidBy: async () => state.paid,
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

  it("wakes once, 50 minutes after the last request of an hour's entry, with a request ID of that request", async () => {
    const { fake, wakes } = host({ entry: entry() });
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await until(watch, START + 49 * MIN);
    expect(wakes).toEqual([]);
    await until(watch, START + 50 * MIN);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.requestId).toBe(`${IDLE_CACHE_SOURCE}:${START}`);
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
    const state: Parameters<typeof host>[0] = { entry: entry(), busy: true };
    const { fake, wakes } = host(state);
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await until(watch, START + 50 * MIN);
    expect(wakes).toEqual([]);
    // The run ends: the bot looks again.
    state.busy = false;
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
    expect(wakes.map((wake) => wake.requestId)).toEqual([`${IDLE_CACHE_SOURCE}:${START}`, `${IDLE_CACHE_SOURCE}:${START + 111 * MIN}`]);
    watch.close();
  });

  it("sets nothing once closed", async () => {
    const { fake, wakes } = host({ entry: entry() });
    const watch = new IdleCacheWatch(fake);
    watch.look();
    await watch.looked;
    watch.close();
    await until(watch, START + 55 * MIN);
    expect(wakes).toEqual([]);
  });
});

describe("the idle cache wake's note", () => {
  const now = START + 52 * MIN;

  it("gives the facts with API prices and the subscription they count toward", () => {
    const note = renderIdleCacheNote(entry(), now, { subscription: "Anthropic (Claude Pro/Max)" });
    expect(note).toMatch(/^Your main conversation has had no model request for 52 min, and its context is about 312k tokens\. Its prompt cache \(1 hour\) runs out at about \d\d:\d\d \(.+\)\. /);
    expect(note).toContain(
      "After that, your next wake sends all of it again at the cache-write price (about $2.50 at API prices); this wake reads it from the cache (about $0.06). On the Anthropic (Claude Pro/Max) subscription, both count toward its usage limits, which every bot here shares. If you won't need this conversation's details word for word, now is a cheap moment to turn the page. Your call.",
    );
  });

  it("gives what an API key pays, and API prices when Pots cannot tell", () => {
    expect(renderIdleCacheNote(entry(), now, "key")).toContain("(about $2.50); this wake reads it from the cache (about $0.06). If you won't");
    expect(renderIdleCacheNote(entry(), now)).toContain("(about $2.50 at API prices); this wake reads it from the cache (about $0.06). If you won't");
  });

  it("says only what is known for a model without a price, or without a cache write price", () => {
    const unpriced = renderIdleCacheNote(entry({ cost: undefined }), now, { subscription: "Some Plan" });
    expect(unpriced).toContain("After that, your next wake sends all of it again without the cache; this wake reads it from the cache. On the Some Plan subscription");
    expect(unpriced).not.toContain("$");
    expect(renderIdleCacheNote(entry({ cost: { read: 0.03, again: 0.3, cacheWrite: false } }), now)).toContain("again at the full input price (about $0.30 at API prices)");
    expect(renderIdleCacheNote(entry({ lifetimeMs: 30 * MIN }), now)).toContain("Its prompt cache (30 min)");
  });

  it("is a timed wake that says Pots set it", () => {
    const timer: DueTimer = { id: 9, due_at: now, note: renderIdleCacheNote(entry(), now), set_by: "agent", source: IDLE_CACHE_SOURCE, request_id: `${IDLE_CACHE_SOURCE}:${START}`, run_id: null, child: null, created_at: now };
    const wake = renderTimerWake(timer, { used: 312_000, window: 1_000_000, compactAt: 900_000 });
    expect(wake).toMatch(/^\[wake\] your main conversation's prompt cache runs out soon: Pots set this wake, once, while it still reads the cache\. The note gives the facts\n/);
    expect(wake).toContain("\nNote: Your main conversation has had no model request for 52 min");
  });
});
