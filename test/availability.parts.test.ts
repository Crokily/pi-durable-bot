import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type AssistantMessage, isRetryableAssistantError, type Model, type Models } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { Availability, causeOf, COSTLY_MS, type Failing, GIVE_UP_MS, MODEL_BACK_ENTRY, mayHaveCost, PING_MS, priced, readFailing } from "../src/agent/availability.ts";
import { readDefinition } from "../src/bot/definition.ts";
import { renderModelBack } from "../src/bot/prompt.ts";
import { carriesOn, endedBy, GAVE_UP, NO_USAGE, noUsageLeft, OUTAGE_LINES, outageLines, TOO_SLOW, waitingLine } from "../src/core/outage.ts";
import { formatClock } from "../src/core/time.ts";

// Pots' watch on model requests (src/agent/availability.ts) and the lines it posts (src/core/outage.ts), on their own:
// what a failure's response and its journal say, and what a run that waits does with it.

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function answer(stopReason: AssistantMessage["stopReason"], fields: Partial<AssistantMessage> = {}): AssistantMessage {
  return { role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "opus", usage, stopReason, timestamp: 0, ...fields };
}

const failed = (errorMessage: string, timestamp: number, durationMs = 1_000, fields: Partial<AssistantMessage> = {}) =>
  answer("error", { errorMessage, timestamp, durationMs, ...fields });

let ids = 0;
const entry = (message: AssistantMessage | { role: "user"; content: string; timestamp: number }, kind = message.role === "assistant" ? "pi.assistant" : "bot.wake"): EntryRecord =>
  ({ id: ++ids, conversationId: 0, kind, model: [message] }) as unknown as EntryRecord;

/** A journal of these entries, oldest first, read newest first in pages of two. */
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
        // A partial a restart cut off is no failure of the model.
        entry(answer("aborted", { timestamp: 150 })),
        entry(failed("Connection error.: read ECONNRESET", 200, 2_000)),
      ]),
    );
    expect(failing).toEqual({ since: 100, last: 2_200, failures: 2, costly: 0, unknownSince: 100, cause: "network", error: "Connection error.: read ECONNRESET", ended: [], stopped: false });
  });

  it("are none once the model answered, and end at the note the agent read when it answered again", async () => {
    expect(await readFailing(journal([entry(failed("503 overloaded", 100)), wake(200), entry(answer("toolUse", { timestamp: 300 }))]))).toBeUndefined();
    const failing = await readFailing(journal([entry(failed("503 overloaded", 100)), entry({ role: "user", content: "[wake] your model answers again", timestamp: 150 }, MODEL_BACK_ENTRY), entry(failed("503 overloaded", 400))]));
    expect(failing).toMatchObject({ since: 400, failures: 1 });
  });

  it("count the runs that ended, the requests that may have cost money, and the wait time a provider named", async () => {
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
    expect(failing.costly).toBe(2);
    expect(failing.ended).toEqual([
      { at: 1_100, error: "401 the login expired" },
      { at: named + 3_000, error: GAVE_UP },
    ]);
    // The 24 hours count from the first failure after the newest one that named a wait time.
    expect(failing.unknownSince).toBe(named + 2_000);
    // The newest failure named no time; the cause is the provider's, not Pots' stop.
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
    // As pi's model data gives the price: models.json gives a model without a cost 0; a model pi does not know may cost.
    const cost = (input: number, output: number) => ({ cost: { input, output, cacheRead: 0, cacheWrite: 0 } });
    expect(priced(cost(0, 0))).toBe(false);
    expect(priced(cost(0, 0.5))).toBe(true);
    expect(priced(cost(3, 15))).toBe(true);
    expect(priced(undefined)).toBe(true);
    expect(priced({})).toBe(true);
  });

  it("count an answer a restart cut off after it had begun as a request that may have cost money, and start the 24 hours where the named waits end", async () => {
    const named = Date.parse("2026-12-02T04:00:00.000Z");
    const held = (at: number) => entry(failed(`Pots did not send this request: (HTTP 429). (Pots: no request before ${new Date(named).toISOString()})`, at, 0));
    const waiting = (await readFailing(journal([entry(failed("Request timed out.", 100, COSTLY_MS)), entry(answer("aborted", { timestamp: 200, content: [{ type: "text", text: "Here" }] })), held(300)])))!;
    expect(waiting.costly).toBe(2);
    expect(waiting.failures).toBe(2);
    // While the wait holds, the 24 hours start at its end; once a request goes out and names none, as after a new login,
    // they start at that failure.
    expect(waiting.unknownSince).toBe(named);
    expect(waiting.until).toBe(named);
    const signedIn = (await readFailing(journal([held(300), entry(failed("503 overloaded", 400)), entry(failed("503 overloaded", 500))])))!;
    expect(signedIn.unknownSince).toBe(400);
    expect(signedIn.cause).toBe("overloaded");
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
    // A wait time an overloaded provider named is no usage limit.
    expect(causeOf(failed("503 overloaded (Pots: no request before 2026-12-02T04:00:00.000Z)", 0, 100))).toBe("overloaded");
  });

  it("may have cost money once it was out a minute or more, or its answer had begun", () => {
    expect(mayHaveCost(failed("Request timed out.", 0, COSTLY_MS))).toBe(true);
    expect(mayHaveCost(failed("Request timed out.", 0, COSTLY_MS - 1))).toBe(false);
    expect(mayHaveCost(failed("terminated", 0, 10, { content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] }))).toBe(true);
  });

  it("ends a run when Pots stops it: pi-ai does not count Pots' stops as passing", () => {
    expect(isRetryableAssistantError(failed(GAVE_UP, 0))).toBe(false);
    // Earlier versions' stop after requests that may have cost money.
    expect(isRetryableAssistantError(failed(TOO_SLOW, 0))).toBe(false);
  });
});

/** A provider whose next answers are these, in order, each with a status and headers; it counts its requests. */
function provider(...answers: { status: number; headers?: Record<string, string>; message: Partial<AssistantMessage> }[]) {
  const requests: string[] = [];
  const models = {
    streamSimple: (model: Model<Api>, _context: unknown, options?: { maxTokens?: number; onResponse?: (response: { status: number; headers: Record<string, string> }, model: Model<Api>) => Promise<void> }) => {
      // Pots' ping asks for an answer of a few tokens; the requests of a run do not here.
      requests.push(`${options?.maxTokens === undefined ? "" : "ping "}${model.provider}/${model.id}`);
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
  } as unknown as Models;
  return { models, requests };
}

const model = (id: string, providerId = "anthropic") => ({ id, provider: providerId, api: "anthropic-messages" }) as unknown as Model<Api>;
/** A model that pi's model data gives the price 0, as a local model's. */
const free = (id: string) => ({ ...model(id, "ollama"), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }) as unknown as Model<Api>;
const ask = async (models: Models, which: Model<Api>, signal?: AbortSignal) => models.streamSimple(which, { messages: [] }, signal ? { signal } : {}).result();
const RATE_LIMIT = "429 rate_limit_error";

describe("Pots' watch on model requests", () => {
  let now = Date.parse("2026-12-02T03:00:00.000Z");
  const clock = () => now;
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("sends nothing to a provider's models before the reset its 429 names for the account, and says until when", async () => {
    const reset = now / 1000 + 3_600;
    const { models, requests } = provider({
      status: 429,
      headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": "five_hour", "retry-after": "60" },
      message: { errorMessage: RATE_LIMIT },
    });
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const first = await ask(watched, model("opus"));
    // The later of Retry-After and the reset, kept in the error for the run's journal.
    expect(first.errorMessage).toBe(`${RATE_LIMIT} (Pots: no request before ${new Date(reset * 1000).toISOString()})`);
    expect(availability.waitFor("anthropic", "sonnet")).toBe(reset * 1000);
    expect(availability.nextEnd()).toBe(reset * 1000);
    const held = await ask(watched, model("sonnet"));
    expect(requests).toEqual(["anthropic/opus"]);
    expect(held.errorMessage).toMatch(/^Pots did not send this request: .*\(HTTP 429\); repeat the request later\. \(Pots: no request before /);
    expect(isRetryableAssistantError(held)).toBe(true);
    // Another provider is not held.
    await ask(watched, model("gpt", "openai"));
    expect(requests).toEqual(["anthropic/opus", "openai/gpt"]);
    // Once an hour one request goes out all the same, in case the time is wrong; its answer ends the wait.
    now += 60 * MINUTE;
    await ask(watched, model("sonnet"));
    expect(requests).toEqual(["anthropic/opus", "openai/gpt", "anthropic/sonnet"]);
    expect(availability.waitFor("anthropic", "opus")).toBeUndefined();
  });

  it("holds only the model a limit names when the limit is not the whole account's, and believes no time over 8 days away", async () => {
    const { models, requests } = provider(
      { status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } },
      { status: 429, headers: { "retry-after-ms": String(9 * 24 * 60 * MINUTE) }, message: { errorMessage: RATE_LIMIT } },
    );
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    await ask(watched, model("opus"));
    expect(availability.waitFor("anthropic", "opus")).toBe(now + 600_000);
    expect(availability.waitFor("anthropic", "sonnet")).toBeUndefined();
    const far = await ask(watched, model("sonnet"));
    expect(far.errorMessage).toBe(RATE_LIMIT);
    expect(requests).toEqual(["anthropic/opus", "anthropic/sonnet"]);
  });

  it("ends every wait at a new login, and tells who listens; an answer ends its provider's and tells who listens", async () => {
    dir = mkdtempSync(join(tmpdir(), "pots-availability-"));
    const auth = join(dir, "auth.json");
    const { models } = provider({ status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } }, { status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } });
    const availability = new Availability({ authFile: auth, now: clock });
    availability.start();
    const logins: number[] = [];
    const works: string[] = [];
    availability.onLoginsChanged(() => logins.push(1));
    availability.onWorks((providerId, id) => works.push(`${providerId}/${id}`));
    const watched = availability.wrap(models);
    await ask(watched, model("opus"));
    writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth", access: "new" } }));
    availability.checkLogins();
    availability.close();
    expect(logins).toHaveLength(1);
    expect(availability.waitFor("anthropic", "opus")).toBeUndefined();
    await ask(watched, model("opus"));
    expect(availability.waitFor("anthropic", "opus")).toBeDefined();
    // Past the hour, the request goes out, and its answer ends the wait.
    now += 60 * MINUTE;
    await ask(watched, model("opus"));
    expect(availability.waitFor("anthropic", "opus")).toBeUndefined();
    expect(works).toEqual(["anthropic/opus"]);
  });

  it("stops a run's waiting after 24 hours without an answer, unless a time is known; requests that may have cost money do not stop it", async () => {
    const run = async (failing: Failing | undefined, reply: Parameters<typeof provider>[0]) => {
      const { models } = provider(reply);
      const availability = new Availability({ now: clock });
      const signal = new AbortController().signal;
      availability.request(signal, failing);
      return (await ask(availability.wrap(models), model("opus"), signal)).errorMessage;
    };
    const since = (start: number, more: Partial<Failing> = {}): Failing => ({ since: start, last: now, failures: 10, costly: 0, unknownSince: start, cause: "overloaded", error: "", ended: [], stopped: false, ...more });
    const overloaded = { status: 503, message: { errorMessage: "503 overloaded" } };
    expect(await run(since(now - GIVE_UP_MS + 1), overloaded)).toBe("503 overloaded");
    expect(await run(since(now - GIVE_UP_MS), overloaded)).toBe(GAVE_UP);
    // A weekly limit's reset days away is waited for.
    expect(await run(since(now - 3 * GIVE_UP_MS), { status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } })).toMatch(/Pots: no request before/);
    const timedOut = { status: 504, message: { errorMessage: "504 gateway timeout", durationMs: COSTLY_MS } };
    expect(await run(since(now, { costly: 1 }), timedOut)).toBe("504 gateway timeout");
    // The third passes too: the run's next request waits for the model to answer again.
    expect(await run(since(now, { costly: 2 }), timedOut)).toBe("504 gateway timeout");
    expect(await run(since(now - GIVE_UP_MS, { costly: 2 }), timedOut)).toBe(GAVE_UP);
  });

  it("ends a run at once when a 429 says the account's usage limit is reached and names no time, and waits for one that names a time", async () => {
    // Ollama Cloud's 429, as pi-ai gives it with the status in front and no header.
    const ollama = `429: {"message":"you (alice) have reached your session usage limit, upgrade for higher limits","type":"invalid_request_error"}`;
    const run = async (reply: Parameters<typeof provider>[0]) => {
      const { models, requests } = provider(reply);
      const availability = new Availability({ now: clock });
      const signal = new AbortController().signal;
      availability.request(signal, undefined);
      return { result: await ask(availability.wrap(models), model("opus"), signal), requests };
    };
    // No time named: the run ends now, as it does for a 402, instead of asking again until the 24 hours.
    const spent = await run({ status: 429, message: { errorMessage: ollama } });
    expect(spent.requests).toEqual(["anthropic/opus"]);
    expect(spent.result.errorMessage).toBe(NO_USAGE);
    expect(isRetryableAssistantError(spent.result)).toBe(false);
    expect(endedBy(spent.result.errorMessage!)).toBe("noUsage");
    expect(carriesOn("noUsage")).toBe(true);
    // The provider named a time, as for a weekly limit: waited for as any 429's, and only that model is held.
    const weekly = await run({ status: 429, headers: { "retry-after": String(3 * 24 * 3_600) }, message: { errorMessage: ollama } });
    expect(weekly.result.errorMessage).toBe(`${ollama} (Pots: no request before ${new Date(now + 3 * 24 * 3_600_000).toISOString()})`);
    expect(isRetryableAssistantError(weekly.result)).toBe(true);
    // A compaction's summary has no conversation, and ends the same way: its next request is a new try.
    const source = provider({ status: 429, message: { errorMessage: ollama } }, { status: 200, message: { stopReason: "stop" } });
    const summaries = new Availability({ now: clock }).wrap(source.models);
    const summary = async () => (await summaries.completeSimple(model("haiku"), { messages: [] }, { cacheRetention: "none" })).errorMessage;
    expect(await summary()).toBe(NO_USAGE);
    expect(await summary()).toBeUndefined();
    expect(source.requests).toEqual(["anthropic/haiku", "anthropic/haiku"]);
  });

  it("sends a run's requests past 3 that may have cost money only once the model answers again, and pings it every 5 minutes meanwhile", async () => {
    const down = { status: 503, message: { errorMessage: "503 overloaded" } };
    const works = { status: 200, message: { stopReason: "stop" as const } };
    const { models, requests } = provider(down, works, works, works);
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const failing = (more: Partial<Failing> = {}): Failing => ({ since: now - 10 * MINUTE, last: now - 1_000, failures: 3, costly: 3, unknownSince: now - 10 * MINUTE, cause: "slow", error: "", ended: [], stopped: false, ...more });
    const run = async (which: Model<Api>, more: Partial<Failing> = {}) => {
      const signal = new AbortController().signal;
      availability.request(signal, failing(more));
      return ask(watched, which, signal);
    };
    // A ping instead of the run's request; it fails, and so does the run's request, with a failure that passes.
    const paused = await run(model("opus"));
    expect(requests).toEqual(["ping anthropic/opus"]);
    expect(paused.errorMessage).toMatch(/^Pots did not send this request: 3 requests since the model last answered went out and got no answer in time/);
    expect(isRetryableAssistantError(paused)).toBe(true);
    expect(causeOf(paused)).toBe("other");
    // Not sent: it took no time and cost nothing, however long the ping was out, and it is dated when the try began.
    expect(paused).toMatchObject({ durationMs: 0, timestamp: now });
    expect(mayHaveCost(paused)).toBe(false);
    // No second ping within the 5 minutes, also for another run of the same model.
    expect((await run(model("opus"))).errorMessage).toBe(paused.errorMessage);
    expect(requests).toEqual(["ping anthropic/opus"]);
    // 5 minutes later the next ping answers, and the run's own request goes out at once.
    now += PING_MS;
    expect((await run(model("opus"))).stopReason).toBe("stop");
    expect(requests).toEqual(["ping anthropic/opus", "ping anthropic/opus", "anthropic/opus"]);
    // An answer since the run's newest failure, here the ping's, lets the next request of a run go without a ping.
    expect((await run(model("opus"), { last: now - 1 })).stopReason).toBe("stop");
    expect(requests).toHaveLength(4);
    // An answer before the run's newest failure does not: a ping is not due yet.
    expect((await run(model("opus"), { last: now + 1 })).errorMessage).toBe(paused.errorMessage);
    expect(requests).toHaveLength(4);
  });

  it("goes on with a run past the cost limit once another request of its model answers, and stops it at the 24 hours", async () => {
    const works = { status: 200, message: { stopReason: "stop" as const } };
    const { models, requests } = provider(works, works, works, works);
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const failing = (more: Partial<Failing> = {}): Failing => ({ since: now - 10 * MINUTE, last: now - 1_000, failures: 3, costly: 3, unknownSince: now - 10 * MINUTE, cause: "slow", error: "", ended: [], stopped: false, ...more });
    const run = async (which: Model<Api>, more: Partial<Failing> = {}) => {
      const signal = new AbortController().signal;
      availability.request(signal, failing(more));
      return ask(watched, which, signal);
    };
    // Another bot's request of the model, which has no failures, answers.
    await ask(watched, model("opus"), new AbortController().signal);
    expect((await run(model("opus"))).stopReason).toBe("stop");
    expect(requests).toEqual(["anthropic/opus", "anthropic/opus"]);
    // A new run after a stop makes one try.
    expect((await run(model("sonnet"), { stopped: true })).stopReason).toBe("stop");
    expect(requests.at(-1)).toBe("anthropic/sonnet");
    // 24 hours without an answer stop the run, without a request.
    const stopped = await run(model("haiku"), { unknownSince: now - GIVE_UP_MS });
    expect(stopped.errorMessage).toBe(GAVE_UP);
    expect(isRetryableAssistantError(stopped)).toBe(false);
    expect(requests).toHaveLength(3);
  });

  it("holds a run past the cost limit until the time its ping's response names, and says so in the run's failure", async () => {
    const { models, requests } = provider({ status: 429, headers: { "retry-after": "600" }, message: { errorMessage: RATE_LIMIT } });
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const run = async () => {
      const signal = new AbortController().signal;
      availability.request(signal, { since: now, last: now - 1_000, failures: 3, costly: 3, unknownSince: now, cause: "slow", error: "", ended: [], stopped: false });
      return ask(watched, model("opus"), signal);
    };
    const first = await run();
    expect(requests).toEqual(["ping anthropic/opus"]);
    // The time goes into the run's journal, so the 24 hours count from it.
    expect(first.errorMessage).toMatch(/^Pots did not send this request: the model's provider asked to wait \(HTTP 429\).*\(Pots: no request before /);
    expect(isRetryableAssistantError(first)).toBe(true);
    expect((await run()).errorMessage).toMatch(/\(Pots: no request before /);
    expect(requests).toHaveLength(1);
  });

  it("does not stop a compaction's summary past the cost limit at the 24 hours while its provider's named time holds", async () => {
    const timedOut = () => ({ status: 504, message: { errorMessage: "504 gateway timeout", durationMs: COSTLY_MS, timestamp: now } });
    const weekly = { status: 429, headers: { "retry-after": String(3 * 24 * 3_600) }, message: { errorMessage: RATE_LIMIT } };
    const { models, requests } = provider(timedOut(), timedOut(), timedOut(), weekly, weekly);
    const watched = new Availability({ now: clock }).wrap(models);
    const summary = async () => (await watched.completeSimple(model("opus"), { messages: [] }, { cacheRetention: "none" })).errorMessage;
    for (let each = 0; each < 3; each++) expect(await summary()).toBe("504 gateway timeout");
    expect(await summary()).toMatch(/^Pots did not send this request: the model's provider asked to wait/);
    // A day later the hourly request goes out, as a ping; the time still holds.
    now += GIVE_UP_MS + 60 * MINUTE;
    expect(await summary()).toMatch(/^Pots did not send this request: the model's provider asked to wait/);
    expect(requests.filter((each) => each.startsWith("ping"))).toHaveLength(2);
  });

  it("lets a run's request go when its ping fails in a way that does not pass, so the run shows why", async () => {
    const { models, requests } = provider({ status: 401, message: { errorMessage: "401 authentication_error: invalid x-api-key" } }, { status: 401, message: { errorMessage: "401 authentication_error: invalid x-api-key" } });
    const availability = new Availability({ now: clock });
    const signal = new AbortController().signal;
    availability.request(signal, { since: now, last: now - 1_000, failures: 3, costly: 3, unknownSince: now, cause: "slow", error: "", ended: [], stopped: false });
    const result = await ask(availability.wrap(models), model("opus"), signal);
    expect(requests).toEqual(["ping anthropic/opus", "anthropic/opus"]);
    expect(endedBy(result.errorMessage!)).toBe("login");
  });

  it("counts the failures of requests of no conversation in memory, a compaction's summary apart from a judge's, until one works", async () => {
    const timedOut = () => ({ status: 504, message: { errorMessage: "504 gateway timeout", durationMs: COSTLY_MS, timestamp: now } });
    const works = { status: 200, message: { stopReason: "stop" as const } };
    const down = { status: 503, message: { errorMessage: "503 overloaded" } };
    const refused = { status: 401, message: { errorMessage: "401 authentication_error: invalid x-api-key" } };
    const { models, requests } = provider(timedOut(), timedOut(), works, timedOut(), down, works, works, ...[1, 2, 3, 4].map(timedOut), timedOut(), timedOut(), timedOut(), refused, timedOut());
    const watched = new Availability({ now: clock }).wrap(models);
    // pi-durable's compaction asks with no prompt cache; a judge's answer that works ends nothing of the summary's.
    const summary = async (which = model("opus")) => (await watched.completeSimple(which, { messages: [] }, { cacheRetention: "none" })).errorMessage;
    const judge = async () => (await watched.completeSimple(model("opus"), { messages: [] }, { cacheRetention: "short" })).errorMessage;
    expect(await summary()).toBe("504 gateway timeout");
    expect(await summary()).toBe("504 gateway timeout");
    expect(await judge()).toBeUndefined();
    expect(await summary()).toBe("504 gateway timeout");
    // Past the 3, a ping; it fails, and nothing more goes out until the model answers.
    expect(await summary()).toMatch(/^Pots did not send this request: 3 requests/);
    expect(await summary()).toMatch(/^Pots did not send this request: 3 requests/);
    expect(requests.filter((each) => each.startsWith("ping"))).toHaveLength(1);
    // The judge's answer is the model's, after the summary's newest failure ended: the summary goes again, and works.
    now += COSTLY_MS + 1;
    expect(await judge()).toBeUndefined();
    expect(await summary()).toBeUndefined();
    // A model whose price is 0 is never paused: its summaries go out until the 24 hours.
    const local = free("qwen3:8b");
    for (let each = 0; each < 4; each++) expect(await summary(local)).toBe("504 gateway timeout");
    expect(requests.filter((each) => each.startsWith("ollama/"))).toHaveLength(4);
    // After a failure that does not pass, such as a refused login, the next summary makes one try, also past the 24 hours.
    expect(await summary()).toBe("504 gateway timeout");
    expect(await summary()).toBe("504 gateway timeout");
    expect(await summary()).toBe("504 gateway timeout");
    expect(await summary()).toMatch(/^401/);
    now += GIVE_UP_MS;
    const before = requests.length;
    expect(await summary()).toBe(GAVE_UP);
    expect(requests.slice(before)).toEqual(["anthropic/opus"]);
  });

  it("holds a model whose overloaded provider named a time, with a failure that passes and says so", async () => {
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

  it("keeps a wait when a probe's response begins and its answer then fails, and ends it at once for a new login", async () => {
    dir = mkdtempSync(join(tmpdir(), "pots-availability-"));
    const auth = join(dir, "auth.json");
    const { models, requests } = provider(
      { status: 429, headers: { "retry-after": "86400" }, message: { errorMessage: RATE_LIMIT } },
      { status: 200, message: { errorMessage: "overloaded_error" } },
    );
    const availability = new Availability({ authFile: auth, now: clock });
    const watched = availability.wrap(models);
    expect(availability.wrap(watched)).toBe(watched);
    await ask(watched, model("opus"));
    now += 60 * MINUTE;
    await ask(watched, model("opus"));
    expect(requests).toHaveLength(2);
    expect(availability.waitFor("anthropic", "opus")).toBeDefined();
    await ask(watched, model("opus"));
    expect(requests).toHaveLength(2);
    // pi makes an empty auth.json when it first locks it: no login changed.
    writeFileSync(auth, "{}");
    await ask(watched, model("opus"));
    expect(requests).toHaveLength(2);
    // A person signs in: the next request goes out, without waiting for the next look at pi's logins.
    writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth", access: "new" } }));
    await ask(watched, model("opus"));
    expect(requests).toHaveLength(3);
  });
});

describe("the lines Pots posts while the model cannot answer", () => {
  it("say why and when the bot goes on, in English or in the bot's own texts", () => {
    const now = Date.parse("2026-12-02T03:00:00.000Z");
    const until = now + 30 * MINUTE;
    expect(waitingLine(OUTAGE_LINES, "limit", until, now)).toBe(`I am stuck: my model's usage limit is reached. I will carry on by myself at about ${formatClock(until, now)}.`);
    expect(waitingLine(OUTAGE_LINES, "network", undefined, now)).toBe("I am stuck: I cannot reach my model's provider over the network. I will carry on by myself when it answers again.");
    const chinese = outageLines({ waiting: "我卡住了：{cause}。我会{when}自己接着做。", limit: "模型用量到上限了", at: "在大约 {time}" });
    expect(waitingLine(chinese, "limit", until, now)).toBe(`我卡住了：模型用量到上限了。我会在大约 ${formatClock(until, now)}自己接着做。`);
    expect(chinese.login).toBe(OUTAGE_LINES.login);
    // A time on another day has its date.
    expect(formatClock(now + 3 * 24 * 60 * MINUTE, now)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d \(.+\)$/);
    expect(formatClock(now, now)).toMatch(/^\d\d:\d\d \(.+\)$/);
  });

  it("say how a run ended, from the error that ended it", () => {
    expect(endedBy(GAVE_UP)).toBe("gaveUp");
    // A 429 whose words say the account's usage limit is reached names no time to wait for: Pots ends the run, and the
    // line for no usage left says what a person can do.
    expect(endedBy(NO_USAGE)).toBe("noUsage");
    expect(noUsageLeft('429: {"message":"you (alice) have reached your session usage limit, upgrade for higher limits","type":"invalid_request_error"}')).toBe(true);
    expect(noUsageLeft("429: you have reached your weekly usage limit")).toBe(true);
    // A rate limit is no such thing: it passes, and the run tries again.
    expect(noUsageLeft("429 rate_limit_error")).toBe(false);
    expect(noUsageLeft("429 too many requests")).toBe(false);
    expect(noUsageLeft("429: Rate limit reached for the model, try again in 20ms")).toBe(false);
    expect(noUsageLeft(`Compaction failed: ${NO_USAGE}`)).toBe(true);
    // Earlier versions' stop after requests that may have cost money: such a run goes on by itself now.
    expect(endedBy(TOO_SLOW)).toBe("tooSlow");
    expect(carriesOn("tooSlow")).toBe(true);
    expect(carriesOn("refused")).toBe(false);
    expect(endedBy('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')).toBe("login");
    expect(endedBy("403 Forbidden")).toBe("login");
    expect(endedBy("You exceeded your current quota, please check your plan and billing details. insufficient_quota")).toBe("noUsage");
    expect(endedBy("402 Payment Required")).toBe("noUsage");
    expect(endedBy('400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}')).toBe("refused");
    expect(endedBy("400 invalid_request_error: max_tokens must be greater than zero")).toBe("refused");
    expect(endedBy("You have hit your ChatGPT usage limit (pro plan). Try again in ~40 min.")).toBe("noUsage");
    expect(endedBy(`Compaction failed: ${TOO_SLOW}`)).toBe("tooSlow");
    expect(endedBy("400 Invalid 'max_tokens': integer below minimum value.")).toBe("refused");
    expect(endedBy("Compaction failed: Summarization failed: 401: invalid_grant")).toBe("login");
  });

  it("come from bot.json's outage, which takes only the keys of the lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "pots-outage-"));
    try {
      const file = join(dir, "bot.json");
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], outage: { waiting: "我卡住了：{cause}。我会{when}自己接着做。" } }));
      expect(readDefinition(file).definition.outage).toEqual({ waiting: "我卡住了：{cause}。我会{when}自己接着做。" });
      writeFileSync(file, JSON.stringify({ name: "Kit", channels: [], outage: { stuck: "…" } }));
      expect(() => readDefinition(file)).toThrow(/"outage" must be an object of texts, each one a line Pots posts for you while your model cannot answer: waiting, limit, /);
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

  it("names several runs that ended", () => {
    const note = renderModelBack(failing([{ at: at - MINUTE, error: "401: the login expired" }, { at, error: TOO_SLOW }]), [], at + MINUTE, status);
    expect(note).toMatch(/\n2 runs ended without an answer: .+ \(401: the login expired\); .+ \(Pots stopped trying: 3 requests .+ may have cost money\)\. The wakes of those runs are earlier in this conversation, with no answer\.\n/);
    expect(note).not.toContain(".).");
  });
});
