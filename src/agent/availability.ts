import { readFileSync } from "node:fs";
import { type Api, type AssistantMessage, isRetryableAssistantError, type Model, type ModelCost, type Models, type ProviderResponse } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { AssistantEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { type Cause, COSTLY_TRIES, GAVE_UP, httpStatus, MAX_TRIES, noUsageLeft, STOPPED, stopError, stopOf, TOO_SLOW } from "../core/outage.ts";
import { TIME_SCALE } from "../core/time.ts";

const SECOND = 1_000 * TIME_SCALE;
const MINUTE = 60_000 * TIME_SCALE;
export const MAX_GAP_MS = 5 * MINUTE;
export const FIRST_GAP_MS = Math.max(1, Math.round(2_000 * TIME_SCALE));
export const NOTICE_MS = MINUTE;
const SHORT_WAIT_MS = 5 * MINUTE;
export const COSTLY_MS = Math.max(1_000, MINUTE);
const LONGEST_WAIT_MS = 8 * 24 * 60 * 60_000;
export const PING_MS = 5 * MINUTE;
export const CHECKS_MS = 6 * 60 * MINUTE;
const CHECK_GAP_MS = MINUTE;
const PING_TIMEOUT_MS = Math.max(10_000, 2 * MINUTE);
const LOGINS_MS = 30_000 * TIME_SCALE;

export const MODEL_BACK_ENTRY = "bot.model-back";
export const MODEL_SWITCH_ENTRY = "bot.model-switch";

const UNGUARDED = Symbol("unguarded");

export function unguarded(models: Models): Models {
  return (models as Models & { [UNGUARDED]?: Models })[UNGUARDED] ?? models;
}

export interface Failing {
  since: number;
  last: number;
  failures: number;
  sent: number;
  costly: number;
  unknownSince: number;
  until?: number;
  cause: Cause;
  error: string;
  ended: { at: number; error: string }[];
  stopped: boolean;
  stopError?: string;
  cutAfterNewestFailure?: true;
}

const WAIT = /\(Pots: (?:its provider says to wait until|no request before) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\)/;
const waitMark = (until: number) => `(Pots: its provider says to wait until ${new Date(until).toISOString()})`;

const LIMIT = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|usage limit|quota|resource.?exhausted/i;
const OVERLOADED = /overloaded|(?<![a-z0-9])5\d\d(?![a-z0-9])|server.?error|internal.?error|unavailable|api_error|capacity|busy|high demand/i;
const NETWORK = /connect|network|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|socket|other side closed|timed? ?out|timeout|terminated/i;

const NOT_SENT = "Pots did not send this request";
const potsMade = (error: string | undefined) => error === GAVE_UP || error === TOO_SLOW || error?.startsWith(NOT_SENT) === true || error?.startsWith(STOPPED) === true;

// pi-ai counts this text as retryable by its words, whatever the HTTP status: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/retry.ts#L175
const held = (wait: Wait) => `${NOT_SENT}: the model's provider asked to wait (HTTP ${wait.status}); repeat the request later. ${waitMark(wait.until)}`;

const endOf = (message: AssistantMessage) => message.timestamp + (message.durationMs ?? 0);

export function priced(model: { cost?: ModelCost } | undefined): boolean {
  return model?.cost === undefined || model.cost.input > 0 || model.cost.output > 0;
}

export function mayHaveCost(message: AssistantMessage): boolean {
  if ((message.durationMs ?? 0) >= COSTLY_MS) return true;
  return message.content.some((part) => part.type === "toolCall" || (part.type === "text" && part.text.trim() !== "") || (part.type === "thinking" && part.thinking.trim() !== ""));
}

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

export function namedWait(error: string | undefined): number | undefined {
  const found = error === undefined ? null : WAIT.exec(error);
  return found ? Date.parse(found[1]!) : undefined;
}

export type EntryPages = (cursor: unknown) => Promise<{ items: readonly EntryRecord[]; next?: unknown }>;

export async function readFailing(pages: EntryPages, pricedBy: (message: AssistantMessage) => boolean = () => true, limit = 5_000): Promise<Failing | undefined> {
  return (await readTries(pages, pricedBy, limit)).failing;
}

export async function readTries(
  pages: EntryPages,
  pricedBy: (message: AssistantMessage) => boolean = () => true,
  limit = 5_000,
  onOneModel = true,
): Promise<{ failing?: Failing; cut?: { since: number; costly: number } }> {
  let newest: AssistantMessage | undefined;
  let oldest: AssistantMessage | undefined;
  let failures = 0;
  let sent = 0;
  let costly = 0;
  let unknownFrom: number | undefined;
  let named = false;
  let given: AssistantMessage | undefined;
  const ended: Failing["ended"] = [];
  let cursor: unknown;
  let read = 0;
  let cutSince: number | undefined;
  let cutFirst = false;
  search: do {
    const page = await pages(cursor);
    for (const entry of page.items) {
      if (++read > limit || entry.kind === MODEL_BACK_ENTRY || (onOneModel && entry.kind === MODEL_SWITCH_ENTRY) || entry.head !== undefined) break search;
      if (!AssistantEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (message?.role !== "assistant" || message.stopReason === "deferred") continue;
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
    ...(cutFirst ? { cutAfterNewestFailure: true as const } : {}),
  };
  return { failing };
}

const CUT_OFF = "answers a restart cut off after they began";

interface Wait {
  until: number;
  status: number;
  all: boolean;
}

interface Named {
  until: number;
  all: boolean;
}

interface Hold {
  key: string;
  model: Model<Api>;
  models: Models;
  since: number;
  cause: Cause;
  error: string;
  until?: number;
  askedAt?: number;
  checksEnd: number;
  checked: number;
  pinged: number;
  unchecked: boolean;
  pinging?: Promise<Named | undefined>;
  passive: boolean;
}

export interface HoldInfo {
  model: string;
  all: boolean;
  since: number;
  cause: Cause;
  error: string;
  stop: string;
  until?: number;
  next?: number;
  checksEnd?: number;
  unchecked: boolean;
  passive: boolean;
}

// Retry-After holds seconds or an HTTP date: https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3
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

function failed(model: Model<Api>, text: string, at: number): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  const message = failure(model, text, { at });
  queueMicrotask(() => {
    stream.push({ type: "error", reason: "error", error: message });
    stream.end(message);
  });
  return stream;
}

function stopText(model: Model<Api>, cause: Cause, until?: number): string {
  const mark = until === undefined ? undefined : waitMark(until);
  const text = stopError(`${model.provider}/${model.id}`, cause, mark);
  // pi-ai counts a bare 429, 500, 502, 503, 504, 520, 524 or 525 in an error text as retryable: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/retry.ts#L63
  return isRetryableAssistantError(failure(model, text)) ? stopError("the model", cause, mark) : text;
}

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

interface Loose {
  since: number;
  last: number;
  sent: number;
  costly: number;
  unknownSince: number;
  named: boolean;
  stopped: boolean;
}

export class Availability {
  readonly #waits = new Map<string, Wait>();
  readonly #holds = new Map<string, Hold>();
  readonly #loose = new Map<string, Loose>();
  readonly #wrapped = new WeakSet<object>();
  #models: Models | undefined;
  readonly #requests = new WeakMap<AbortSignal, Failing | null>();
  readonly #works = new Set<(provider: string, model: string, ended: readonly string[]) => void>();
  readonly #logins = new Set<() => void>();
  readonly #unchecked = new Set<(provider: string, model: string) => void>();
  readonly #keepChecking = new Set<(provider: string, model: string, all: boolean) => boolean>();
  readonly #files: string[];
  readonly #now: () => number;
  #stamp: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout | undefined;
  #started = false;

  constructor(options: { authFile?: string; now?: () => number } = {}) {
    this.#files = [options.authFile].filter((file) => file !== undefined);
    this.#now = options.now ?? Date.now;
    if (this.#files.length > 0) this.#stamp = this.#read();
  }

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
      }
    }
  }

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

  onWorks(listener: (provider: string, model: string, ended: readonly string[]) => void): () => void {
    this.#works.add(listener);
    return () => this.#works.delete(listener);
  }

  onLoginsChanged(listener: () => void): () => void {
    this.#logins.add(listener);
    return () => this.#logins.delete(listener);
  }

  onUnchecked(listener: (provider: string, model: string) => void): () => void {
    this.#unchecked.add(listener);
    return () => this.#unchecked.delete(listener);
  }

  keepChecking(check: (provider: string, model: string, all: boolean) => boolean): () => void {
    this.#keepChecking.add(check);
    return () => this.#keepChecking.delete(check);
  }

  ensureChecking(): void {
    const now = this.#now();
    let changed = false;
    for (const hold of this.#holds.values()) {
      if (!hold.unchecked || hold.until !== undefined || !this.#mustCheck(hold)) continue;
      hold.unchecked = false;
      hold.pinged = now - PING_MS;
      changed = true;
    }
    if (changed) this.#arm();
  }

  #mustCheck(hold: Hold): boolean {
    const all = hold.key === hold.model.provider;
    for (const check of this.#keepChecking) {
      try {
        if (check(hold.model.provider, hold.model.id, all)) return true;
      } catch {
      }
    }
    return false;
  }

  request(signal: AbortSignal | undefined, failing: Failing | undefined, cut?: { since: number; costly: number }): void {
    if (!signal) return;
    const counted: Failing | undefined =
      failing ?? (cut && { since: cut.since, last: cut.since, failures: 0, sent: 0, costly: cut.costly, unknownSince: cut.since, cause: "slow", error: CUT_OFF, ended: [], stopped: false });
    this.#requests.set(signal, counted ?? null);
  }

  waitFor(provider: string, model: string, now = this.#now()): number | undefined {
    const ends = [this.#waits.get(provider), this.#waits.get(`${provider}/${model}`)].flatMap((wait) => (wait && wait.until > now ? [wait.until] : []));
    return ends.length > 0 ? Math.max(...ends) : undefined;
  }

  nextEnd(now = this.#now()): number | undefined {
    let next: number | undefined;
    for (const wait of this.#waits.values()) if (wait.until > now && wait.until - now <= SHORT_WAIT_MS && (next === undefined || wait.until < next)) next = wait.until;
    return next;
  }

  held(provider: string, model: string): HoldInfo | undefined {
    const hold = [this.#holds.get(provider), this.#holds.get(`${provider}/${model}`)].find((each) => each !== undefined && !each.passive);
    return hold && this.#info(hold);
  }

  refusesChild(provider: string, model: string): string | undefined {
    const now = this.#now();
    for (const hold of [this.#holds.get(provider), this.#holds.get(`${provider}/${model}`)]) {
      if (!hold || hold.passive) continue;
      if (hold.unchecked && (hold.until === undefined || hold.until <= now) && now - hold.checked >= CHECK_GAP_MS) continue;
      return this.#info(hold).stop;
    }
    return undefined;
  }

  async tryForChild(provider: string, modelId: string): Promise<void> {
    const hold = this.#holdOf({ provider, id: modelId });
    if (!hold || this.refusesChild(provider, modelId) === undefined) return;
    if (!hold.pinging && this.#now() - Math.max(hold.checked, hold.pinged) < CHECK_GAP_MS) return;
    await (hold.pinging ?? this.#probe(hold));
  }

  holds(): HoldInfo[] {
    return [...this.#holds.values()].map((hold) => this.#info(hold));
  }

  allowTry(provider: string, modelId: string): void {
    const now = this.#now();
    const hold = this.#holdOf({ provider, id: modelId });
    if (!hold || hold.passive || hold.until === undefined || hold.until <= now) return;
    hold.askedAt ??= now;
    this.#arm();
  }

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
      ...(hold.until === undefined && !this.#mustCheck(hold) ? { checksEnd: hold.checksEnd } : {}),
      unchecked: hold.unchecked,
      passive: hold.passive,
    };
  }

  wrap(models: Models): Models {
    if (this.#wrapped.has(models)) return models;
    this.#models = models;
    const streamSimple: Models["streamSimple"] = (model, context, options) => this.#stream(models, model as Model<Api>, context, options);
    const completeSimple: Models["completeSimple"] = (model, context, options) => this.#stream(models, model as Model<Api>, context, options, true).result();
    const classify: Models["classify"] = (model, context, options) => this.#classify(models, model, context, options);
    const wrapped = new Proxy(models, {
      get(target, property) {
        if (property === UNGUARDED) return target;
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

  #stream(models: Models, model: Model<Api>, context: Parameters<Models["streamSimple"]>[1], options: Parameters<Models["streamSimple"]>[2], complete = false): AssistantMessageEventStream {
    const now = this.#now();
    const announced = options?.signal ? this.#requests.get(options.signal) : undefined;
    // pi-durable's compaction asks for its summary with no prompt cache and the conversation's provider session: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/compaction.ts#L186-L190
    const summary = complete && options?.cacheRetention === "none";
    const loose = `${summary ? `summary:${options?.sessionId ?? ""}` : "other"}:${model.provider}/${model.id}`;
    const kept = announced === undefined ? this.#loose.get(loose) : undefined;
    if (this.#holdOf(model) || this.#holding(model, now)) this.checkLogins();
    const hold = this.#holdOf(model);
    const check = hold !== undefined && !hold.passive;
    const asked = check && hold.askedAt !== undefined;
    if (check) {
      const until = hold.until !== undefined && hold.until > now ? hold.until : undefined;
      const last = until === undefined ? hold.checked : Math.max(hold.checked, hold.pinged);
      if ((!asked && until !== undefined) || now - last < CHECK_GAP_MS) {
        if (kept) kept.stopped = true;
        return failed(model, stopText(model, hold.cause, until), now);
      }
      hold.checked = now;
    }
    if (announced && (!announced.stopped || announced.cutAfterNewestFailure) && announced.costly >= COSTLY_TRIES) {
      this.#hold(models, model, { cause: "slow", error: announced.error, since: announced.since, checksFrom: announced.unknownSince });
      return failed(model, stopText(model, "slow"), now);
    }
    const wait = asked ? undefined : this.#holding(model, now);
    if (wait && wait.until - now > SHORT_WAIT_MS) {
      if (kept) kept.stopped = true;
      const cause = wait.status === 429 ? "limit" : "overloaded";
      this.#hold(models, model, { cause, error: `HTTP ${wait.status}`, since: announced?.since ?? kept?.since ?? now, checksFrom: wait.until, until: wait.until, all: wait.all });
      return failed(model, stopText(model, cause, wait.until), now);
    }
    if (wait) {
      if (kept) {
        kept.named = true;
        kept.unknownSince = wait.until;
      }
      return failed(model, held(wait), now);
    }
    if (asked) delete hold.askedAt;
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

  #holding(model: Model<Api>, now: number): Wait | undefined {
    const waits = [this.#waits.get(model.provider), this.#waits.get(`${model.provider}/${model.id}`)].filter((wait): wait is Wait => wait !== undefined && wait.until > now);
    return waits.sort((a, b) => b.until - a.until)[0];
  }

  #holdOf(model: Pick<Model<Api>, "provider" | "id">): Hold | undefined {
    return this.#holds.get(model.provider) ?? this.#holds.get(`${model.provider}/${model.id}`);
  }

  #learn(model: Model<Api>, response: ProviderResponse): Named | undefined {
    if (response.status < 400) return undefined;
    const wait = waitOf(response, this.#now());
    if (wait) this.#waits.set(wait.all ? model.provider : `${model.provider}/${model.id}`, { until: wait.until, status: response.status, all: wait.all });
    return wait;
  }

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
      if (noUsageLeft(error) || httpStatus(error) === 429) {
        this.#hold(models, model, { cause: "limit", error, since: count.since, checksFrom: count.unknownSince, ...(named === undefined ? {} : { until: named.until, all: named.all }) });
      }
      return message;
    }
    let stop: { cause: Cause; until?: number } | undefined;
    if (named !== undefined && named.until - now > SHORT_WAIT_MS) stop = { cause: causeOf(message), until: named.until };
    // pi-ai counts a 429 as retryable unless it knows the limit's text: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/retry.ts#L329-L334
    else if (named === undefined && noUsageLeft(error)) stop = { cause: "limit" };
    else if (count.costly >= COSTLY_TRIES) stop = { cause: "slow", ...(named === undefined ? {} : { until: named.until }) };
    else if (count.sent >= MAX_TRIES) stop = { cause: causeOf(message), ...(named === undefined ? {} : { until: named.until }) };
    else if (check) stop = { cause: causeOf(message), ...(named === undefined ? {} : { until: named.until }) };
    if (stop === undefined) return named === undefined ? message : { ...message, errorMessage: `${error} ${waitMark(named.until)}` };
    const kept = failing === undefined ? this.#loose.get(loose) : undefined;
    if (kept) kept.stopped = true;
    this.#hold(models, model, { cause: stop.cause, error, since: count.since, checksFrom: count.unknownSince, ...(stop.until === undefined ? {} : { until: stop.until }), all: named?.all === true });
    return { ...message, errorMessage: stopText(model, stop.cause, stop.until) };
  }

  #count(failing: Failing | null, model: Model<Api>, message: AssistantMessage, named: Named | undefined): { since: number; sent: number; costly: number; unknownSince: number } {
    const costly = (failing?.costly ?? 0) + (mayHaveCost(message) && priced(model) ? 1 : 0);
    const unknownSince = named !== undefined ? named.until : failing && failing.until === undefined ? failing.unknownSince : message.timestamp;
    const stop = failing?.stopError;
    const oneTry = stop !== undefined && (potsMade(stop) || noUsageLeft(stop) || httpStatus(stop) === 429);
    return { since: failing?.since ?? message.timestamp, sent: oneTry ? Math.max(MAX_TRIES, (failing?.sent ?? 0) + 1) : (failing?.sent ?? 0) + 1, costly, unknownSince };
  }

  #countLoose(loose: string, model: Model<Api>, message: AssistantMessage, named: Named | undefined): { since: number; sent: number; costly: number; unknownSince: number } {
    const kept = this.#loose.get(loose);
    const costly = (kept?.costly ?? 0) + (mayHaveCost(message) && priced(model) ? 1 : 0);
    const unknownSince = named !== undefined ? named.until : kept && !kept.named ? kept.unknownSince : message.timestamp;
    const next: Loose = {
      since: kept?.since ?? message.timestamp,
      last: endOf(message),
      sent: kept?.stopped ? MAX_TRIES : (kept?.sent ?? 0) + 1,
      costly,
      unknownSince,
      named: named !== undefined,
      stopped: false,
    };
    this.#loose.set(loose, next);
    return next;
  }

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
        passive: false,
      });
    }
    this.#arm();
  }

  #due(hold: Hold): number | undefined {
    if (hold.until !== undefined) {
      const end = hold.until + SECOND;
      const reset = this.#holds.get(hold.model.provider)?.until;
      const due = reset !== undefined && end < reset ? reset + SECOND : end;
      return hold.askedAt === undefined ? due : Math.min(due, hold.askedAt + CHECK_GAP_MS);
    }
    return hold.unchecked ? undefined : hold.pinged + PING_MS;
  }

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

  async checkHolds(): Promise<void> {
    const now = this.#now();
    const pings: Promise<void>[] = [];
    for (const hold of [...this.#holds.values()]) {
      const due = hold.pinging ? undefined : this.#due(hold);
      if (due === undefined || due > now) continue;
      const account = this.#holds.get(hold.model.provider);
      const accountChecks = account !== undefined && account !== hold && !account.unchecked;
      const checksOver = hold.until === undefined && now >= hold.checksEnd;
      if (accountChecks && (checksOver || (account.until !== undefined && account.until > now))) {
        hold.pinged = now;
        delete hold.askedAt;
        continue;
      }
      if (checksOver) {
        if (this.#mustCheck(hold)) {
          pings.push(this.#probe(hold));
          continue;
        }
        hold.unchecked = true;
        for (const listener of this.#unchecked) {
          try {
            listener(hold.model.provider, hold.model.id);
          } catch {
          }
        }
        continue;
      }
      pings.push(this.#probe(hold));
    }
    this.#arm();
    await Promise.all(pings);
  }

  async #probe(hold: Hold): Promise<void> {
    const now = this.#now();
    hold.pinged = now;
    delete hold.askedAt;
    if (hold.until !== undefined && hold.until <= now) {
      hold.checksEnd = hold.until + CHECKS_MS;
      delete hold.until;
    }
    hold.pinging = this.#ping(hold.models, hold.model);
    const named = await hold.pinging;
    delete hold.pinging;
    if (this.#holds.get(hold.key) !== hold) return;
    if (named !== undefined && named.until > this.#now()) {
      hold.until = named.until;
      if (named.all && hold.key !== hold.model.provider && !this.#holds.has(hold.model.provider)) {
        this.#holds.delete(hold.key);
        hold.key = hold.model.provider;
        this.#holds.set(hold.key, hold);
      }
    }
    this.#arm();
  }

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
      }
    }
  }
}
