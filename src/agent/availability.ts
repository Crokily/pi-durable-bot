import { readFileSync } from "node:fs";
import { type Api, type AssistantMessage, isRetryableAssistantError, type Model, type ModelCost, type Models, type ProviderResponse } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { AssistantEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { type Cause, COSTLY_TRIES, GAVE_UP, httpStatus, MAX_TRIES, noUsageLeft, STOPPED, stopError, stopOf, TOO_SLOW } from "../core/outage.ts";
import { TIME_SCALE } from "../core/time.ts";

// When a model request fails, the run that made it asks again for a short while, as pi-durable's retry does, and
// goes on where it stopped once the model answers: the wakes that come meanwhile queue behind it. Nowhere does it ask
// without end. This layer, one per process, sees every request of every bot and gives that asking its limits: no
// request to a model before a near time its provider named; a stop at once for a usage limit or a time further away;
// a stop at the 9th failed try in a row, or the 3rd that may have cost money. A stop holds the model for the whole
// computer: its requests get a stop at once, and only a tiny request (a ping) asks it, at the time its provider named
// or every 5 minutes for up to 6 hours, until it answers. Then the bots that stopped go on by themselves.

const SECOND = 1_000 * TIME_SCALE;
const MINUTE = 60_000 * TIME_SCALE;
/** The longest gap between two tries of a request that failed. */
export const MAX_GAP_MS = 5 * MINUTE;
/** The first gap; it doubles at each try up to MAX_GAP_MS: 2, 4, 8 … 256 seconds, then 5 minutes. */
export const FIRST_GAP_MS = Math.max(1, Math.round(2_000 * TIME_SCALE));
/** A failing this long, or a wait time this far, is told: a line where people wait, a note for the agent. */
export const NOTICE_MS = MINUTE;
/** A wait time its provider names at most this far away is waited for in place; one further away stops the run. */
const SHORT_WAIT_MS = 5 * MINUTE;
/**
 * A failed request that was out at least this long, or whose answer had begun, may have cost money: the provider may
 * have worked on it. A refusal (429, 5xx), a connection that never opened and a connect timeout come within seconds.
 */
export const COSTLY_MS = Math.max(1_000, MINUTE);
/** A wait time further away than this is not believed: a weekly limit is the longest a provider names. */
const LONGEST_WAIT_MS = 8 * 24 * 60 * 60_000;
/** While a model is held and its provider named no time, a ping asks it this often. */
export const PING_MS = 5 * MINUTE;
/** With no time named, pings ask a held model for this long since it last answered; then a new run's request only. */
export const CHECKS_MS = 6 * 60 * MINUTE;
/** While a model is held with no time named, one request goes out at most this often: a new message makes a try, and once Pots no longer checks the model, a new child. */
const CHECK_GAP_MS = MINUTE;
/** A ping that gets no answer in this time failed. */
const PING_TIMEOUT_MS = Math.max(10_000, 2 * MINUTE);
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
  /** Of them, those that went out to the provider: not the stops and holds Pots gave without a request. */
  sent: number;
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
  /** Why: the cause of the newest one that the provider gave, or of Pots' stop when there is none; and its error. */
  cause: Cause;
  error: string;
  /** The runs that ended without an answer in this time, oldest first: when, and the error that ended each. */
  ended: { at: number; error: string }[];
  /** The newest one ended a run: a request now is a new run's. */
  stopped: boolean;
  /** Then, its error. */
  stopError?: string;
  /** An answer a restart cut off after it began came after the newest of them: a new run's one try after a stop is used. */
  cutSince?: true;
}

/** "(Pots: no request before 2026-12-02T04:00:00.000Z)": in an error, the wait time its response named. */
const WAIT = /\(Pots: no request before (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\)/;
const waitMark = (until: number) => `(Pots: no request before ${new Date(until).toISOString()})`;

const LIMIT = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|usage limit|quota|resource.?exhausted/i;
const OVERLOADED = /overloaded|(?<![a-z0-9])5\d\d(?![a-z0-9])|server.?error|internal.?error|unavailable|api_error|capacity|busy|high demand/i;
const NETWORK = /connect|network|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|socket|other side closed|timed? ?out|timeout|terminated/i;

/** The start of the failure Pots gives a request it does not send while a near wait time holds. */
const NOT_SENT = "Pots did not send this request";
/** A failure Pots made, not the provider: a request it did not send, or a run's stop. */
const potsMade = (error: string | undefined) => error === GAVE_UP || error === TOO_SLOW || error?.startsWith(NOT_SENT) === true || error?.startsWith(STOPPED) === true;

/**
 * The failure Pots gives a request it does not send while a near wait time holds. pi-ai counts it as passing whatever
 * the status was, such as Anthropic's 529, by its words.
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

/** Why a request failed, from its error and how long it was out; for Pots' stop, the cause it names. */
export function causeOf(message: AssistantMessage): Cause {
  const text = message.errorMessage ?? "";
  const stop = stopOf(text);
  if (stop) return stop.cause;
  if (LIMIT.test(text)) return "limit";
  if (mayHaveCost(message)) return "slow";
  if (OVERLOADED.test(text)) return "overloaded";
  if (NETWORK.test(text)) return "network";
  return "other";
}

/** The wait time an error names (Pots' mark), in ms. */
export function namedWait(error: string | undefined): number | undefined {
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
  return (await readTries(pages, pricedBy, limit)).failing;
}

/**
 * What a conversation's next request knows of the requests since its model last answered: their failures, as
 * readFailing reads them, and when there are none, the answers a restart cut off after they had begun, which may have
 * cost money though no request failed (cut: when the first began, and how many).
 */
export async function readTries(
  pages: EntryPages,
  pricedBy: (message: AssistantMessage) => boolean = () => true,
  limit = 5_000,
): Promise<{ failing?: Failing; cut?: { since: number; costly: number } }> {
  let newest: AssistantMessage | undefined;
  let oldest: AssistantMessage | undefined;
  let failures = 0;
  let sent = 0;
  let costly = 0;
  // The failures newer than the newest one that named a wait time: the oldest of them, and whether one was named.
  let unknownFrom: number | undefined;
  let named = false;
  let given: AssistantMessage | undefined;
  const ended: Failing["ended"] = [];
  let cursor: unknown;
  let read = 0;
  let cutSince: number | undefined;
  // A cut-off answer that may have cost money is newer than every failure.
  let cutFirst = false;
  search: do {
    const page = await pages(cursor);
    for (const entry of page.items) {
      if (++read > limit || entry.kind === MODEL_BACK_ENTRY || entry.head !== undefined) break search;
      if (!AssistantEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (message?.role !== "assistant" || message.stopReason === "deferred") continue;
      // An answer a restart cut off: the request may have cost money, though the model did not fail.
      if (message.stopReason === "aborted") {
        if (mayHaveCost(message) && pricedBy(message)) {
          costly++;
          cutSince = message.timestamp;
          if (!newest) cutFirst = true;
        }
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
      if (!potsMade(message.errorMessage)) {
        sent++;
        given ??= message;
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (!newest || !oldest) return cutSince === undefined ? {} : { cut: { since: cutSince, costly } };
  const until = namedWait(newest.errorMessage);
  const failing: Failing = {
    since: oldest.timestamp,
    last: endOf(newest),
    failures,
    sent,
    costly,
    unknownSince: unknownFrom ?? until ?? oldest.timestamp,
    ...(until === undefined ? {} : { until }),
    cause: causeOf(given ?? newest),
    error: (given ?? newest).errorMessage ?? "",
    ended: ended.reverse(),
    stopped: !isRetryableAssistantError(newest),
    ...(isRetryableAssistantError(newest) ? {} : { stopError: newest.errorMessage ?? "" }),
    ...(cutFirst ? { cutSince: true as const } : {}),
  };
  return { failing };
}

/** The error of a hold that answers cut off by restarts made, with no failed request. */
const CUT_OFF = "answers a restart cut off after they began";

/** A wait time a provider named for a model, or for all of its models (all): requests wait for a near one in place. */
interface Wait {
  until: number;
  /** The HTTP status of the response that named it. */
  status: number;
  all: boolean;
}

/** A wait time a failed response named. all: for every model of the provider, as an account's limit is. */
interface Named {
  until: number;
  all: boolean;
}

/**
 * A model that Pots stopped asking: every request to it gets Pots' stop at once, and a ping asks it, until it answers.
 * Kept in memory: a restart ends it, and the next request of a run that stopped makes a try.
 */
interface Hold {
  /** "provider/modelId", or "provider" for a limit of the whole account. */
  key: string;
  /** The model a ping asks, and pi's models it goes through. */
  model: Model<Api>;
  models: Models;
  /** Since when the model has not answered: the start of the failures that stopped a run. */
  since: number;
  cause: Cause;
  /** The provider's error that stopped the run. */
  error: string;
  /** The time its provider named, while it is ahead: one ping then, none before. */
  until?: number;
  /** With no time named, pings ask it until this time: 6 hours from when no time was known. */
  checksEnd: number;
  /** When a request of a run last went out to it, as a check: at most one a minute. */
  checked: number;
  /** When a ping last went out to it, or the hold began: the next one is 5 minutes later. */
  pinged: number;
  /** Past checksEnd without an answer: no more pings. */
  unchecked: boolean;
  pinging: boolean;
  /** Only pinged, for children that stopped for the model before a restart or a new login: its requests go out. */
  passive: boolean;
}

/** A held model, for pots status and the children's start. */
export interface HoldInfo {
  /** "provider/modelId"; all: every model of the provider is held, as for an account's limit. */
  model: string;
  all: boolean;
  since: number;
  cause: Cause;
  /** The provider's error, and Pots' stop that its requests get. */
  error: string;
  stop: string;
  /** The time its provider named: one ping then. */
  until?: number;
  /** The next ping, with no time named. */
  next?: number;
  /** With no time named, the last ping is before this; unchecked: it has passed, and no ping goes out any more. */
  checksEnd?: number;
  unchecked: boolean;
  /** Only checked with pings, for children that stopped for it earlier: its requests go out. */
  passive: boolean;
}

/**
 * The wait time a failed response names: Retry-After (retry-after-ms, retry-after), and Anthropic's reset of the usage
 * window that refused it (anthropic-ratelimit-unified-status rejected, -reset), the later of them. all: the window is
 * the whole account's (Anthropic's five_hour and seven_day), not one model's. Undefined when none is named, or one too
 * far away to believe.
 */
function waitOf(response: ProviderResponse, now: number): Named | undefined {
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

/** Pots' stop for a request to this model: pi-ai does not count it as passing, so the run ends. */
function stopText(model: Model<Api>, cause: Cause, until?: number): string {
  const mark = until === undefined ? undefined : waitMark(until);
  const text = stopError(`${model.provider}/${model.id}`, cause, mark);
  // A model whose name pi-ai would read as a failure that passes, such as one with "503" in it, is not named.
  return isRetryableAssistantError(failure(model, text)) ? stopError("the model", cause, mark) : text;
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

/** What requests of no conversation (a compaction's summary, a judge's) of one kind and model know of their failures. */
interface Loose {
  since: number;
  last: number;
  sent: number;
  costly: number;
  /** Since when no wait time is known. */
  unknownSince: number;
  /** The newest one named a wait time. */
  named: boolean;
  /** Pots stopped the newest one: the next one is a new try. */
  stopped: boolean;
}

/**
 * Pots' watch on the model requests of every bot in the process. It learns the near wait time a failed response names,
 * and until then answers each request to that model at once, without sending it, with a failure pi-ai counts as
 * passing: one 429 is enough for every bot and child. It stops a run, with a failure pi-ai does not count as passing,
 * at a usage limit, a wait time further away, the 9th failed try in a row or the 3rd that may have cost money, and
 * holds that model: every request to it then gets that stop at once, and a ping asks it, at the named time or every 5
 * minutes for up to 6 hours, until it answers. With no time named, one request goes out at most once a minute. A new
 * login in pi's auth.json, or an answer of the model, ends the waits and the holds, and the listeners
 * hear of it: the bots go on by themselves.
 */
export class Availability {
  readonly #waits = new Map<string, Wait>();
  readonly #holds = new Map<string, Hold>();
  /** For requests of no conversation: by kind (a compaction's summary, or another, such as a judge's) and model. */
  readonly #loose = new Map<string, Loose>();
  /** The models this watch wraps, so that a second wrap gives them back as they are. */
  readonly #wrapped = new WeakSet<object>();
  /** pi's models as the last wrap took them, for a hold that no request made. */
  #models: Models | undefined;
  /** What each conversation's request that goes out next knows of its earlier failures, by its task's abort signal. */
  readonly #requests = new WeakMap<AbortSignal, Failing | null>();
  readonly #works = new Set<(provider: string, model: string, ended: readonly string[]) => void>();
  readonly #logins = new Set<() => void>();
  readonly #unchecked = new Set<(provider: string, model: string) => void>();
  readonly #files: string[];
  readonly #now: () => number;
  #stamp: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout | undefined;
  #started = false;

  /** authFile: pi's auth.json, whose change is a new login. now: the clock, for tests. */
  constructor(options: { authFile?: string; now?: () => number } = {}) {
    this.#files = [options.authFile].filter((file) => file !== undefined);
    this.#now = options.now ?? Date.now;
    if (this.#files.length > 0) this.#stamp = this.#read();
  }

  /** Look at pi's logins now and then, and ping the held models when it is time. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    if (this.#files.length > 0) {
      this.#timer = setInterval(() => this.checkLogins(), LOGINS_MS);
      this.#timer.unref();
    }
    this.#arm();
  }

  close(): void {
    this.#started = false;
    clearInterval(this.#timer);
    clearTimeout(this.#pingTimer);
    this.#timer = undefined;
    this.#pingTimer = undefined;
  }

  /** A change of pi's auth.json is a new login: every wait and hold ends, and the listeners hear of it. */
  checkLogins(): void {
    if (this.#files.length === 0) return;
    const stamp = this.#read();
    if (stamp === this.#stamp) return;
    this.#stamp = stamp;
    this.#waits.clear();
    this.#holds.clear();
    this.#arm();
    for (const listener of this.#logins) {
      try {
        listener();
      } catch {
        // a listener's own failure
      }
    }
  }

  /** What pi's logins are now: the file's text, as pi creates it empty ("{}") when there is none. */
  #read(): string {
    return JSON.stringify(
      this.#files.map((file) => {
        try {
          return readFileSync(file, "utf8").trim() || "{}";
        } catch {
          return "{}";
        }
      }),
    );
  }

  /**
   * A model answered, also a ping. ended: the holds its answer ended, "provider/modelId" or "provider" for all of the
   * provider's models. Returns how to stop listening.
   */
  onWorks(listener: (provider: string, model: string, ended: readonly string[]) => void): () => void {
    this.#works.add(listener);
    return () => this.#works.delete(listener);
  }

  /** pi's logins changed. Returns how to stop listening. */
  onLoginsChanged(listener: () => void): () => void {
    this.#logins.add(listener);
    return () => this.#logins.delete(listener);
  }

  /** A held model has not answered for 6 hours, and no time was named: no ping asks it any more. */
  onUnchecked(listener: (provider: string, model: string) => void): () => void {
    this.#unchecked.add(listener);
    return () => this.#unchecked.delete(listener);
  }

  /**
   * A conversation's request goes out next, with its task's abort signal, and what it knows of its earlier failures;
   * with none, of the answers a restart cut off after they began, which count as requests that may have cost money.
   */
  request(signal: AbortSignal | undefined, failing: Failing | undefined, cut?: { since: number; costly: number }): void {
    if (!signal) return;
    const counted: Failing | undefined =
      failing ?? (cut && { since: cut.since, last: cut.since, failures: 0, sent: 0, costly: cut.costly, unknownSince: cut.since, cause: "slow", error: CUT_OFF, ended: [], stopped: false });
    this.#requests.set(signal, counted ?? null);
  }

  /** Until when no request goes to this model: the wait time its provider named, when it is still ahead. */
  waitFor(provider: string, model: string, now = this.#now()): number | undefined {
    const ends = [this.#waits.get(provider), this.#waits.get(`${provider}/${model}`)].flatMap((wait) => (wait && wait.until > now ? [wait.until] : []));
    return ends.length > 0 ? Math.max(...ends) : undefined;
  }

  /** The earliest end of a near wait time still ahead, of any model. */
  nextEnd(now = this.#now()): number | undefined {
    let next: number | undefined;
    for (const wait of this.#waits.values()) if (wait.until > now && wait.until - now <= SHORT_WAIT_MS && (next === undefined || wait.until < next)) next = wait.until;
    return next;
  }

  /** Whether Pots holds this model's requests now, and how. */
  held(provider: string, model: string): HoldInfo | undefined {
    const hold = [this.#holds.get(provider), this.#holds.get(`${provider}/${model}`)].find((each) => each !== undefined && !each.passive);
    return hold && this.#info(hold);
  }

  /**
   * Pots' stop for a new child on this model while Pots holds it: its first request would get it at once. None once
   * Pots no longer checks the model and no request went to it in the last minute: then the child's first request makes
   * the try, as a new message's does.
   */
  refusesChild(provider: string, model: string): string | undefined {
    const now = this.#now();
    // The account's hold and the model's own, where both are: either one refuses.
    for (const hold of [this.#holds.get(provider), this.#holds.get(`${provider}/${model}`)]) {
      if (!hold || hold.passive) continue;
      if (hold.unchecked && (hold.until === undefined || hold.until <= now) && now - hold.checked >= CHECK_GAP_MS) continue;
      return this.#info(hold).stop;
    }
    return undefined;
  }

  /** The models Pots holds now. */
  holds(): HoldInfo[] {
    return [...this.#holds.values()].map((hold) => this.#info(hold));
  }

  /**
   * Check a model that children stopped for before a restart or a new login, which ended the holds of then: pings,
   * the first now, until it answers, as for a hold, but its requests go out. Nothing changes when it is held already
   * or pi does not know it.
   */
  watch(provider: string, modelId: string, stop: { cause: Cause; error: string; since: number; until?: number }): void {
    const model = this.#models?.getModel(provider, modelId) as Model<Api> | undefined;
    if (!model || !this.#models || this.#holdOf(model)) return;
    const now = this.#now();
    this.#holds.set(`${provider}/${modelId}`, {
      key: `${provider}/${modelId}`,
      model,
      models: this.#models,
      since: stop.since,
      cause: stop.cause,
      error: stop.error,
      ...(stop.until !== undefined && stop.until > now ? { until: stop.until } : {}),
      checksEnd: Math.max(stop.until ?? stop.since, now) + CHECKS_MS,
      checked: now,
      pinged: now - PING_MS,
      unchecked: false,
      pinging: false,
      passive: true,
    });
    this.#arm();
  }

  #info(hold: Hold): HoldInfo {
    const due = this.#due(hold);
    return {
      model: `${hold.model.provider}/${hold.model.id}`,
      all: hold.key === hold.model.provider,
      since: hold.since,
      cause: hold.cause,
      error: hold.error,
      stop: stopText(hold.model, hold.cause, hold.until),
      ...(hold.until === undefined ? {} : { until: hold.until }),
      ...(hold.until === undefined && due !== undefined ? { next: due } : {}),
      ...(hold.until === undefined ? { checksEnd: hold.checksEnd } : {}),
      unchecked: hold.unchecked,
      passive: hold.passive,
    };
  }

  /** The models with this watch on their requests: pi-durable's, the judge's and every other model request of the process. */
  wrap(models: Models): Models {
    if (this.#wrapped.has(models)) return models;
    this.#models = models;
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
    // pi-durable's compaction asks for its summary with no prompt cache, and the conversation's provider session: its
    // failures are counted for each conversation, apart from the judge's.
    const summary = complete && options?.cacheRetention === "none";
    const loose = `${summary ? `summary:${options?.sessionId ?? ""}` : "other"}:${model.provider}/${model.id}`;
    const kept = announced === undefined ? this.#loose.get(loose) : undefined;
    // A new login ends a wait and a hold at once, also before the next look at pi's logins: a person who just signed in tries it.
    if (this.#holdOf(model) || this.#holding(model, now)) this.checkLogins();
    const hold = this.#holdOf(model);
    // The request goes out as the check of a held model: its failure stops its run, also a new child's.
    const check = hold !== undefined && !hold.passive;
    if (hold && !hold.passive) {
      // Held: Pots' stop at once, without a request. With no time named, one request goes out at most once a minute, so
      // a new message tries at once; its failure stops its run in turn.
      if ((hold.until !== undefined && hold.until > now) || now - hold.checked < CHECK_GAP_MS) {
        if (kept) kept.stopped = true;
        return failed(model, stopText(model, hold.cause, hold.until !== undefined && hold.until > now ? hold.until : undefined), now);
      }
      hold.checked = now;
    }
    // A run that had 3 requests that may have cost money, but a new run after a stop, sends no more: such as one a
    // restart cut off as its answer began. A new run whose one try a restart cut off has used it.
    if (announced && (!announced.stopped || announced.cutSince) && announced.costly >= COSTLY_TRIES) {
      this.#hold(models, model, { cause: "slow", error: announced.error, since: announced.since, checksFrom: announced.unknownSince });
      return failed(model, stopText(model, "slow"), now);
    }
    const wait = this.#holding(model, now);
    // A time further away, as a ping's response or a judge's can name: the run stops, and the model is held until then.
    if (wait && wait.until - now > SHORT_WAIT_MS) {
      if (kept) kept.stopped = true;
      const cause = wait.status === 429 ? "limit" : "overloaded";
      this.#hold(models, model, { cause, error: `HTTP ${wait.status}`, since: announced?.since ?? kept?.since ?? now, checksFrom: wait.until, until: wait.until, all: wait.all });
      return failed(model, stopText(model, cause, wait.until), now);
    }
    if (wait) {
      // A request of no conversation keeps that its newest failure named a wait time, as a run's journal does.
      if (kept) {
        kept.named = true;
        kept.unknownSince = wait.until;
      }
      return failed(model, held(wait), now);
    }
    // The wait time the response named, if it named one.
    let named: Named | undefined;
    const send = () =>
      models.streamSimple(model, context, {
        ...options,
        onResponse: async (response, responder) => {
          named = this.#learn(model, response);
          await options?.onResponse?.(response, responder);
        },
      }) as AssistantMessageEventStream;
    return relay(model, async () => send(), (message) => this.#settle(models, model, message, named, announced, loose, check));
  }

  /** A classifier's judgment, such as Jev's: held as a chat model's request is by a near wait time, and its wait times learned. */
  async #classify(models: Models, model: Parameters<Models["classify"]>[0], context: Parameters<Models["classify"]>[1], options: Parameters<Models["classify"]>[2]) {
    const now = this.#now();
    const which = model as unknown as Model<Api>;
    if (this.#holding(which, now)) this.checkLogins();
    const wait = this.#holding(which, now);
    if (wait) {
      const answer: Awaited<ReturnType<Models["classify"]>> = { api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "error", errorMessage: held(wait), timestamp: now };
      return answer;
    }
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

  /** The near wait time that holds requests to this model now, the later of the provider's and the model's. */
  #holding(model: Model<Api>, now: number): Wait | undefined {
    const waits = [this.#waits.get(model.provider), this.#waits.get(`${model.provider}/${model.id}`)].filter((wait): wait is Wait => wait !== undefined && wait.until > now);
    return waits.sort((a, b) => b.until - a.until)[0];
  }

  /** The hold on this model: its provider's, for an account's limit, or its own. */
  #holdOf(model: Model<Api>): Hold | undefined {
    return this.#holds.get(model.provider) ?? this.#holds.get(`${model.provider}/${model.id}`);
  }

  /**
   * A response came: a failed one may name a wait time, which it returns. One that is not an error ends nothing yet: its
   * answer can still fail on the way; a whole answer ends the waits.
   */
  #learn(model: Model<Api>, response: ProviderResponse): Named | undefined {
    if (response.status < 400) return undefined;
    const wait = waitOf(response, this.#now());
    if (wait) this.#waits.set(wait.all ? model.provider : `${model.provider}/${model.id}`, { until: wait.until, status: response.status, all: wait.all });
    return wait;
  }

  /**
   * The final answer of a request: told when it worked. A failure ends the run, and holds the model, when it says the
   * account has no usage left, names a wait time over 5 minutes away, or is the 9th failed try in a row or the 3rd that
   * may have cost money; else it passes, with the near wait time its response named (named). failing: what the
   * conversation knew of its earlier failures, null for none; undefined for a request of no conversation, whose earlier
   * failures are counted here.
   */
  #settle(models: Models, model: Model<Api>, message: AssistantMessage, named: Named | undefined, failing: Failing | null | undefined, loose: string, check = false): AssistantMessage {
    if (message.stopReason !== "error") {
      if (message.stopReason !== "aborted") {
        this.#loose.delete(loose);
        this.#worked(model);
      }
      return message;
    }
    const now = this.#now();
    const error = message.errorMessage ?? "";
    const count = failing === undefined ? this.#countLoose(loose, model, message, named) : this.#count(failing, model, message, named);
    if (!isRetryableAssistantError(message)) {
      const kept = failing === undefined ? this.#loose.get(loose) : undefined;
      if (kept) kept.stopped = true;
      // 402, billing, a quota or another limit pi-ai does not count as passing, such as a 429 of ChatGPT's or OpenCode
      // Go's subscription: the run ends with the provider's error,
      // and the model is held. A refused login is not: a new login or the provider's next answer brings the run back.
      if (noUsageLeft(error) || httpStatus(error) === 429) {
        this.#hold(models, model, { cause: "limit", error, since: count.since, checksFrom: count.unknownSince, ...(named === undefined ? {} : { until: named.until, all: named.all }) });
      }
      return message;
    }
    let stop: { cause: Cause; until?: number } | undefined;
    if (named !== undefined && named.until - now > SHORT_WAIT_MS) stop = { cause: causeOf(message), until: named.until };
    // pi-ai counts some limits as passing, such as Ollama Cloud's 429 "you have reached your session usage limit",
    // which names no time: no try lifts it.
    else if (named === undefined && noUsageLeft(error)) stop = { cause: "limit" };
    else if (count.costly >= COSTLY_TRIES) stop = { cause: "slow", ...(named === undefined ? {} : { until: named.until }) };
    else if (count.sent >= MAX_TRIES) stop = { cause: causeOf(message), ...(named === undefined ? {} : { until: named.until }) };
    // The check of a held model failed: its run stops too, as a new run's one try after a stop does.
    else if (check) stop = { cause: causeOf(message), ...(named === undefined ? {} : { until: named.until }) };
    if (stop === undefined) return named === undefined ? message : { ...message, errorMessage: `${error} ${waitMark(named.until)}` };
    const kept = failing === undefined ? this.#loose.get(loose) : undefined;
    if (kept) kept.stopped = true;
    this.#hold(models, model, { cause: stop.cause, error, since: count.since, checksFrom: count.unknownSince, ...(stop.until === undefined ? {} : { until: stop.until }), all: named?.all === true });
    return { ...message, errorMessage: stopText(model, stop.cause, stop.until) };
  }

  /**
   * A conversation's failures with this one: since when, how many went out, how many may have cost money. After Pots
   * stopped the run for its model, or for a usage limit, a new run makes one try: its failure counts as the last.
   */
  #count(failing: Failing | null, model: Model<Api>, message: AssistantMessage, named: Named | undefined): { since: number; sent: number; costly: number; unknownSince: number } {
    const costly = (failing?.costly ?? 0) + (mayHaveCost(message) && priced(model) ? 1 : 0);
    const unknownSince = named !== undefined ? named.until : failing && failing.until === undefined ? failing.unknownSince : message.timestamp;
    const stop = failing?.stopError;
    const oneTry = stop !== undefined && (potsMade(stop) || noUsageLeft(stop) || httpStatus(stop) === 429);
    return { since: failing?.since ?? message.timestamp, sent: oneTry ? Math.max(MAX_TRIES, (failing?.sent ?? 0) + 1) : (failing?.sent ?? 0) + 1, costly, unknownSince };
  }

  /**
   * A request of no conversation counts its model's failures in memory, as a run's journal does: a compaction's summary
   * is retried as a run is. After Pots stopped the last one, the next one is a new try.
   */
  #countLoose(loose: string, model: Model<Api>, message: AssistantMessage, named: Named | undefined): { since: number; sent: number; costly: number; unknownSince: number } {
    const kept = this.#loose.get(loose);
    const costly = (kept?.costly ?? 0) + (mayHaveCost(message) && priced(model) ? 1 : 0);
    const unknownSince = named !== undefined ? named.until : kept && !kept.named ? kept.unknownSince : message.timestamp;
    const next: Loose = {
      since: kept?.since ?? message.timestamp,
      last: endOf(message),
      // After a stop, a new try: it goes out once.
      sent: kept?.stopped ? MAX_TRIES : (kept?.sent ?? 0) + 1,
      costly,
      unknownSince,
      named: named !== undefined,
      stopped: false,
    };
    this.#loose.set(loose, next);
    return next;
  }

  /** Hold a model, or all of its provider's models (all), after a run's stop; one already held keeps its pings. */
  #hold(models: Models, model: Model<Api>, stop: { cause: Cause; error: string; since: number; checksFrom: number; until?: number; all?: boolean }): void {
    const key = stop.all ? model.provider : `${model.provider}/${model.id}`;
    const now = this.#now();
    const until = stop.until !== undefined && stop.until > now ? stop.until : undefined;
    const kept = this.#holds.get(key);
    if (kept) {
      kept.passive = false;
      kept.cause = stop.cause;
      kept.error = stop.error;
      kept.since = Math.min(kept.since, stop.since);
      // A time named now: a ping then, and checks again after it, also once Pots had stopped checking.
      if (until !== undefined) {
        kept.until = until;
        kept.unchecked = false;
      }
    } else {
      this.#holds.set(key, {
        key,
        model,
        models,
        since: stop.since,
        cause: stop.cause,
        error: stop.error,
        ...(until === undefined ? {} : { until }),
        checksEnd: stop.checksFrom + CHECKS_MS,
        checked: now,
        pinged: now,
        unchecked: false,
        pinging: false,
        passive: false,
      });
    }
    this.#arm();
  }

  /** When a hold's next ping is due: a second after its named time, or 5 minutes after the last ping; none once unchecked. */
  #due(hold: Hold): number | undefined {
    if (hold.until !== undefined) return hold.until + SECOND;
    return hold.unchecked ? undefined : hold.pinged + PING_MS;
  }

  /** The timer for the next ping, while the watch runs. */
  #arm(): void {
    clearTimeout(this.#pingTimer);
    this.#pingTimer = undefined;
    if (!this.#started) return;
    let next: number | undefined;
    for (const hold of this.#holds.values()) {
      const due = hold.pinging ? undefined : this.#due(hold);
      if (due !== undefined && (next === undefined || due < next)) next = due;
    }
    if (next === undefined) return;
    this.#pingTimer = setTimeout(() => void this.checkHolds(), Math.max(0, next - this.#now()));
    this.#pingTimer.unref();
  }

  /**
   * Ping each held model whose time has come. With no time named, a model that has not answered for 6 hours is not
   * pinged any more, and the listeners hear of it. Resolves when the pings have ended.
   */
  async checkHolds(): Promise<void> {
    const now = this.#now();
    const pings: Promise<void>[] = [];
    for (const hold of [...this.#holds.values()]) {
      const due = hold.pinging ? undefined : this.#due(hold);
      if (due === undefined || due > now) continue;
      // The whole account waits for a time its provider named: no ping of one of its models before then.
      const account = this.#holds.get(hold.model.provider);
      if (account !== undefined && account !== hold && account.until !== undefined && account.until > now) {
        hold.pinged = now;
        continue;
      }
      if (hold.until === undefined && now >= hold.checksEnd) {
        hold.unchecked = true;
        for (const listener of this.#unchecked) {
          try {
            listener(hold.model.provider, hold.model.id);
          } catch {
            // a listener's own failure
          }
        }
        continue;
      }
      pings.push(this.#probe(hold));
    }
    this.#arm();
    await Promise.all(pings);
  }

  /** Ask a held model with a ping. Its answer ends the hold; a time its response names is the next ping's. */
  async #probe(hold: Hold): Promise<void> {
    const now = this.#now();
    hold.pinging = true;
    hold.pinged = now;
    // The time its provider named has come: from now on, with no new time, the 6 hours count from it.
    if (hold.until !== undefined && hold.until <= now) {
      hold.checksEnd = hold.until + CHECKS_MS;
      delete hold.until;
    }
    const named = await this.#ping(hold.models, hold.model);
    hold.pinging = false;
    if (this.#holds.get(hold.key) !== hold) return;
    if (named !== undefined && named.until > this.#now()) {
      hold.until = named.until;
      // The time is the whole account's: every model of the provider is held until then.
      if (named.all && hold.key !== hold.model.provider && !this.#holds.has(hold.model.provider)) {
        this.#holds.delete(hold.key);
        hold.key = hold.model.provider;
        this.#holds.set(hold.key, hold);
      }
    }
    this.#arm();
  }

  /**
   * A tiny request to a held model: no conversation, an answer of a few tokens. Its answer ends the hold, as every answer
   * does. Returns the wait time its failed response named.
   */
  async #ping(models: Models, model: Model<Api>): Promise<Named | undefined> {
    let named: Named | undefined;
    try {
      const message = await models
        .streamSimple(
          model,
          { messages: [{ role: "user", content: "Reply with OK.", timestamp: this.#now() }] },
          {
            maxTokens: 16,
            maxRetries: 0,
            disableContinuation: true,
            signal: AbortSignal.timeout(PING_TIMEOUT_MS),
            onResponse: (response) => {
              named = this.#learn(model, response) ?? named;
            },
          },
        )
        .result();
      if (message.stopReason !== "error" && message.stopReason !== "aborted") this.#worked(model);
    } catch {
      // a ping that could not go out: the next one asks again
    }
    return named;
  }

  #worked(model: Model<Api>): void {
    this.#waits.delete(model.provider);
    this.#waits.delete(`${model.provider}/${model.id}`);
    const ended = [model.provider, `${model.provider}/${model.id}`].filter((key) => this.#holds.delete(key));
    if (ended.length > 0) this.#arm();
    for (const listener of this.#works) {
      try {
        listener(model.provider, model.id, ended);
      } catch {
        // a listener's own failure
      }
    }
  }
}
