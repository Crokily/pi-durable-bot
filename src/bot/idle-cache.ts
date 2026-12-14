import type { CacheEntry } from "../agent/agent.ts";
import { IDLE_CACHE_SOURCE, renderIdleCacheNote } from "./prompt.ts";

/** A context this large or larger: below it, the next wake's cost after the entry ends is small. As Claude Code's idle compaction. */
const IDLE_CACHE_TOKENS = 200_000;
/** The share of the entry's lifetime that passes without a request before the wake: 50 minutes of an hour. */
const IDLE_SHARE = 5 / 6;
/** Until this share of its lifetime: later, the wake may not reach the model before the entry ends; a minute of an hour. */
const LATE_SHARE = 59 / 60;

/** When the wake is due for the entry. */
function idleCacheDue(entry: Pick<CacheEntry, "at" | "lifetimeMs">): number {
  return entry.at + entry.lifetimeMs * IDLE_SHARE;
}

/** The request ID of the wake for an entry: one wake per idle stretch, also across restarts. */
function idleCacheRequestId(entry: Pick<CacheEntry, "at">): string {
  return `${IDLE_CACHE_SOURCE}:${entry.at}`;
}

export interface IdleCacheHost {
  /** The main conversation's prompt cache entry now. */
  entry(): Promise<CacheEntry | undefined>;
  /** True while the main agent works, or waits for its model: a wake would only wait behind that. */
  busy(): boolean;
  /** Whether the last wake the main agent got is one of these: it saw the facts already, and nothing came since. */
  lastWakeWasOurs(): Promise<boolean>;
  /** How the model's provider is paid here, when Pots can tell. */
  paidBy(provider: string): Promise<{ subscription: string } | "key" | undefined>;
  /** Set the wake, due now, as pots wake does, once per request ID. */
  wake(note: string, requestId: string): Promise<void>;
  print(message: string, data?: Record<string, unknown>): void;
}

/**
 * The idle cache wake: when the main conversation's long prompt cache entry has gone most of its lifetime without a
 * request, and its context is large, the main agent is woken once, with the facts, before the entry ends. Whether to
 * turn the page is the agent's call; nothing here turns it or compacts.
 *
 * It looks when the gateway starts and each time the main agent's run ends, and then at the time the wake is due. One
 * wake per idle stretch: any model request of the main conversation starts a new stretch, except one made for the wake
 * itself, as long as no other wake came since.
 */
export class IdleCacheWatch {
  readonly #host: IdleCacheHost;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Looks one at a time. */
  #looking: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(host: IdleCacheHost) {
    this.#host = host;
  }

  /** Look now, and again when the wake is due. */
  look(): void {
    this.#looking = this.#looking.then(() => this.#look()).catch((error: unknown) => this.#host.print("idle cache wake failed", { error: String(error) }));
  }

  /** For tests: the current look's end. */
  get looked(): Promise<void> {
    return this.#looking;
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  async #look(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed) return;
    const entry = await this.#host.entry();
    if (!entry || entry.tokens < IDLE_CACHE_TOKENS) return;
    const now = Date.now();
    if (now >= entry.at + entry.lifetimeMs * LATE_SHARE) return;
    const due = idleCacheDue(entry);
    if (now < due) {
      this.#timer = setTimeout(() => this.look(), due - now);
      this.#timer.unref?.();
      return;
    }
    // The run's end looks again.
    if (this.#host.busy()) return;
    if (await this.#host.lastWakeWasOurs()) return;
    const paid = await this.#host.paidBy(entry.model.split("/")[0]!);
    if (this.#closed) return;
    const note = renderIdleCacheNote(entry, now, paid);
    await this.#host.wake(note, idleCacheRequestId(entry));
    this.#host.print("idle cache wake", { tokens: entry.tokens, idleMs: now - entry.at, model: entry.model });
  }
}
