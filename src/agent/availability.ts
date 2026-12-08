import { readFileSync } from "node:fs";
import { type Api, type AssistantMessage, isRetryableAssistantError, type Model, type ModelCost, type Models, type ProviderResponse } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { AssistantEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { type Cause, COSTLY_TRIES, GAVE_UP, NO_USAGE, noUsageLeft, TOO_SLOW } from "../core/outage.ts";
import { TIME_SCALE } from "../core/time.ts";

// When a model request fails, the run that made it waits and tries again, as pi-durable's retry does, instead of ending
// after a few tries: the wakes that come meanwhile queue behind it, and the run goes on where it stopped once the model
// answers. This layer, one per process, sees every request of every bot and gives that waiting its limits: no request
// to a model before the time its provider named, a stop at once when the provider's words say the account has no usage
// left, a stop after 24 hours without an answer when no time is known, and, after a few requests that may have cost
// money, none of the run's requests until the model answers again.

const MINUTE = 60_000 * TIME_SCALE;
/** The longest gap between two tries of a request that failed. */
export const MAX_GAP_MS = 5 * MINUTE;
/** The first gap; it doubles at each try up to MAX_GAP_MS: 2, 4, 8 … 256 seconds, then 5 minutes. */
export const FIRST_GAP_MS = Math.max(1, Math.round(2_000 * TIME_SCALE));
/** A failing this long, or a wait time this far, is told: a line where people wait, a note for the agent. */
export const NOTICE_MS = MINUTE;
/** With no wait time known, a run stops trying once its model has not answered for this long. */
export const GIVE_UP_MS = 24 * 60 * MINUTE;
/**
 * A failed request that was out at least this long, or whose answer had begun, may have cost money: the provider may
 * have worked on it. A refusal (429, 5xx), a connection that never opened and a connect timeout come within seconds.
 */
export const COSTLY_MS = Math.max(1_000, MINUTE);
/** A wait time further away than this is not believed: a weekly limit is the longest a provider names. */
const LONGEST_WAIT_MS = 8 * 24 * 60 * 60_000;
/** While a wait time holds, one request to its model goes out this often all the same, in case the time is wrong. */
const PROBE_MS = 60 * MINUTE;
/**
 * While runs wait past the cost limit for their model to answer again, a tiny request asks it this often: a ping, with
 * no conversation and an answer of a few tokens.
 */
export const PING_MS = 5 * MINUTE;
/** How often pi's logins are looked at for a change. */
const LOGINS_MS = 30_000 * TIME_SCALE;

/** The kind of the entry that holds the note the main agent read when its model answered again. */
export const MODEL_BACK_ENTRY = "bot.model-back";

/** A conversation's failed model requests since its model last answered, read from its journal. */
export interface Failing {
  /** When the first of them started. */
  since: number;
  /** When the newest one ended. */
  last: number;
  failures: number;
  /**
   * Of them, those that may have cost money, and the answers a restart cut off after they had begun; never those of a
   * model that pi's model data gives no price.
   */
  costly: number;
  /**
   * Since when no wait time is known: the first of the failures after the newest one that named a wait time; when the
   * newest one named one, its time; with none named, since.
   */
  unknownSince: number;
  /** The wait time the newest one named, which may have passed. */
  until?: number;
  /** The cause of the newest one that the provider gave, not Pots, and its error. */
  cause: Cause;
  error: string;
  /** The runs that ended without an answer in this time, oldest first: when, and the error that ended each. */
  ended: { at: number; error: string }[];
  /** The newest one ended a run: a request now is a new run's. */
  stopped: boolean;
}

/** "(Pots: no request before 2026-12-02T04:00:00.000Z)": in an error, the wait time its response named. */
const WAIT = /\(Pots: no request before (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\)/;
const waitMark = (until: number) => `(Pots: no request before ${new Date(until).toISOString()})`;

const LIMIT = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|usage limit|quota|resource.?exhausted/i;
const OVERLOADED = /overloaded|(?<![a-z0-9])5\d\d(?![a-z0-9])|server.?error|internal.?error|unavailable|api_error|capacity|busy|high demand/i;
const NETWORK = /connect|network|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|socket|other side closed|timed? ?out|timeout|terminated/i;

/** The start of the failure Pots gives a request it does not send, while a wait time holds. */
const NOT_SENT = "Pots did not send this request";
/**
 * The failure Pots gives a request it does not send because the requests before it may have cost money and the model
 * has not answered since. pi-ai counts it as passing, by its words.
 */
const PAUSED = `${NOT_SENT}: ${COSTLY_TRIES} requests since the model last answered went out and got no answer in time, and each may have cost money; repeat the request later, once the model answers again.`;
/** A failure Pots made, not the provider: a request it did not send, or a run's stop. */
const potsMade = (error: string | undefined) => error === GAVE_UP || error === TOO_SLOW || error?.startsWith(NOT_SENT) === true;

/**
 * The failure Pots gives a request it does not send while a wait time holds. pi-ai counts it as passing whatever the
 * status was, such as Anthropic's 529, by its words.
 */
const held = (wait: Wait) => `${NOT_SENT}: the model's provider asked to wait (HTTP ${wait.status}); repeat the request later. ${waitMark(wait.until)}`;

/** When a failed request ended. */
const endOf = (message: AssistantMessage) => message.timestamp + (message.durationMs ?? 0);

/**
 * Whether pi's model data gives the model a price. A model at 0 for input and output, such as a local one, costs
 * nothing, so its failures never may have cost money. pi gives a model of models.json without a cost 0; a model pi does
 * not know may cost.
 */
export function priced(model: { cost?: ModelCost } | undefined): boolean {
  return model?.cost === undefined || model.cost.input > 0 || model.cost.output > 0;
}

/** Whether a failed request may have cost money: it was out a minute or more, or its answer had begun. */
export function mayHaveCost(message: AssistantMessage): boolean {
  if ((message.durationMs ?? 0) >= COSTLY_MS) return true;
  return message.content.some((part) => part.type === "toolCall" || (part.type === "text" && part.text.trim() !== "") || (part.type === "thinking" && part.thinking.trim() !== ""));
}

/** Why a request failed, from its error and how long it was out. */
export function causeOf(message: AssistantMessage): Cause {
  const text = message.errorMessage ?? "";
  // Pots' own stop for a limit no wait lifts: the provider's words are gone with it, but the cause is the limit's.
  if (text === NO_USAGE) return "limit";
  if (LIMIT.test(text)) return "limit";
  if (mayHaveCost(message)) return "slow";
  if (OVERLOADED.test(text)) return "overloaded";
  if (NETWORK.test(text)) return "network";
  return "other";
}

/** The wait time an error names (Pots' mark), in ms. */
function namedWait(error: string | undefined): number | undefined {
  const found = error === undefined ? null : WAIT.exec(error);
  return found ? Date.parse(found[1]!) : undefined;
}

/** A page of a conversation's entries, newest first, as pi-durable's HookApi.entries and Conversation.entries give it. */
export type EntryPages = (cursor: unknown) => Promise<{ items: readonly EntryRecord[]; next?: unknown }>;

/**
 * The conversation's failed requests since its model last answered, from its journal, newest first; undefined when the
 * last request worked. The note the main agent read when its model answered again, and the start of a new page, end
 * the search too. Each failure is an entry, so the search reads at most this many entries. pricedBy: whether the model
 * of a request has a price, for the requests that may have cost money.
 */
export async function readFailing(pages: EntryPages, pricedBy: (message: AssistantMessage) => boolean = () => true, limit = 5_000): Promise<Failing | undefined> {
  let newest: AssistantMessage | undefined;
  let oldest: AssistantMessage | undefined;
  let failures = 0;
  let costly = 0;
  // The failures newer than the newest one that named a wait time: the oldest of them, and whether one was named.
  let unknownFrom: number | undefined;
  let named = false;
  let given: AssistantMessage | undefined;
  const ended: Failing["ended"] = [];
  let cursor: unknown;
  let read = 0;
  search: do {
    const page = await pages(cursor);
    for (const entry of page.items) {
      if (++read > limit || entry.kind === MODEL_BACK_ENTRY || entry.head !== undefined) break search;
      if (!AssistantEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (message?.role !== "assistant" || message.stopReason === "deferred") continue;
      // An answer a restart cut off: the request may have cost money, though the model did not fail.
      if (message.stopReason === "aborted") {
        if (mayHaveCost(message) && pricedBy(message)) costly++;
        continue;
      }
      if (message.stopReason !== "error") break search;
      failures++;
      newest ??= message;
      oldest = message;
      if (mayHaveCost(message) && pricedBy(message)) costly++;
      if (!isRetryableAssistantError(message)) ended.push({ at: endOf(message), error: message.errorMessage ?? "" });
      if (!named) {
        if (namedWait(message.errorMessage) === undefined) unknownFrom = message.timestamp;
        else named = true;
      }
      if (!given && !potsMade(message.errorMessage)) given = message;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (!newest || !oldest) return undefined;
  const until = namedWait(newest.errorMessage);
  return {
    since: oldest.timestamp,
    last: endOf(newest),
    failures,
    costly,
    unknownSince: unknownFrom ?? until ?? oldest.timestamp,
    ...(until === undefined ? {} : { until }),
    cause: given ? causeOf(given) : "other",
    error: (given ?? newest).errorMessage ?? "",
    ended: ended.reverse(),
    stopped: !isRetryableAssistantError(newest),
  };
}

/** A wait time a provider named for a model, or for all of its models. */
interface Wait {
  until: number;
  /** The HTTP status of the response that named it. */
  status: number;
  /** When one request may go out all the same. */
  probeAt: number;
}

/**
 * The wait time a failed response names: Retry-After (retry-after-ms, retry-after), and Anthropic's reset of the usage
 * window that refused it (anthropic-ratelimit-unified-status rejected, -reset), the later of them. all: the window is
 * the whole account's (Anthropic's five_hour and seven_day), not one model's. Undefined when none is named, or one too
 * far away to believe.
 */
function waitOf(response: ProviderResponse, now: number): { until: number; all: boolean } | undefined {
  if (response.status !== 429 && response.status < 500) return undefined;
  const header = (name: string) => response.headers[name];
  const times: number[] = [];
  const ms = Number.parseFloat(header("retry-after-ms") ?? "");
  if (Number.isFinite(ms)) times.push(now + ms);
  const after = header("retry-after");
  if (after !== undefined) {
    const seconds = Number.parseFloat(after);
    const at = Number.isNaN(seconds) ? Date.parse(after) : now + seconds * 1_000;
    if (Number.isFinite(at)) times.push(at);
  }
  const rejected = header("anthropic-ratelimit-unified-status") === "rejected";
  const reset = Number(header("anthropic-ratelimit-unified-reset"));
  if (rejected && Number.isFinite(reset) && reset > 0) times.push(reset * 1_000);
  const until = times.length > 0 ? Math.max(...times) : undefined;
  if (until === undefined || until <= now || until > now + LONGEST_WAIT_MS) return undefined;
  const claim = header("anthropic-ratelimit-unified-representative-claim");
  return { until, all: rejected && (claim === "five_hour" || claim === "seven_day") };
}

/**
 * A failed answer made here. local: for a request Pots did not send, which took no time and cost nothing, the time its
 * try began.
 */
function failure(model: Model<Api>, text: string, local?: { at: number }): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage: text,
    timestamp: local?.at ?? Date.now(),
    ...(local ? { durationMs: 0 } : {}),
  };
}

/** A stream that ends at once with a failed answer made here, without a request, whose try began at `at`. */
function failed(model: Model<Api>, text: string, at: number): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  const message = failure(model, text, { at });
  queueMicrotask(() => {
    stream.push({ type: "error", reason: "error", error: message });
    stream.end(message);
  });
  return stream;
}

/**
 * The inner stream's events as they come, and its final answer as `settle` gives it. The source may first give an
 * answer made here instead of a stream, which ends it as it is.
 */
function relay(model: Model<Api>, source: () => Promise<AssistantMessageEventStream | AssistantMessage>, settle: (message: AssistantMessage) => AssistantMessage): AssistantMessageEventStream {
  const outer = new AssistantMessageEventStream();
  void (async () => {
    let final: AssistantMessage;
    try {
      const inner = await source();
      if ("role" in inner) final = inner;
      else {
        for await (const event of inner) if (event.type !== "done" && event.type !== "error") outer.push(event);
        final = settle(await inner.result());
      }
    } catch (error) {
      final = failure(model, error instanceof Error ? error.message : String(error));
    }
    if (final.stopReason === "error" || final.stopReason === "aborted") outer.push({ type: "error", reason: final.stopReason, error: final });
    else outer.push({ type: "done", reason: final.stopReason as "stop" | "length" | "toolUse" | "deferred", message: final });
    outer.end(final);
  })();
  return outer;
}

/**
 * Pots' watch on the model requests of every bot in the process. It learns the wait time a failed response names, and
 * until then answers each request to that model at once, without sending it, with a failure pi-ai counts as passing:
 * one 429 is enough for every bot and child. A new login in pi's auth.json, a restart, or an answer of the model ends
 * the wait. It also ends a run's waiting after 24 hours without an answer, when no time is known: it turns the failure
 * into one that pi-ai does not count as passing. After a few requests that may have cost money, it answers the run's
 * requests the same way until the model answers again: a tiny request asks it every few minutes, and any answer of the
 * model in the process, such as another bot's, counts.
 */
export class Availability {
  readonly #waits = new Map<string, Wait>();
  /**
   * For requests of no conversation: by kind (a compaction's summary, or another, such as a judge's) and model, since
   * when they fail with no wait time known, when the newest one ended, how many may have cost money, and whether Pots
   * stopped the last one, in memory, until one of them works.
   */
  readonly #loose = new Map<string, { since: number; last: number; costly: number; named: boolean; stopped: boolean }>();
  /** When each model ("provider/model") last gave a whole answer in this process. */
  readonly #answered = new Map<string, number>();
  /** When each model was last pinged. */
  readonly #pinged = new Map<string, number>();
  /** The models this watch wraps, so that a second wrap gives them back as they are. */
  readonly #wrapped = new WeakSet<object>();
  /** What each conversation's request that goes out next knows of its earlier failures, by its task's abort signal. */
  readonly #requests = new WeakMap<AbortSignal, Failing | null>();
  readonly #works = new Set<(provider: string, model: string) => void>();
  readonly #logins = new Set<() => void>();
  readonly #authFile: string | undefined;
  readonly #now: () => number;
  #authStamp: string | undefined;
  #timer: NodeJS.Timeout | undefined;

  /** authFile: pi's auth.json, whose change is a new login. now: the clock, for tests. */
  constructor(options: { authFile?: string; now?: () => number } = {}) {
    this.#authFile = options.authFile;
    this.#now = options.now ?? Date.now;
    if (this.#authFile !== undefined) this.#authStamp = this.#stamp();
  }

  /** Look at pi's logins now and then. */
  start(): void {
    if (this.#authFile === undefined || this.#timer) return;
    this.#timer = setInterval(() => this.checkLogins(), LOGINS_MS);
    this.#timer.unref();
  }

  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** A changed auth.json is a new login, or a login pi refreshed: every wait time ends, and the listeners hear of it. */
  checkLogins(): void {
    if (this.#authFile === undefined) return;
    const stamp = this.#stamp();
    if (stamp === this.#authStamp) return;
    this.#authStamp = stamp;
    this.#waits.clear();
    for (const listener of this.#logins) {
      try {
        listener();
      } catch {
        // a listener's own failure
      }
    }
  }

  /** What pi's logins are now: the file's text, as pi creates it empty ("{}") when there is none. */
  #stamp(): string {
    try {
      return readFileSync(this.#authFile!, "utf8").trim() || "{}";
    } catch {
      return "{}";
    }
  }

  /** A model of the provider answered. Returns how to stop listening. */
  onWorks(listener: (provider: string, model: string) => void): () => void {
    this.#works.add(listener);
    return () => this.#works.delete(listener);
  }

  /** pi's logins changed. Returns how to stop listening. */
  onLoginsChanged(listener: () => void): () => void {
    this.#logins.add(listener);
    return () => this.#logins.delete(listener);
  }

  /** A conversation's request goes out next, with its task's abort signal, and what it knows of its earlier failures. */
  request(signal: AbortSignal | undefined, failing: Failing | undefined): void {
    if (signal) this.#requests.set(signal, failing ?? null);
  }

  /** Until when no request goes to this model: the wait time its provider named, when it is still ahead. */
  waitFor(provider: string, model: string, now = this.#now()): number | undefined {
    const ends = [this.#waits.get(provider), this.#waits.get(`${provider}/${model}`)].flatMap((wait) => (wait && wait.until > now ? [wait.until] : []));
    return ends.length > 0 ? Math.max(...ends) : undefined;
  }

  /** The earliest end of a wait time still ahead, of any model. */
  nextEnd(now = this.#now()): number | undefined {
    let next: number | undefined;
    for (const wait of this.#waits.values()) if (wait.until > now && (next === undefined || wait.until < next)) next = wait.until;
    return next;
  }

  /** The models with this watch on their requests: pi-durable's, the judge's and every other model request of the process. */
  wrap(models: Models): Models {
    if (this.#wrapped.has(models)) return models;
    const streamSimple: Models["streamSimple"] = (model, context, options) => this.#stream(models, model as Model<Api>, context, options);
    const completeSimple: Models["completeSimple"] = (model, context, options) => this.#stream(models, model as Model<Api>, context, options, true).result();
    const classify: Models["classify"] = (model, context, options) => this.#classify(models, model, context, options);
    const wrapped = new Proxy(models, {
      get(target, property) {
        if (property === "streamSimple") return streamSimple;
        if (property === "completeSimple") return completeSimple;
        if (property === "classify") return classify;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    this.#wrapped.add(wrapped);
    return wrapped;
  }

  /** complete: a whole answer is asked for, as a compaction's summary and a judge's are. */
  #stream(models: Models, model: Model<Api>, context: Parameters<Models["streamSimple"]>[1], options: Parameters<Models["streamSimple"]>[2], complete = false): AssistantMessageEventStream {
    const now = this.#now();
    const announced = options?.signal ? this.#requests.get(options.signal) : undefined;
    // pi-durable's compaction asks for its summary with no prompt cache: its failures are counted apart from the judge's.
    const loose = `${complete && options?.cacheRetention === "none" ? "summary" : "other"}:${model.provider}/${model.id}`;
    const kept = announced === undefined ? this.#loose.get(loose) : undefined;
    // A new login ends a wait at once, also before the next look at pi's logins: a person who just signed in tries it.
    if (this.#holding(model, now)) this.checkLogins();
    const wait = this.#holding(model, now);
    if (wait && wait.probeAt > now) return failed(model, this.#held(wait, kept), now);
    // The run, or the requests of this kind, had requests that may have cost money (counted by the price of the model
    // that took each): past the limit, nothing more goes out until the model answers again, and a ping asks it every
    // few minutes. A new run after a stop makes one try.
    const key = `${model.provider}/${model.id}`;
    const earlier = kept ?? (announced ? { since: announced.unknownSince, last: announced.last, costly: announced.costly, stopped: announced.stopped } : undefined);
    let ping = false;
    if (earlier && earlier.costly >= COSTLY_TRIES && !earlier.stopped) {
      // The 24 hours, unless the provider named a time, whose wait this is.
      if (!wait && now - earlier.since >= GIVE_UP_MS) {
        if (kept) kept.stopped = true;
        return failed(model, GAVE_UP, now);
      }
      if ((this.#answered.get(key) ?? -Infinity) <= earlier.last) {
        const pinged = this.#pinged.get(key);
        if (pinged !== undefined && now - pinged < PING_MS) return failed(model, PAUSED, now);
        this.#pinged.set(key, now);
        ping = true;
      }
    }
    if (wait) wait.probeAt = now + PROBE_MS;
    // The wait time the response named, if it named one.
    let named: number | undefined;
    const send = () =>
      models.streamSimple(model, context, {
        ...options,
        onResponse: async (response, responder) => {
          named = this.#learn(model, response);
          await options?.onResponse?.(response, responder);
        },
      }) as AssistantMessageEventStream;
    const settle = (message: AssistantMessage) => this.#settle(model, message, named, announced, loose);
    if (!ping) return relay(model, async () => send(), settle);
    return relay(
      model,
      async () => {
        const pinged = await this.#ping(models, model, options?.signal);
        if (pinged === "aborted") return { ...failure(model, "Request was aborted", { at: now }), stopReason: "aborted" };
        // The ping's response named a time: the run waits for it, as for a 429 of its own.
        const hold = this.#holding(model, this.#now());
        if (hold) return failure(model, this.#held(hold, kept), { at: now });
        // A ping refused for good, such as for a login, costs nothing: the run's request goes, and shows why.
        return pinged === "failed" ? failure(model, PAUSED, { at: now }) : send();
      },
      settle,
    );
  }

  /**
   * The failure of a request held until a wait time. A request of no conversation keeps that its newest failure named
   * one, as a run's journal does: the 24 hours count from the wait's end.
   */
  #held(wait: Wait, kept: { since: number; named: boolean } | undefined): string {
    if (kept) {
      kept.named = true;
      kept.since = wait.until;
    }
    return held(wait);
  }

  /**
   * A tiny request to a model that runs wait for: no conversation, an answer of a few tokens. "answered": the model
   * answers again, as every answer tells. "refused": a failure that does not pass, such as a login the provider refuses:
   * the request it was for goes, and shows it. "failed": one that may pass.
   */
  async #ping(models: Models, model: Model<Api>, signal: AbortSignal | undefined): Promise<"answered" | "refused" | "failed" | "aborted"> {
    let message: AssistantMessage;
    try {
      message = await models
        .streamSimple(
          model,
          { messages: [{ role: "user", content: "Reply with OK.", timestamp: this.#now() }] },
          {
            maxTokens: 16,
            maxRetries: 0,
            disableContinuation: true,
            ...(signal ? { signal } : {}),
            onResponse: (response) => {
              this.#learn(model, response);
            },
          },
        )
        .result();
    } catch {
      return "failed";
    }
    if (message.stopReason === "aborted") return "aborted";
    if (message.stopReason !== "error") {
      this.#worked(model);
      return "answered";
    }
    return isRetryableAssistantError(message) ? "failed" : "refused";
  }

  /** A classifier's judgment, such as Jev's: held as a chat model's request is, and its wait times learned. */
  async #classify(models: Models, model: Parameters<Models["classify"]>[0], context: Parameters<Models["classify"]>[1], options: Parameters<Models["classify"]>[2]) {
    const now = this.#now();
    const which = model as unknown as Model<Api>;
    if (this.#holding(which, now)) this.checkLogins();
    const wait = this.#holding(which, now);
    if (wait && wait.probeAt > now) {
      const answer: Awaited<ReturnType<Models["classify"]>> = { api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "error", errorMessage: held(wait), timestamp: now };
      return answer;
    }
    if (wait) wait.probeAt = now + PROBE_MS;
    const result = await models.classify(model, context, {
      ...options,
      onResponse: async (response, responder) => {
        this.#learn(which, response);
        await options?.onResponse?.(response, responder);
      },
    });
    if (result.stopReason === "stop") this.#worked(which);
    return result;
  }

  /** The wait time that holds requests to this model now, the later of the provider's and the model's. */
  #holding(model: Model<Api>, now: number): Wait | undefined {
    const waits = [this.#waits.get(model.provider), this.#waits.get(`${model.provider}/${model.id}`)].filter((wait): wait is Wait => wait !== undefined && wait.until > now);
    return waits.sort((a, b) => b.until - a.until)[0];
  }

  /**
   * A response came: a failed one may name a wait time, which it returns. One that is not an error ends nothing yet: its
   * answer can still fail on the way; a whole answer ends the waits.
   */
  #learn(model: Model<Api>, response: ProviderResponse): number | undefined {
    if (response.status < 400) return undefined;
    const now = this.#now();
    const wait = waitOf(response, now);
    if (wait) this.#waits.set(wait.all ? model.provider : `${model.provider}/${model.id}`, { until: wait.until, status: response.status, probeAt: now + PROBE_MS });
    return wait?.until;
  }

  /**
   * The final answer of a request: told when it worked; for a failure that passes, the wait time its response named
   * (named), or the run's stop. failing: what the conversation knew of its earlier failures, null for none; undefined
   * for a request of no conversation, whose earlier failures are counted here.
   */
  #settle(model: Model<Api>, message: AssistantMessage, named: number | undefined, failing: Failing | null | undefined, loose: string): AssistantMessage {
    if (message.stopReason !== "error") {
      if (message.stopReason !== "aborted") {
        this.#loose.delete(loose);
        this.#worked(model);
      }
      return message;
    }
    if (!isRetryableAssistantError(message)) {
      // A new request of this kind after it is a new try, as a new run after a stop is.
      const kept = failing === undefined ? this.#loose.get(loose) : undefined;
      if (kept) kept.stopped = true;
      return message;
    }
    // A limit that only a person or its reset lifts: pi-ai counts some of those words as not passing (a quota, a
    // monthly limit) but not all of them (a 429 that says the account's usage limit is reached names no time), and the
    // run would wait for it until the 24 hours, hundreds of requests into a limit that no wait can lift. Pots stops it
    // now, as it does for a 402, and the line for it says what a person can do.
    if (named === undefined && noUsageLeft(message.errorMessage)) {
      const kept = failing === undefined ? this.#loose.get(loose) : undefined;
      if (kept) kept.stopped = true;
      return { ...message, errorMessage: NO_USAGE };
    }
    const now = this.#now();
    const marked: AssistantMessage = named === undefined ? message : { ...message, errorMessage: `${message.errorMessage ?? ""} ${waitMark(named)}` };
    const since = failing === undefined ? this.#countLoose(loose, model, message, named) : (failing?.unknownSince ?? now);
    if (named !== undefined || now - since < GIVE_UP_MS) return marked;
    const kept = failing === undefined ? this.#loose.get(loose) : undefined;
    if (kept) kept.stopped = true;
    return { ...message, errorMessage: GAVE_UP };
  }

  /**
   * A request of no conversation counts its model's failures in memory, as a run's journal does: a compaction's summary
   * is retried as a run is. Returns since when no wait time is known: from the first failure after the newest one that
   * named one.
   */
  #countLoose(loose: string, model: Model<Api>, message: AssistantMessage, named: number | undefined): number {
    const kept = this.#loose.get(loose);
    const since = !kept || kept.named ? message.timestamp : kept.since;
    const costly = (kept?.costly ?? 0) + (mayHaveCost(message) && priced(model) ? 1 : 0);
    this.#loose.set(loose, { since, last: endOf(message), costly, named: named !== undefined, stopped: false });
    return since;
  }

  #worked(model: Model<Api>): void {
    this.#answered.set(`${model.provider}/${model.id}`, this.#now());
    this.#waits.delete(model.provider);
    this.#waits.delete(`${model.provider}/${model.id}`);
    for (const listener of this.#works) {
      try {
        listener(model.provider, model.id);
      } catch {
        // a listener's own failure
      }
    }
  }
}
