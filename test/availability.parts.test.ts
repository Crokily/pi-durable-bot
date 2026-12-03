import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type AssistantMessage, isRetryableAssistantError, type Model, type Models } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { Availability, causeOf, COSTLY_MS, type Failing, GIVE_UP_MS, MODEL_BACK_ENTRY, mayHaveCost, readFailing } from "../src/agent/availability.ts";
import { readDefinition } from "../src/bot/definition.ts";
import { renderModelBack } from "../src/bot/prompt.ts";
import { endedBy, GAVE_UP, OUTAGE_LINES, outageLines, TOO_SLOW, waitingLine } from "../src/core/outage.ts";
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
    expect(isRetryableAssistantError(failed(TOO_SLOW, 0))).toBe(false);
  });
});

/** A provider whose next answers are these, in order, each with a status and headers; it counts its requests. */
function provider(...answers: { status: number; headers?: Record<string, string>; message: Partial<AssistantMessage> }[]) {
  const requests: string[] = [];
  const models = {
    streamSimple: (model: Model<Api>, _context: unknown, options?: { onResponse?: (response: { status: number; headers: Record<string, string> }, model: Model<Api>) => Promise<void> }) => {
      requests.push(`${model.provider}/${model.id}`);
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

  it("stops a run's waiting after 24 hours without an answer, unless a time is known, and after 3 requests that may have cost money", async () => {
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
    expect(await run(since(now, { costly: 2 }), timedOut)).toBe(TOO_SLOW);
    // Both limits at once: the cost's stop, after which the run does not go on by itself.
    expect(await run(since(now - GIVE_UP_MS, { costly: 2 }), timedOut)).toBe(TOO_SLOW);
  });

  it("counts the failures of requests of no conversation in memory, a compaction's summary apart from a judge's, until one works", async () => {
    const timedOut = { status: 504, message: { errorMessage: "504 gateway timeout", durationMs: COSTLY_MS } };
    const works = { status: 200, message: { stopReason: "stop" as const } };
    const { models } = provider(timedOut, timedOut, works, timedOut, works, timedOut);
    const watched = new Availability({ now: clock }).wrap(models);
    // pi-durable's compaction asks with no prompt cache; a judge's answer that works ends nothing of the summary's.
    const summary = async () => (await watched.completeSimple(model("opus"), { messages: [] }, { cacheRetention: "none" })).errorMessage;
    const judge = async () => (await watched.completeSimple(model("opus"), { messages: [] }, { cacheRetention: "short" })).errorMessage;
    expect(await summary()).toBe("504 gateway timeout");
    expect(await summary()).toBe("504 gateway timeout");
    expect(await judge()).toBeUndefined();
    expect(await summary()).toBe(TOO_SLOW);
    expect(await summary()).toBeUndefined();
    expect(await summary()).toBe("504 gateway timeout");
  });

  it("sends nothing more for a run that reached the cost limit within itself, and lets a new run after its stop make one try", async () => {
    const { models, requests } = provider({ status: 200, message: { stopReason: "stop" } });
    const availability = new Availability({ now: clock });
    const watched = availability.wrap(models);
    const failing = (stopped: boolean): Failing => ({ since: now, last: now, failures: 2, costly: 3, unknownSince: now, cause: "slow", error: "", ended: [], stopped });
    const within = new AbortController().signal;
    availability.request(within, failing(false));
    expect((await ask(watched, model("opus"), within)).errorMessage).toBe(TOO_SLOW);
    expect(requests).toEqual([]);
    const after = new AbortController().signal;
    availability.request(after, failing(true));
    expect((await ask(watched, model("opus"), after)).stopReason).toBe("stop");
    expect(requests).toEqual(["anthropic/opus"]);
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
    expect(endedBy(TOO_SLOW)).toBe("tooSlow");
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
