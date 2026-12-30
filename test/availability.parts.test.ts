import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type AssistantMessage, isRetryableAssistantError, type Model, type Models } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Availability, CHECKS_MS, causeOf, COSTLY_MS, type Failing, MODEL_BACK_ENTRY, MODEL_SWITCH_ENTRY, mayHaveCost, PING_MS, priced, readFailing, readTries } from "../src/agent/availability.ts";
import { availableModels } from "../src/bot/bot.ts";
import { readDefinition } from "../src/bot/definition.ts";
import { renderModelBack, renderModelReturn } from "../src/bot/prompt.ts";
import { carriesOn, endedBy, endedLine, GAVE_UP, noUsageLeft, OUTAGE_LINES, outageLines, stopError, stopOf, TOO_SLOW, waitingLine } from "../src/core/outage.ts";
import { formatClock } from "../src/core/time.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function answer(stopReason: AssistantMessage["stopReason"], fields: Partial<AssistantMessage> = {}): AssistantMessage {
  return { role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "opus", usage, stopReason, timestamp: 0, ...fields };
}

const failed = (errorMessage: string, timestamp: number, durationMs = 1_000, fields: Partial<AssistantMessage> = {}) =>
  answer("error", { errorMessage, timestamp, durationMs, ...fields });

let ids = 0;
const entry = (message: AssistantMessage | { role: "user"; content: string; timestamp: number }, kind = message.role === "assistant" ? "pi.assistant" : "bot.wake"): EntryRecord =>
  ({ id: ++ids, conversationId: 0, kind, model: [message] }) as unknown as EntryRecord;

const journal = (entries: readonly EntryRecord[]) => {
  const newest = [...entries].reverse();
  return async (cursor: unknown) => {
    const at = typeof cursor === "number" ? cursor : 0;
    return { items: newest.slice(at, at + 2), ...(at + 2 < newest.length ? { next: at + 2 } : {}) };
  };
};

const wake = (timestamp: number) => entry({ role: "user", content: "[wake] DM", timestamp });
const MINUTE = 60_000;

describe("a conversation's failures, from its journal", () => {
  it("are those since the last answer, with when they began and ended and why", async () => {
    const failing = await readFailing(
      journal([
        entry(answer("stop", { timestamp: 1 })),
        wake(10),
        entry(failed("503 overloaded", 100)),
        entry(answer("aborted", { timestamp: 150 })),
        entry(failed("Connection error.: read ECONNRESET", 200, 2_000)),
      ]),
    );
    expect(failing).toEqual({ since: 100, last: 2_200, failures: 2, sent: 2, costly: 0, unknownSince: 100, cause: "network", error: "Connection error.: read ECONNRESET", ended: [], stopped: false });
  });

  it("are none once the model answered, and end at the note the agent read when it answered again", async () => {
    expect(await readFailing(journal([entry(failed("503 overloaded", 100)), wake(200), entry(answer("toolUse", { timestamp: 300 }))]))).toBeUndefined();
    const failing = await readFailing(journal([entry(failed("503 overloaded", 100)), entry({ role: "user", content: "[wake] your model answers again", timestamp: 150 }, MODEL_BACK_ENTRY), entry(failed("503 overloaded", 400))]));
    expect(failing).toMatchObject({ since: 400, failures: 1 });
    const switched = await readFailing(
      journal([
        entry(failed(stopError("anthropic/opus", "limit"), 100)),
        { id: ++ids, conversationId: 0, kind: MODEL_SWITCH_ENTRY, data: { from: "anthropic/opus", to: "openai/gpt", why: "usage limit reached" } } as unknown as EntryRecord,
        entry(failed("Connection error.", 400)),
      ]),
    );
    expect(switched).toMatchObject({ since: 400, failures: 1, sent: 1, costly: 0, cause: "network", stopped: false });
  });

  it("count the runs that ended, the requests that may have cost money, and the wait time a provider named, also as 0.9.12 wrote it", async () => {
    const named = Date.parse("2026-12-02T04:00:00.000Z");
    const failing = (await readFailing(
      journal([
        entry(failed("401 the login expired", 100)),
        wake(150),
        entry(failed("Request timed out.", 200, 301_000)),
        entry(failed("terminated: read ETIMEDOUT", 600_000, 5_000, { content: [{ type: "text", text: "Here is" }] })),
        entry(failed(`429 rate limit (Pots: no request before ${new Date(named).toISOString()})`, named - 1_000)),
        entry(failed(GAVE_UP, named + 2_000)),
      ]),
    ))!;
    expect(failing.failures).toBe(5);
    expect(failing.sent).toBe(4);
    expect(failing.costly).toBe(2);
    expect(failing.ended).toEqual([
      { at: 1_100, error: "401 the login expired" },
      { at: named + 3_000, error: GAVE_UP },
    ]);
    expect(failing.unknownSince).toBe(named + 2_000);
    expect(failing.until).toBeUndefined();
    expect(failing.cause).toBe("limit");
  });

  it("never count a failure of a model whose price is 0 as one that may have cost money", async () => {
    const local = (fields: Partial<AssistantMessage>) => ({ ...fields, provider: "ollama", model: "qwen3:8b" });
    const failing = (await readFailing(
      journal([
        entry(failed("Request timed out.", 100, 301_000, local({}))),
        entry(answer("aborted", local({ timestamp: 400_000, content: [{ type: "text", text: "Here" }] }))),
        entry(failed("Request timed out.", 500_000, 301_000)),
      ]),
      (message) => message.provider !== "ollama",
    ))!;
    expect(failing.failures).toBe(2);
    expect(failing.costly).toBe(1);
    const cost = (input: number, output: number) => ({ cost: { input, output, cacheRead: 0, cacheWrite: 0 } });
    expect(priced(cost(0, 0))).toBe(false);
    expect(priced(cost(0, 0.5))).toBe(true);
    expect(priced(cost(3, 15))).toBe(true);
    expect(priced(undefined)).toBe(true);
    expect(priced({})).toBe(true);
  });

  it("count an answer a restart cut off after it had begun as a request that may have cost money, and count the time with no wait known from where the named waits end", async () => {
    const named = Date.parse("2026-12-02T04:00:00.000Z");
    const held = (at: number) => entry(failed(`Pots did not send this request: (HTTP 429). (Pots: its provider says to wait until ${new Date(named).toISOString()})`, at, 0));
    const waiting = (await readFailing(journal([entry(failed("Request timed out.", 100, COSTLY_MS)), entry(answer("aborted", { timestamp: 200, content: [{ type: "text", text: "Here" }] })), held(300)])))!;
    expect(waiting.costly).toBe(2);
    expect(waiting.failures).toBe(2);
    expect(waiting.sent).toBe(1);
    expect(waiting.unknownSince).toBe(named);
    expect(waiting.until).toBe(named);
    const signedIn = (await readFailing(journal([held(300), entry(failed("503 overloaded", 400)), entry(failed("503 overloaded", 500))])))!;
    expect(signedIn.unknownSince).toBe(400);
    expect(signedIn.cause).toBe("overloaded");
  });

  it("count the answers a restart cut off after they had begun also when no request failed since the model last answered", async () => {
    const begun = (timestamp: number) => entry(answer("aborted", { timestamp, content: [{ type: "text", text: "Here" }] }));
    const tries = await readTries(journal([entry(answer("stop", { timestamp: 1 })), wake(10), begun(100), entry(answer("aborted", { timestamp: 150 })), begun(200)]));
    expect(tries.failing).toBeUndefined();
    expect(tries.cut).toEqual({ since: 100, costly: 2 });
    expect(await readFailing(journal([begun(100)]))).toBeUndefined();
    expect(await readTries(journal([entry(answer("stop", { timestamp: 1 })), entry(answer("aborted", { timestamp: 150 }))]))).toEqual({});
    const stop = entry(failed("Pots stopped asking anthropic/opus: 3 requests got no answer in time, and each may have cost money.", 300, 0));
    expect((await readFailing(journal([begun(100), begun(200), stop, begun(400)])))!).toMatchObject({ stopped: true, costly: 3, cutAfterNewestFailure: true });
    expect((await readFailing(journal([begun(100), begun(200), stop])))!.cutAfterNewestFailure).toBeUndefined();
  });
});

describe("why a request failed", () => {
  it("is told from its error and how long it was out, as real failures gave them", () => {
    const rateLimit = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';
    expect(causeOf(failed(rateLimit, 0, 900))).toBe("limit");
    expect(causeOf(failed("Request timed out.", 0, 10_000))).toBe("network");
    expect(causeOf(failed("Request timed out.", 0, 301_000))).toBe("slow");
    expect(causeOf(failed("Connection error.: read ECONNRESET", 0, 25_000))).toBe("network");
    expect(causeOf(failed("fetch failed: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)", 0, 10_000))).toBe("network");
    expect(causeOf(failed('{"type":"error","error":{"details":null,"type":"api_error","message":"Internal server error"}}', 0, 30_000))).toBe("overloaded");
    expect(causeOf(failed("529 overloaded_error", 0, 2_000))).toBe("overloaded");
    expect(causeOf(failed("terminated: read ETIMEDOUT", 0, 50_000, { content: [{ type: "thinking", thinking: "Let me" }] }))).toBe("slow");
    expect(causeOf(failed("something else", 0, 100))).toBe("other");
    expect(causeOf(failed("503 overloaded (Pots: its provider says to wait until 2026-12-02T04:00:00.000Z)", 0, 100))).toBe("overloaded");
  });

  it("may have cost money once it was out a minute or more, or its answer had begun", () => {
    expect(mayHaveCost(failed("Request timed out.", 0, COSTLY_MS))).toBe(true);
    expect(mayHaveCost(failed("Request timed out.", 0, COSTLY_MS - 1))).toBe(false);
    expect(mayHaveCost(failed("terminated", 0, 10, { content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] }))).toBe(true);
  });

  it("ends a run when Pots stops it: pi-ai does not count Pots' stops as passing, and each names its model and cause", () => {
    for (const cause of ["limit", "overloaded", "network", "slow", "other"] as const) {
      for (const mark of [undefined, "(Pots: its provider says to wait until 2026-12-02T04:00:00.504Z)"]) {
        const stop = failed(stopError("ollama/qwen3:8b", cause, mark), 0);
        expect(isRetryableAssistantError(stop)).toBe(false);
        expect(causeOf(stop)).toBe(cause);
        expect(stopOf(stop.errorMessage)).toEqual({ model: "ollama/qwen3:8b", cause });
        expect(stopOf(`Compaction failed: ${stop.errorMessage}`)).toEqual({ model: "ollama/qwen3:8b", cause });
      }
    }
    expect(isRetryableAssistantError(failed(GAVE_UP, 0))).toBe(false);
    expect(isRetryableAssistantError(failed(TOO_SLOW, 0))).toBe(false);
  });
});

function provider(...answers: { status: number; headers?: Record<string, string>; message: Partial<AssistantMessage> }[]) {
  const requests: string[] = [];
  const pings: { context: unknown; maxTokens?: number }[] = [];
  const models = {
    streamSimple: (model: Model<Api>, context: unknown, options?: { maxTokens?: number; onResponse?: (response: { status: number; headers: Record<string, string> }, model: Model<Api>) => Promise<void> }) => {
      requests.push(`${options?.maxTokens === undefined ? "" : "ping "}${model.provider}/${model.id}`);
      if (options?.maxTokens !== undefined) pings.push({ context, maxTokens: options.maxTokens });
      const next = answers.shift() ?? { status: 200, message: { stopReason: "stop" } };
      const stream = new AssistantMessageEventStream();
      void (async () => {
        await options?.onResponse?.({ status: next.status, headers: next.headers ?? {} }, model);
        const message = answer(next.message.stopReason ?? "error", { timestamp: Date.now(), ...next.message });
        if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      })();
      return stream;
    },
    getModel: (providerId: string, id: string) => model(id, providerId),
  } as unknown as Models;
  return { models, requests, pings };
}

const model = (id: string, providerId = "anthropic") => ({ id, provider: providerId, api: "anthropic-messages" }) as unknown as Model<Api>;
const free = (id: string) => ({ ...model(id, "ollama"), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }) as unknown as Model<Api>;
const ask = async (models: Models, which: Model<Api>, signal?: AbortSignal) => models.streamSimple(which, { messages: [] }, signal ? { signal } : {}).result();
const RATE_LIMIT = "429 rate_limit_error";
const OLLAMA = `429: {"message":"you (alice) have reached your session usage limit, upgrade for higher limits","type":"invalid_request_error"}`;
const iso = (ms: number) => new Date(ms).toISOString();

describe("Pots' watch on model requests", () => {
  let now = Date.parse("2026-12-02T03:00:00.000Z");
  const clock = () => now;
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const failingOf = (more: Partial<Failing> = {}): Failing => ({ since: now, last: now, failures: 0, sent: 0, costly: 0, unknownSince: now, cause: "other", error: "", ended: [], stopped: false, ...more });
  const run = (availability: Availability, watched: Models, which: Model<Api>, failing?: Failing) => {
    const signal = new AbortController().signal;
    availability.request(signal, failing);
    return ask(watched, which, signal);
  };

  it("waits in place for a time its provider names within 5 minutes, for every model of the account, without a request", async () => {
    const reset = now / 1000 + 180;
    const { models, requests } = provider({
      status: 429,
      headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": "five_hour", "retry-after": "60" },
      message: { errorMessage: RATE_LIMIT },
    });
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const first = await run(availability, watched, model("opus"));
    expect(first.errorMessage).toBe(`${RATE_LIMIT} (Pots: its provider says to wait until ${iso(reset * 1000)})`);
    expect(isRetryableAssistantError(first)).toBe(true);
    expect(availability.waitFor("anthropic", "sonnet")).toBe(reset * 1000);
    expect(availability.nextEnd()).toBe(reset * 1000);
    expect(availability.held("anthropic", "opus")).toBeUndefined();
    const held = await ask(watched, model("sonnet"));
    expect(requests).toEqual(["anthropic/opus"]);
    expect(held.errorMessage).toMatch(/^Pots did not send this request: .*\(HTTP 429\); repeat the request later\. \(Pots: its provider says to wait until /);
    expect(isRetryableAssistantError(held)).toBe(true);
    await ask(watched, model("gpt", "openai"));
    expect(requests).toEqual(["anthropic/opus", "openai/gpt"]);
  });

  it("stops a run at once when its provider names a time over 5 minutes away, holds the account's models, and pings once, a second after that time", async () => {
    const reset = now / 1000 + 3_600;
    const { models, requests } = provider({
      status: 429,
      headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": "five_hour" },
      message: { errorMessage: RATE_LIMIT },
    });
    const availability = new Availability({ now: clock });
    const works: string[] = [];
    availability.onWorks((providerId, id, ended) => works.push(`${providerId}/${id}: ${ended.join(" ")}`));
    const watched = availability.wrap(models);
    const first = await run(availability, watched, model("opus"));
    expect(first.errorMessage).toBe(`Pots stopped asking anthropic/opus: its usage limit is reached. (Pots: its provider says to wait until ${iso(reset * 1000)})`);
    expect(isRetryableAssistantError(first)).toBe(false);
    expect(endedBy(first.errorMessage!)).toBe("noUsage");
    expect(availability.held("anthropic", "sonnet")).toMatchObject({ model: "anthropic/opus", all: true, cause: "limit", until: reset * 1000, error: RATE_LIMIT, unchecked: false });
    const held = await run(availability, watched, model("sonnet"), failingOf({ sent: 1 }));
    expect(held.errorMessage).toBe(`Pots stopped asking anthropic/sonnet: its usage limit is reached. (Pots: its provider says to wait until ${iso(reset * 1000)})`);
    expect(held).toMatchObject({ durationMs: 0, timestamp: now });
    await ask(watched, model("gpt", "openai"));
    expect(requests).toEqual(["anthropic/opus", "openai/gpt"]);
    now += 59 * MINUTE;
    await availability.checkHolds();
    await ask(watched, model("opus"));
    expect(requests).toEqual(["anthropic/opus", "openai/gpt"]);
    now = reset * 1000 + 1_000;
    await availability.checkHolds();
    expect(requests).toEqual(["anthropic/opus", "openai/gpt", "ping anthropic/opus"]);
    expect(availability.held("anthropic", "sonnet")).toBeUndefined();
    expect(works).toEqual(["openai/gpt: ", "anthropic/opus: anthropic"]);
  });

  it("lets one request out before the named time once a message came, and pings a minute later when that request came too soon after the last one", async () => {
    const reset = now / 1000 + 86_400;
    const limited = {
      status: 429,
      headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": "seven_day" },
      message: { errorMessage: RATE_LIMIT },
    };
    const { models, requests } = provider(limited, limited, limited);
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const stop = `Pots stopped asking anthropic/opus: its usage limit is reached. (Pots: its provider says to wait until ${iso(reset * 1000)})`;
    await run(availability, watched, model("opus"));

    now += 10 * MINUTE;
    availability.allowTry("anthropic", "opus");
    expect((await run(availability, watched, model("opus"), failingOf({ sent: 1, stopped: true }))).errorMessage).toBe(stop);
    now += 10 * MINUTE;
    await availability.checkHolds();
    await run(availability, watched, model("opus"));
    expect(requests).toEqual(["anthropic/opus", "anthropic/opus"]);

    availability.allowTry("anthropic", "opus");
    await run(availability, watched, model("opus"));
    now += 1_000;
    availability.allowTry("anthropic", "opus");
    expect((await run(availability, watched, model("opus"))).errorMessage).toBe(stop);
    expect(requests).toHaveLength(3);
    now += MINUTE;
    await availability.checkHolds();
    expect(requests.slice(3)).toEqual(["ping anthropic/opus"]);
    expect(availability.held("anthropic", "opus")).toBeUndefined();
    expect((await run(availability, watched, model("opus"))).stopReason).toBe("stop");
  });

  it("sends nothing within a minute of a refused ping before the named time, and pings again for the message that came then", async () => {
    const reset = now / 1000 + 86_400;
    const limited = {
      status: 429,
      headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": "seven_day" },
      message: { errorMessage: RATE_LIMIT },
    };
    const { models, requests } = provider(limited, limited);
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    await run(availability, watched, model("opus"));
    now += 10_000;
    availability.allowTry("anthropic", "opus");
    await run(availability, watched, model("opus"));
    now += MINUTE;
    await availability.checkHolds();
    expect(requests).toEqual(["anthropic/opus", "ping anthropic/opus"]);

    now += 1_000;
    availability.allowTry("anthropic", "opus");
    await run(availability, watched, model("opus"));
    expect(requests).toHaveLength(2);
    now += MINUTE;
    await availability.checkHolds();
    expect(requests.slice(2)).toEqual(["ping anthropic/opus"]);
    expect(availability.held("anthropic", "opus")).toBeUndefined();
  });

  it("pings a held model for a new child, also before the named time, at most once a minute, and once for children that start together", async () => {
    const limited = { status: 429, headers: { "retry-after": "86400" }, message: { errorMessage: RATE_LIMIT } };
    const { models, requests } = provider(limited, limited);
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const refused = async () => {
      await availability.tryForChild("anthropic", "opus");
      return availability.refusesChild("anthropic", "opus");
    };
    expect(await refused()).toBeUndefined();
    await run(availability, watched, model("opus"));
    now += MINUTE - 1;
    expect(await refused()).toBe(availability.held("anthropic", "opus")!.stop);
    expect(requests).toEqual(["anthropic/opus"]);

    now += 1;
    expect(await refused()).toBe(availability.held("anthropic", "opus")!.stop);
    expect(availability.held("anthropic", "opus")!.until).toBe(now + 86_400_000);
    now += MINUTE - 1;
    expect(await refused()).toBeDefined();
    expect(requests.slice(1)).toEqual(["ping anthropic/opus"]);

    now += 1;
    expect(await Promise.all([refused(), refused()])).toEqual([undefined, undefined]);
    expect(requests.slice(2)).toEqual(["ping anthropic/opus"]);
    expect(availability.held("anthropic", "opus")).toBeUndefined();
  });

  it("does not spin the timer when the account's limit comes right after a message came for one of its models", async () => {
    vi.useFakeTimers({ now });
    const timer = vi.spyOn(globalThis, "setTimeout");
    const availability = new Availability();
    try {
      const { models, requests } = provider(
        { status: 429, headers: { "retry-after": "3600" }, message: { errorMessage: RATE_LIMIT } },
        { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(now / 1000 + 7_200), "anthropic-ratelimit-unified-representative-claim": "seven_day" }, message: { errorMessage: RATE_LIMIT } },
      );
      const watched = availability.wrap(models);
      await ask(watched, model("opus"));
      availability.start();
      availability.allowTry("anthropic", "opus");
      await ask(watched, model("sonnet"));
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(requests).toEqual(["anthropic/opus", "anthropic/sonnet"]);
      expect(timer.mock.calls.filter(([, delay]) => delay === 0)).toHaveLength(0);
    } finally {
      availability.close();
      timer.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not spin the timer when a model's wait ends before the account resets, and checks both at reset", async () => {
    vi.useFakeTimers({ now });
    const timer = vi.spyOn(globalThis, "setTimeout");
    const availability = new Availability();
    try {
      const reset = now + 602_000;
      const { models, requests } = provider(
        { status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } },
        { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset / 1000), "anthropic-ratelimit-unified-representative-claim": "seven_day" }, message: { errorMessage: RATE_LIMIT } },
      );
      const watched = availability.wrap(models);
      await ask(watched, model("opus"));
      await ask(watched, model("sonnet"));
      availability.start();
      await vi.advanceTimersByTimeAsync(reset - now - 1);
      expect(availability.holds()[0]).toMatchObject({ model: "anthropic/opus", until: now + 600_000 });
      expect(requests).toEqual(["anthropic/opus", "anthropic/sonnet"]);
      expect(timer.mock.calls.filter(([, delay]) => delay === 0)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(requests.slice(2).sort()).toEqual(["ping anthropic/opus", "ping anthropic/sonnet"]);
      expect(availability.holds()).toEqual([]);
    } finally {
      availability.close();
      timer.mockRestore();
      vi.useRealTimers();
    }
  });

  it("holds only the model a limit names when the limit is not the whole account's, and believes no time over 8 days away", async () => {
    const { models, requests } = provider(
      { status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } },
      { status: 429, headers: { "retry-after-ms": String(9 * 24 * 60 * MINUTE) }, message: { errorMessage: RATE_LIMIT } },
    );
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    expect((await ask(watched, model("opus"))).errorMessage).toMatch(/^Pots stopped asking anthropic\/opus: its usage limit is reached\. \(Pots: its provider says to wait until /);
    expect(availability.held("anthropic", "opus")).toMatchObject({ all: false, until: now + 600_000 });
    expect(availability.held("anthropic", "sonnet")).toBeUndefined();
    const far = await ask(watched, model("sonnet"));
    expect(far.errorMessage).toBe(RATE_LIMIT);
    expect(isRetryableAssistantError(far)).toBe(true);
    expect(requests).toEqual(["anthropic/opus", "anthropic/sonnet"]);
  });

  it("stops a run at its 9th failed try in a row, or at the 3rd that may have cost money, and holds its model", async () => {
    const once = async (reply: Parameters<typeof provider>[0], failing: Failing, which = model("opus")) => {
      const { models } = provider(reply);
      const availability = new Availability({ now: clock });
      const result = await run(availability, availability.wrap(models), which, failing);
      return { result, held: availability.held(which.provider, which.id) };
    };
    const overloaded = { status: 503, message: { errorMessage: "503 overloaded" } };
    const eighth = await once(overloaded, failingOf({ failures: 7, sent: 7, cause: "overloaded" }));
    expect(eighth.result.errorMessage).toBe("503 overloaded");
    expect(eighth.held).toBeUndefined();
    const ninth = await once(overloaded, failingOf({ since: now - 8 * MINUTE, unknownSince: now - 8 * MINUTE, failures: 8, sent: 8, cause: "overloaded" }));
    expect(ninth.result.errorMessage).toBe("Pots stopped asking anthropic/opus: its provider kept failing.");
    expect(isRetryableAssistantError(ninth.result)).toBe(false);
    expect(endedBy(ninth.result.errorMessage!)).toBe("stopped");
    expect(causeOf(ninth.result)).toBe("overloaded");
    expect(ninth.held).toMatchObject({ since: now - 8 * MINUTE, cause: "overloaded", error: "503 overloaded", checksEnd: now - 8 * MINUTE + CHECKS_MS, unchecked: false });
    const network = { status: 0, message: { errorMessage: "Connection error." } };
    expect((await once(network, failingOf({ failures: 12, sent: 7 }))).result.errorMessage).toBe("Connection error.");
    expect((await once(network, failingOf({ failures: 8, sent: 8 }))).result.errorMessage).toBe("Pots stopped asking anthropic/opus: its provider could not be reached over the network.");
    expect((await once(network, failingOf({ failures: 9, sent: 8, stopped: true }))).result.errorMessage).toMatch(/^Pots stopped asking/);
    const timedOut = { status: 504, message: { errorMessage: "504 gateway timeout", durationMs: COSTLY_MS } };
    expect((await once(timedOut, failingOf({ failures: 1, sent: 1, costly: 1 }))).result.errorMessage).toBe("504 gateway timeout");
    const slow = await once(timedOut, failingOf({ failures: 2, sent: 2, costly: 2 }));
    expect(slow.result.errorMessage).toBe("Pots stopped asking anthropic/opus: 3 requests got no answer in time, and each may have cost money.");
    expect(isRetryableAssistantError(slow.result)).toBe(false);
    expect(slow.held).toMatchObject({ cause: "slow" });
    expect((await once(timedOut, failingOf({ failures: 2, sent: 2, costly: 2 }), free("qwen3:8b"))).result.errorMessage).toBe("504 gateway timeout");
    // pi-ai reads a 503 in an error message, as in "llama-503", as a failure that may pass (https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/retry.ts#L63).
    expect((await once(overloaded, failingOf({ failures: 8, sent: 8 }), model("llama-503"))).result.errorMessage).toBe("Pots stopped asking the model: its provider kept failing.");
  });

  it("stops a run at once when a failure says the account's usage limit is reached or no usage is left, and holds the model, but not for a refused login", async () => {
    const once = async (reply: Parameters<typeof provider>[0]) => {
      const { models, requests } = provider(reply);
      const availability = new Availability({ now: clock });
      const result = await run(availability, availability.wrap(models), model("opus"));
      return { result, requests, held: availability.held("anthropic", "opus") };
    };
    const spent = await once({ status: 429, message: { errorMessage: OLLAMA } });
    expect(spent.requests).toEqual(["anthropic/opus"]);
    expect(spent.result.errorMessage).toBe("Pots stopped asking anthropic/opus: its usage limit is reached.");
    expect(isRetryableAssistantError(spent.result)).toBe(false);
    expect(endedBy(spent.result.errorMessage!)).toBe("noUsage");
    expect(causeOf(spent.result)).toBe("limit");
    expect(spent.held).toMatchObject({ cause: "limit", error: OLLAMA, unchecked: false });
    expect(spent.held?.until).toBeUndefined();
    const paid = await once({ status: 402, message: { errorMessage: "402 Payment Required" } });
    expect(paid.result.errorMessage).toBe("402 Payment Required");
    expect(paid.held).toMatchObject({ cause: "limit" });
    const login = await once({ status: 401, message: { errorMessage: "401 authentication_error: invalid x-api-key" } });
    expect(endedBy(login.result.errorMessage!)).toBe("login");
    expect(login.held).toBeUndefined();
  });

  it("answers each request to a held model with its stop, but lets one go out each minute when no time was named, and a compaction's summary is held too", async () => {
    const { models, requests } = provider({ status: 429, message: { errorMessage: OLLAMA } }, { status: 429, message: { errorMessage: OLLAMA } });
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const compactionSummary = async () => (await watched.completeSimple(model("haiku"), { messages: [] }, { cacheRetention: "none" })).errorMessage;
    expect(await compactionSummary()).toBe("Pots stopped asking anthropic/haiku: its usage limit is reached.");
    now += MINUTE - 1;
    const local = await run(availability, watched, model("haiku"), failingOf());
    expect(local.errorMessage).toBe("Pots stopped asking anthropic/haiku: its usage limit is reached.");
    expect(requests).toEqual(["anthropic/haiku"]);
    now += 1;
    expect(await compactionSummary()).toBe("Pots stopped asking anthropic/haiku: its usage limit is reached.");
    expect(await compactionSummary()).toBe("Pots stopped asking anthropic/haiku: its usage limit is reached.");
    expect(requests).toEqual(["anthropic/haiku", "anthropic/haiku"]);
    now += MINUTE;
    expect(await compactionSummary()).toBeUndefined();
    expect(availability.held("anthropic", "haiku")).toBeUndefined();
    expect(await compactionSummary()).toBeUndefined();
    expect(requests).toHaveLength(4);
  });

  it("pings a held model every 5 minutes with a tiny request when no time was named; its answer ends the hold and tells who listens", async () => {
    const { models, requests, pings } = provider({ status: 429, message: { errorMessage: OLLAMA } }, { status: 429, message: { errorMessage: OLLAMA } });
    const availability = new Availability({ now: clock });
    const works: string[] = [];
    availability.onWorks((providerId, id, ended) => works.push(`${providerId}/${id}: ${ended.join(" ")}`));
    const watched = availability.wrap(models);
    await run(availability, watched, model("opus"));
    now += PING_MS - 1;
    await availability.checkHolds();
    expect(requests).toEqual(["anthropic/opus"]);
    now += 1;
    await availability.checkHolds();
    expect(requests).toEqual(["anthropic/opus", "ping anthropic/opus"]);
    expect(pings[0]).toEqual({ context: { messages: [{ role: "user", content: "Reply with OK.", timestamp: now }] }, maxTokens: 16 });
    expect(availability.held("anthropic", "opus")).toMatchObject({ next: now + PING_MS });
    now += PING_MS;
    await availability.checkHolds();
    expect(requests).toEqual(["anthropic/opus", "ping anthropic/opus", "ping anthropic/opus"]);
    expect(availability.held("anthropic", "opus")).toBeUndefined();
    expect(works).toEqual(["anthropic/opus: anthropic/opus"]);
    now += PING_MS;
    await availability.checkHolds();
    expect(requests).toHaveLength(3);
  });

  it("stops pinging 6 hours after the model last answered when no time was named, tells who listens once, and still lets a request out each minute", async () => {
    const down = { status: 503, message: { errorMessage: "503 overloaded" } };
    const { models, requests } = provider(...Array.from({ length: 200 }, () => down));
    const availability = new Availability({ now: clock });
    const unchecked: string[] = [];
    availability.onUnchecked((providerId, id) => unchecked.push(`${providerId}/${id}`));
    const watched = availability.wrap(models);
    const since = now - 8 * MINUTE;
    await run(availability, watched, model("opus"), failingOf({ since, unknownSince: since, failures: 8, sent: 8 }));
    for (let each = 0; each < 100; each++) {
      now += PING_MS;
      await availability.checkHolds();
    }
    const pinged = requests.filter((each) => each.startsWith("ping")).length;
    expect(pinged).toBe(Math.floor((CHECKS_MS - 8 * MINUTE) / PING_MS));
    expect(unchecked).toEqual(["anthropic/opus"]);
    expect(availability.held("anthropic", "opus")).toMatchObject({ unchecked: true });
    expect(availability.held("anthropic", "opus")?.next).toBeUndefined();
    expect(availability.refusesChild("anthropic", "opus")).toBeUndefined();
    await run(availability, watched, model("opus"), failingOf({ since, failures: 9, sent: 8, stopped: true }));
    expect(requests.at(-1)).toBe("anthropic/opus");
    now += MINUTE;
    const child = await run(availability, watched, model("opus"));
    expect(requests.at(-1)).toBe("anthropic/opus");
    expect(child.errorMessage).toBe("Pots stopped asking anthropic/opus: its provider kept failing.");
    expect(availability.refusesChild("anthropic", "opus")).toBe(availability.held("anthropic", "opus")!.stop);
    now += MINUTE;
    expect(availability.refusesChild("anthropic", "opus")).toBeUndefined();
  });

  it("pings a held model within a minute when asked to, at most once a minute, also one it no longer checks, and lets no request out for it", async () => {
    const spent = { status: 429, message: { errorMessage: OLLAMA, timestamp: now } };
    const { models, requests } = provider(...Array.from({ length: 100 }, () => spent));
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    await run(availability, watched, model("opus"), failingOf());
    const pings = () => requests.filter((each) => each.startsWith("ping")).length;
    const askFor = async (minutes: number) => {
      const before = pings();
      for (let each = 0; each < minutes * 3; each++) {
        availability.ask("anthropic", "opus");
        now += PING_MS / 15;
        await availability.checkHolds();
      }
      return pings() - before;
    };
    expect(await askFor(3)).toBe(3);

    now += CHECKS_MS;
    await availability.checkHolds();
    expect(availability.held("anthropic", "opus")?.unchecked).toBe(true);
    const before = pings();
    now += PING_MS;
    await availability.checkHolds();
    expect(pings()).toBe(before);
    expect(await askFor(2)).toBe(2);
    expect(availability.held("anthropic", "opus")?.unchecked).toBe(true);

    const named = provider({ status: 429, headers: { "retry-after": "86400" }, message: { errorMessage: RATE_LIMIT, timestamp: now } });
    const until = now + 86_400_000;
    const other = new Availability({ now: clock });
    const guarded = other.wrap(named.models);
    await run(other, guarded, model("opus"), failingOf());
    expect(other.held("anthropic", "opus")?.until).toBe(until);
    const out = named.requests.length;
    other.ask("anthropic", "opus");
    now += PING_MS / 5;
    await run(other, guarded, model("opus"), failingOf());
    expect(named.requests).toHaveLength(out);
  });

  it("asks a model watched since long ago once, and no more after the 6 hours that began then", async () => {
    const spent = { status: 429, message: { errorMessage: OLLAMA, timestamp: now } };
    const { models, requests } = provider(...Array.from({ length: 100 }, () => spent));
    const availability = new Availability({ now: clock });
    availability.wrap(models);
    const minutes = async (count: number) => {
      for (let each = 0; each < count; each++) {
        await availability.checkHolds();
        now += PING_MS / 5;
      }
      return requests.length;
    };
    availability.watch("anthropic", "opus", { cause: "limit", error: "limit", since: now - 2 * CHECKS_MS, checksEnd: now - CHECKS_MS });
    expect(await minutes(60)).toBe(1);
    availability.ask("anthropic", "opus");
    expect(await minutes(60)).toBe(2);
    availability.watch("anthropic", "sonnet", { cause: "limit", error: "limit", since: now - CHECKS_MS + 2 * PING_MS, checksEnd: now + 2 * PING_MS });
    expect(await minutes(60)).toBe(4);
  });

  it("checks a model again after a time a request names once Pots had stopped checking it", async () => {
    const down = { status: 503, message: { errorMessage: "503 overloaded" } };
    const named = { status: 503, headers: { "retry-after": "3600" }, message: { errorMessage: "503 overloaded" } };
    const { models, requests } = provider(...Array.from({ length: 71 }, () => down), named, down, down);
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const since = now - 8 * MINUTE;
    await run(availability, watched, model("opus"), failingOf({ since, unknownSince: since, failures: 8, sent: 8 }));
    for (let each = 0; each < 100; each++) {
      now += PING_MS;
      await availability.checkHolds();
    }
    expect(requests).toHaveLength(71);
    expect(availability.held("anthropic", "opus")).toMatchObject({ unchecked: true });
    now += MINUTE;
    await run(availability, watched, model("opus"), failingOf({ since, failures: 9, sent: 8, stopped: true }));
    const until = now + 3_600_000;
    expect(availability.held("anthropic", "opus")).toMatchObject({ until, unchecked: false });
    now = until + 1_000;
    await availability.checkHolds();
    now += PING_MS;
    await availability.checkHolds();
    expect(requests.slice(72)).toEqual(["ping anthropic/opus", "ping anthropic/opus"]);
    expect(availability.held("anthropic", "opus")).toMatchObject({ unchecked: false, next: now + PING_MS });
  });

  it("moves the next ping to a time a ping's response names", async () => {
    const { models, requests } = provider({ status: 429, message: { errorMessage: OLLAMA } }, { status: 429, headers: { "retry-after": "3600" }, message: { errorMessage: OLLAMA } });
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    await run(availability, watched, model("opus"));
    now += PING_MS;
    await availability.checkHolds();
    const named = now + 3_600_000;
    expect(availability.held("anthropic", "opus")).toMatchObject({ until: named });
    now += 30 * MINUTE;
    await availability.checkHolds();
    expect(requests.filter((each) => each.startsWith("ping"))).toHaveLength(1);
    now = named + 1_000;
    await availability.checkHolds();
    expect(requests.filter((each) => each.startsWith("ping"))).toHaveLength(2);
    expect(availability.held("anthropic", "opus")).toBeUndefined();
  });

  it("ends every wait and hold at a new login, and tells who listens; the empty auth.json pi makes is none", async () => {
    dir = mkdtempSync(join(tmpdir(), "pots-availability-"));
    const auth = join(dir, "auth.json");
    const refused = { status: 429, headers: { "retry-after": "86400" }, message: { errorMessage: RATE_LIMIT } };
    const { models, requests } = provider(refused, refused);
    const availability = new Availability({ authFile: auth, now: clock });
    const logins: number[] = [];
    availability.onLoginsChanged(() => logins.push(1));
    const watched = availability.wrap(models);
    expect(availability.wrap(watched)).toBe(watched);
    await ask(watched, model("opus"));
    expect(availability.held("anthropic", "opus")).toBeDefined();
    // pi writes an empty auth.json, "{}", when there is none (https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/auth-storage.ts#L75-L79).
    writeFileSync(auth, "{}");
    await ask(watched, model("opus"));
    expect(requests).toHaveLength(1);
    writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth", access: "new" } }));
    await ask(watched, model("opus"));
    expect(requests).toHaveLength(2);
    expect(logins).toHaveLength(1);
    expect(availability.held("anthropic", "opus")).toBeDefined();
    writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth", access: "newer" } }));
    availability.checkLogins();
    expect(availability.held("anthropic", "opus")).toBeUndefined();
    expect(availability.waitFor("anthropic", "opus")).toBeUndefined();
    expect(logins).toHaveLength(2);
  });

  it("checks a model that children stopped for before a restart with pings, the first at once, and lets its requests go out", async () => {
    const { models, requests } = provider({ status: 429, message: { errorMessage: OLLAMA } });
    const availability = new Availability({ now: clock });
    const works: string[] = [];
    availability.onWorks((providerId, id, ended) => works.push(`${providerId}/${id}: ${ended.join(" ")}`));
    const watched = availability.wrap(models);
    availability.watch("agy", "neon", { cause: "limit", error: OLLAMA, since: now - 10 * MINUTE });
    expect(availability.held("agy", "neon")).toBeUndefined();
    expect(availability.holds()).toMatchObject([{ model: "agy/neon", passive: true, next: now }]);
    await availability.checkHolds();
    expect(requests).toEqual(["ping agy/neon"]);
    expect((await ask(watched, model("neon", "agy"))).stopReason).toBe("stop");
    expect(availability.holds()).toEqual([]);
    expect(works).toEqual(["agy/neon: agy/neon"]);
  });

  it("makes one try for a new run after a stop for a usage limit, sends no 4th request that may have cost money after a restart, and keeps a near time of a stop", async () => {
    const once = async (reply: Parameters<typeof provider>[0], failing: Failing) => {
      const { models, requests } = provider(reply);
      const availability = new Availability({ now: clock });
      const result = await run(availability, availability.wrap(models), model("opus"), failing);
      return { result, requests, held: availability.held("anthropic", "opus") };
    };
    const overloaded = { status: 503, message: { errorMessage: "503 overloaded" } };
    const afterLimit = await once(overloaded, failingOf({ failures: 1, sent: 0, stopped: true, stopError: "Pots stopped asking anthropic/opus: its usage limit is reached." }));
    expect(afterLimit.result.errorMessage).toBe("Pots stopped asking anthropic/opus: its provider kept failing.");
    expect((await once(overloaded, failingOf({ failures: 1, sent: 1, stopped: true, stopError: "401 invalid x-api-key" }))).result.errorMessage).toBe("503 overloaded");
    const usedTry = await once(overloaded, failingOf({ failures: 3, sent: 2, costly: 3, stopped: true, stopError: "Pots stopped asking anthropic/opus: 3 requests got no answer in time, and each may have cost money.", cutAfterNewestFailure: true }));
    expect(usedTry.requests).toEqual([]);
    const cutOnly = provider(overloaded);
    const cutWatch = new Availability({ now: clock });
    const signal = new AbortController().signal;
    cutWatch.request(signal, undefined, { since: now - MINUTE, costly: 3 });
    const cut = await ask(cutWatch.wrap(cutOnly.models), model("opus"), signal);
    expect(cutOnly.requests).toEqual([]);
    expect(cut.errorMessage).toBe("Pots stopped asking anthropic/opus: 3 requests got no answer in time, and each may have cost money.");
    expect(cutWatch.held("anthropic", "opus")).toMatchObject({ cause: "slow", since: now - MINUTE });
    const third = provider({ status: 504, message: { errorMessage: "upstream request timeout", durationMs: COSTLY_MS } });
    const thirdWatch = new Availability({ now: clock });
    const thirdSignal = new AbortController().signal;
    thirdWatch.request(thirdSignal, undefined, { since: now - MINUTE, costly: 2 });
    const stopped = await ask(thirdWatch.wrap(third.models), model("opus"), thirdSignal);
    expect(third.requests).toEqual(["anthropic/opus"]);
    expect(stopped.errorMessage).toBe("Pots stopped asking anthropic/opus: 3 requests got no answer in time, and each may have cost money.");
    const costly = await once(overloaded, failingOf({ failures: 2, sent: 2, costly: 3 }));
    expect(costly.requests).toEqual([]);
    expect(costly.result.errorMessage).toBe("Pots stopped asking anthropic/opus: 3 requests got no answer in time, and each may have cost money.");
    expect(costly.held).toMatchObject({ cause: "slow" });
    const near = await once({ status: 503, headers: { "retry-after": "60" }, message: { errorMessage: "503 overloaded" } }, failingOf({ failures: 8, sent: 8 }));
    expect(near.result.errorMessage).toBe(`Pots stopped asking anthropic/opus: its provider kept failing. (Pots: its provider says to wait until ${iso(now + 60_000)})`);
    expect(near.held).toMatchObject({ until: now + 60_000 });
  });

  it("holds the model for a 429 that pi-ai does not count as passing, also when its words are only a code, with the time it names", async () => {
    for (const errorMessage of ['429: {"type":"GoUsageLimitError"}', "429: subscription_sharing_usage_limit_exceeded", '429 {"code":"1308","message":"limit"}']) {
      const { models } = provider({ status: 429, message: { errorMessage } });
      const availability = new Availability({ now: clock });
      const result = await ask(availability.wrap(models), model("opus"));
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(endedBy(result.errorMessage!)).toBe("noUsage");
      expect(availability.held("anthropic", "opus")).toMatchObject({ cause: "limit" });
    }
    const { models } = provider({ status: 429, headers: { "retry-after": "3600" }, message: { errorMessage: "429 insufficient_quota" } });
    const availability = new Availability({ now: clock });
    await ask(availability.wrap(models), model("opus"));
    expect(availability.held("anthropic", "opus")).toMatchObject({ until: now + 3_600_000 });
  });

  it("pings a held model every 5 minutes also while requests go out each minute, and stops at the 6 hours; a ping that learns an account's time holds the account", async () => {
    const down = { status: 503, message: { errorMessage: "503 overloaded" } };
    const { models, requests } = provider(...Array.from({ length: 600 }, () => down));
    const availability = new Availability({ now: clock });
    const unchecked: string[] = [];
    availability.onUnchecked((providerId, id) => unchecked.push(`${providerId}/${id}`));
    const watched = availability.wrap(models);
    await run(availability, watched, model("opus"), failingOf({ failures: 8, sent: 8 }));
    for (let minute = 1; minute <= 7 * 60; minute++) {
      now += MINUTE;
      await run(availability, watched, model("opus"), failingOf({ failures: 9, sent: 8, stopped: true, stopError: "Pots stopped asking anthropic/opus: its provider kept failing." }));
      await availability.checkHolds();
    }
    expect(requests.filter((each) => each.startsWith("ping")).length).toBe(Math.floor(CHECKS_MS / PING_MS) - 1);
    expect(unchecked).toEqual(["anthropic/opus"]);
    const reset = now / 1000 + PING_MS / 1000 + 3_600;
    const account = provider(
      { status: 429, message: { errorMessage: OLLAMA } },
      { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": "five_hour" }, message: { errorMessage: RATE_LIMIT } },
    );
    const second = new Availability({ now: clock });
    await run(second, second.wrap(account.models), model("opus"));
    now += PING_MS;
    await second.checkHolds();
    expect(account.requests).toEqual(["anthropic/opus", "ping anthropic/opus"]);
    expect(second.held("anthropic", "sonnet")).toMatchObject({ all: true, until: reset * 1000 });
  });

  it("counts a compaction's summary failures for each conversation", async () => {
    const down = () => ({ status: 503, message: { errorMessage: "503 overloaded" } });
    const { models } = provider(...Array.from({ length: 9 }, down), ...Array.from({ length: 9 }, down));
    const watched = new Availability({ now: clock }).wrap(models);
    const compactionSummary = async (sessionId: string) => (await watched.completeSimple(model("opus"), { messages: [] }, { cacheRetention: "none", sessionId })).errorMessage;
    for (let each = 0; each < 8; each++) {
      expect(await compactionSummary("a")).toBe("503 overloaded");
      expect(await compactionSummary("b")).toBe("503 overloaded");
    }
    expect(await compactionSummary("a")).toBe("Pots stopped asking anthropic/opus: its provider kept failing.");
  });

  it("counts the failures of requests of no conversation in memory, a compaction's summary apart from a judge's, until one works", async () => {
    const down = () => ({ status: 503, message: { errorMessage: "503 overloaded" } });
    const works = { status: 200, message: { stopReason: "stop" as const } };
    const timedOut = () => ({ status: 504, message: { errorMessage: "504 gateway timeout", durationMs: COSTLY_MS } });
    const { models, requests } = provider(...[1, 2, 3, 4].map(down), works, ...[5, 6, 7, 8, 9].map(down), ...[1, 2, 3, 4].map(timedOut));
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const compactionSummary = async (which = model("opus")) => (await watched.completeSimple(which, { messages: [] }, { cacheRetention: "none" })).errorMessage;
    const judge = async () => (await watched.completeSimple(model("opus"), { messages: [] }, { cacheRetention: "short" })).errorMessage;
    for (let each = 0; each < 4; each++) expect(await compactionSummary()).toBe("503 overloaded");
    expect(await judge()).toBeUndefined();
    for (let each = 0; each < 4; each++) expect(await compactionSummary()).toBe("503 overloaded");
    expect(await compactionSummary()).toBe("Pots stopped asking anthropic/opus: its provider kept failing.");
    expect(await judge()).toBe("Pots stopped asking anthropic/opus: its provider kept failing.");
    expect(requests).toHaveLength(10);
    for (let each = 0; each < 4; each++) expect(await compactionSummary(free("qwen3:8b"))).toBe("504 gateway timeout");
  });

  it("holds a model whose overloaded provider named a near time, with a failure that passes and says so", async () => {
    const { models } = provider({ status: 529, headers: { "retry-after": "120" }, message: { errorMessage: "529 overloaded_error" } });
    const watched = new Availability({ now: clock }).wrap(models);
    await ask(watched, model("opus"));
    const held = await ask(watched, model("opus"));
    expect(isRetryableAssistantError(held)).toBe(true);
    expect(causeOf(held)).toBe("overloaded");
  });

  it("holds a classifier judge's requests as it holds a chat model's, after its 429 named a time", async () => {
    const calls: string[] = [];
    const models = {
      classify: async (which: Model<Api>, _context: unknown, options?: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: Model<Api>) => Promise<void> }) => {
        calls.push(which.id);
        await options?.onResponse?.({ status: 429, headers: { "retry-after": "30" } }, which);
        return { api: "pi-decision", provider: which.provider, model: which.id, answers: {}, stopReason: "error", errorMessage: "429 too many requests", timestamp: now };
      },
    } as unknown as Models;
    const watched = new Availability({ now: clock }).wrap(models);
    const jev = { id: "jev-latest", provider: "typesafe", api: "pi-decision" } as unknown as Parameters<Models["classify"]>[0];
    await watched.classify(jev, { state: {}, questions: {} } as never);
    const held = await watched.classify(jev, { state: {}, questions: {} } as never);
    expect(calls).toEqual(["jev-latest"]);
    expect(held).toMatchObject({ stopReason: "error", errorMessage: expect.stringMatching(/^Pots did not send this request: .*\(HTTP 429\)/) });
  });
});

describe("the lines Pots posts while the model cannot answer", () => {
  it("say why and when the bot goes on, in English or in the bot's own texts", () => {
    const now = Date.parse("2026-12-02T03:00:00.000Z");
    const until = now + 30 * MINUTE;
    expect(waitingLine(OUTAGE_LINES, "limit", until, now)).toBe(`I am stuck: my model's usage limit is reached. I will carry on by myself at about ${formatClock(until, now)}.`);
    expect(waitingLine(OUTAGE_LINES, "network", undefined, now)).toBe("I am stuck: I cannot reach my model's provider over the network (if this goes on, check the connection or the proxy of the computer I run on). I will carry on by myself when it answers again.");
    const chinese = outageLines({ waiting: "我卡住了：{cause}。我会{when}自己接着做。", limit: "模型用量到上限了", at: "在大约 {time}" });
    expect(waitingLine(chinese, "limit", until, now)).toBe(`我卡住了：模型用量到上限了。我会在大约 ${formatClock(until, now)}自己接着做。`);
    expect(chinese.login).toBe(OUTAGE_LINES.login);
    expect(formatClock(now + 3 * 24 * 60 * MINUTE, now)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d \(.+\)$/);
    expect(formatClock(now, now)).toMatch(/^\d\d:\d\d \(.+\)$/);
  });

  it("say how a run stopped, when the bot goes on, and how to go on sooner", () => {
    const now = Date.parse("2026-12-02T03:00:00.000Z");
    const until = now + 3 * 60 * MINUTE;
    expect(endedLine(OUTAGE_LINES, "noUsage", "limit", until, now)).toBe(
      `I stopped: my model's usage limit is reached. I will carry on by myself at about ${formatClock(until, now)}. To go on sooner, someone can add usage and write to me, or, on the computer I run on, sign in to another account with pots login or switch my model.`,
    );
    expect(endedLine(OUTAGE_LINES, "noUsage", "limit", undefined, now)).toBe(
      "I stopped: my model's usage limit is reached. I will carry on by myself when it answers again. To go on sooner, someone can add usage and write to me, or, on the computer I run on, sign in to another account with pots login or switch my model.",
    );
    expect(endedLine(OUTAGE_LINES, "stopped", "network", undefined, now)).toBe(
      "I stopped: I cannot reach my model's provider over the network (if this goes on, check the connection or the proxy of the computer I run on). I will carry on by myself when it answers again. To go on sooner, someone can sign in to another account with pots login, or switch my model, on the computer I run on.",
    );
    expect(endedLine(OUTAGE_LINES, "stopped", "overloaded", now - 1, now)).toMatch(/I will carry on by myself when it answers again\./);
    expect(endedLine(OUTAGE_LINES, "login", "other", undefined, now)).toBe(OUTAGE_LINES.login);
  });

  it("say how a run ended, from the error that ended it", () => {
    expect(endedBy(stopError("ollama/glm-4.6", "limit"))).toBe("noUsage");
    expect(endedBy(stopError("ollama/glm-4.6", "network"))).toBe("stopped");
    expect(endedBy(`Compaction failed: ${stopError("ollama/glm-4.6", "slow")}`)).toBe("stopped");
    expect(noUsageLeft('429: {"message":"you (alice) have reached your session usage limit, upgrade for higher limits","type":"invalid_request_error"}')).toBe(true);
    expect(noUsageLeft("429: you have reached your weekly usage limit")).toBe(true);
    expect(noUsageLeft("429 rate_limit_error")).toBe(false);
    expect(noUsageLeft("429 too many requests")).toBe(false);
    expect(noUsageLeft("429: Rate limit reached for the model, try again in 20ms")).toBe(false);
    expect(endedBy(GAVE_UP)).toBe("stopped");
    expect(endedBy(TOO_SLOW)).toBe("stopped");
    expect(endedBy(`Compaction failed: ${TOO_SLOW}`)).toBe("stopped");
    expect(carriesOn("stopped")).toBe(true);
    expect(carriesOn("noUsage")).toBe(true);
    expect(carriesOn("refused")).toBe(false);
    expect(endedBy('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')).toBe("login");
    expect(endedBy("403 Forbidden")).toBe("login");
    expect(endedBy("You exceeded your current quota, please check your plan and billing details. insufficient_quota")).toBe("noUsage");
    expect(endedBy("402 Payment Required")).toBe("noUsage");
    expect(endedBy('400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}')).toBe("refused");
    expect(endedBy("400 invalid_request_error: max_tokens must be greater than zero")).toBe("refused");
    expect(endedBy("You have hit your ChatGPT usage limit (pro plan). Try again in ~40 min.")).toBe("noUsage");
    expect(endedBy("400 Invalid 'max_tokens': integer below minimum value.")).toBe("refused");
    expect(endedBy("Compaction failed: Summarization failed: 401: invalid_grant")).toBe("login");
  });

  it("come from bot.json's outage, which takes only the keys of the lines, and drops those of earlier versions with a notice", () => {
    const dir = mkdtempSync(join(tmpdir(), "pots-outage-"));
    try {
      const file = join(dir, "bot.json");
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], outage: { waiting: "我卡住了：{cause}。我会{when}自己接着做。" } }));
      expect(readDefinition(file).definition.outage).toEqual({ waiting: "我卡住了：{cause}。我会{when}自己接着做。" });
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], outage: { stuck: "…" } }));
      expect(() => readDefinition(file)).toThrow(/"outage" must be an object of texts, each one a line Pots posts for you while your model cannot answer: waiting, limit, /);
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], outage: { gaveUp: "我不试了。", tooSlow: "我暂停了。", limit: "模型用量到上限了" } }));
      const read = readDefinition(file);
      expect(read.definition.outage).toEqual({ limit: "模型用量到上限了" });
      expect(read.notice).toMatch(/^"gaveUp" and "tooSlow" in bot.json's "outage" are no longer used, and ignored/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads bot.json's fallback list as strings or objects with optional thinking, and reports invalid entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "pots-fallback-"));
    try {
      const file = join(dir, "bot.json");
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], fallback: ["openai/gpt", { model: "anthropic/sonnet", thinking: "high" }] }));
      expect(readDefinition(file).definition.fallback).toEqual([{ model: "openai/gpt" }, { model: "anthropic/sonnet", thinking: "high" }]);
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], fallback: [] }));
      expect(readDefinition(file).definition.fallback).toEqual([]);
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [] }));
      expect(readDefinition(file).definition.fallback).toBeUndefined();

      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], fallback: "openai/gpt" }));
      expect(() => readDefinition(file)).toThrow(/"fallback" must be a list of "provider\/modelId"/);
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], fallback: ["nope"] }));
      expect(() => readDefinition(file)).toThrow(/"fallback" entry 0 must be "provider\/modelId"/);
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], fallback: [{ model: "nope" }] }));
      expect(() => readDefinition(file)).toThrow(/"fallback" entry 0: "model" must be "provider\/modelId"/);
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], fallback: [{ model: "openai/gpt", thinking: "huge" }] }));
      expect(() => readDefinition(file)).toThrow(/"fallback" entry 0: "thinking" must be off, minimal, low, medium, high, xhigh or max/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the note the agent reads when its model answers again", () => {
  const failing = (ended: Failing["ended"]): Failing => ({
    since: Date.parse("2026-12-02T03:00:00.000Z"),
    last: Date.parse("2026-12-03T03:00:10.000Z"),
    failures: 290,
    sent: 9,
    costly: 0,
    unknownSince: Date.parse("2026-12-02T03:00:00.000Z"),
    cause: "network",
    error: "Connection error.",
    ended,
    stopped: true,
  });
  const status = { used: 100_000, window: 1_000_000, compactAt: 900_000 };
  const at = Date.parse("2026-12-03T03:00:10.000Z");

  it("names one run that ended, without the error's own full stop", () => {
    const note = renderModelBack(failing([{ at, error: GAVE_UP }]), [], at + MINUTE, status);
    expect(note).toMatch(/\nA run ended without an answer: .+ \(Pots stopped trying: the model has not answered for 24 hours\)\. The wakes of that run are earlier in this conversation, with no answer\.\n/);
    expect(note).not.toContain(".).");
  });

  it("names the first and the last of more than 3 runs that ended, and the children that stopped for their model", () => {
    const ends = [1, 2, 3, 4, 5].map((each) => ({ at: at - each * MINUTE, error: stopError("ollama/glm-4.6", "limit") })).reverse();
    const child = { id: "c1", title: "prices", conversationId: "4", place: "test:#general", thinking: "xhigh", startedAt: at - 10 * MINUTE, endedAt: at - 5 * MINUTE, failed: `model_error: ${stopError("ollama/glm-4.6", "limit")}` } as const;
    const note = renderModelBack(failing(ends), [], at + MINUTE, status, [{ child, model: "ollama/glm-4.6" }]);
    expect(note).toMatch(/\n5 runs ended without an answer, the first at .+ \(Pots stopped asking ollama\/glm-4\.6: its usage limit is reached\), the last at .+\. The wakes of those runs are earlier/);
    expect(note).toMatch(/\nYour children that stopped for their model meanwhile, and wait for a message:\n- c1 "prices", for test:#general, stopped at .+ \(model_error: Pots stopped asking ollama\/glm-4\.6: its usage limit is reached\)\n/);
    const wake = renderModelReturn([{ child, model: "ollama/glm-4.6" }], at + MINUTE, status);
    expect(wake).toMatch(/^\[wake\] ollama\/glm-4\.6 answers again\nNow: .+\nYour children that stopped for ollama\/glm-4\.6, and wait for a message:\n- c1 "prices"/);
  });

  it("says of each line Pots posted whether it went out", () => {
    const line = (state: string) => ({ place: "test:#general", name: null, text: `a ${state} line`, state, at });
    const note = renderModelBack(failing([]), [line("sent"), line("unsent"), line("sending")], at + MINUTE, status);
    expect(note).toMatch(/"a sent line"\n/);
    expect(note).toMatch(/"a unsent line" \(not delivered: the chat app did not take it\)\n/);
    expect(note).toMatch(/"a sending line"; it may have gone through \(a message may have been sent\)\n/);
  });

  it("names several runs that ended", () => {
    const note = renderModelBack(failing([{ at: at - MINUTE, error: "401: the login expired" }, { at, error: TOO_SLOW }]), [], at + MINUTE, status);
    expect(note).toMatch(/\n2 runs ended without an answer: .+ \(401: the login expired\); .+ \(Pots stopped trying: 3 requests .+ may have cost money\)\. The wakes of those runs are earlier in this conversation, with no answer\.\n/);
    expect(note).not.toContain(".).");
  });
});

describe("fallback availability checks", () => {
  it("distinguishes signed-out providers, timeouts (even when signal is ignored), and failures", async () => {
    const ok = { getAvailable: async () => [{ id: "helper" }] } as unknown as Models;
    expect(await availableModels(ok, "fake", 100)).toEqual({ status: "ok", ids: new Set(["helper"]) });

    const signedOut = { getAvailable: async () => [] } as unknown as Models;
    expect(await availableModels(signedOut, "locked", 100)).toEqual({ status: "ok", ids: new Set() });

    const hung = { getAvailable: () => new Promise(() => {}) } as unknown as Models;
    expect(await availableModels(hung, "slow", 20)).toEqual({ status: "timeout" });

    const aborted = {
      getAvailable: (_provider: string, options?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal!.reason));
        }),
    } as unknown as Models;
    expect(await availableModels(aborted, "slow", 20)).toEqual({ status: "timeout" });

    const broken = { getAvailable: async () => { throw new Error("boom"); } } as unknown as Models;
    expect(await availableModels(broken, "broken", 100)).toEqual({ status: "failed" });

    const throwing = { getAvailable: () => { throw new Error("sync boom"); } } as unknown as Models;
    expect(await availableModels(throwing, "broken", 100)).toEqual({ status: "failed" });
  });
});
