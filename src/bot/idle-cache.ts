import type { CacheEntry } from "../agent/agent.ts";
import { idleCacheRequestId, renderIdleCacheNote } from "./prompt.ts";

/** A context this large or larger: below it, the next wake's cost after the entry ends is small. As Claude Code's idle compaction. */
const IDLE_CACHE_TOKENS = 200_000;
/** The share of the entry's lifetime that passes without a request before the wake: 50 minutes of an hour. */
const IDLE_SHARE = 5 / 6;
/** Until this share of its lifetime: later, the wake may not reach the model before the entry ends; a minute of an hour. */
const LATE_SHARE = 59 / 60;

/** Look at least this often while the wake is not due yet, so a sleep of the computer or a changed clock is noticed. */
const CHECK_MS = 30_000;

/** When the wake is due for the entry. */
function idleCacheDue(entry: Pick<CacheEntry, "at" | "lifetimeMs">): number {
  return entry.at + entry.lifetimeMs * IDLE_SHARE;
}

export interface IdleCacheHost {
  /** The main conversation's prompt cache entry now. */
  entry(): Promise<CacheEntry | undefined>;
  /**
   * What is in the way of a wake now, which it would only wait behind, or fail: "run" while the main agent works or waits
   * for its model; "held" while Pots holds its model, or a run that stopped waits to go on by itself, which clears by
   * itself without a run's end.
   */
  busy(): "run" | "held" | undefined;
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
 * It looks each time the main agent's run ends, after a model change, and then at the time the wake is due; while what
 * holds the model keeps the wake back, again shortly, until the wake is too late. The entry is what this process saw
 * the main conversation's requests write: after a restart there is none until the next one.
 * One wake per idle stretch: any model request of the main conversation starts a new stretch, except one made for the
 * wake itself, as long as no other wake came since.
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
    if (this.#closed || !entry || entry.tokens < IDLE_CACHE_TOKENS) return;
    const now = Date.now();
    const due = idleCacheDue(entry);
    if (now < due) return this.#lookAt(due);
    if (!this.#ready(entry, now)) return;
    if (await this.#host.lastWakeWasOurs()) return;
    const paid = await this.#host.paidBy(entry.model.split("/")[0]!);
    // The same entry, due and still in time, and nothing in the way, as it is just before the wake is set.
    const still = this.#closed ? undefined : await this.#host.entry();
    const at = Date.now();
    if (this.#closed || !still || still.at !== entry.at || still.model !== entry.model) return;
    // The clock went back meanwhile.
    if (at < due) return this.#lookAt(due);
    if (!this.#ready(still, at)) return;
    await this.#host.wake(renderIdleCacheNote(still, at, paid), idleCacheRequestId(still));
    this.#host.print("idle cache wake", { tokens: still.tokens, idleMs: at - still.at, model: still.model });
  }

  /** Look again at the wall clock's due time, also after the computer slept or the clock changed. */
  #lookAt(due: number): void {
    if (this.#closed) return;
    const now = Date.now();
    if (now >= due) return this.look();
    this.#timer = setTimeout(() => this.#lookAt(due), Math.min(due - now, CHECK_MS));
    this.#timer.unref?.();
  }

  /**
   * Whether the wake still reaches the model before the entry ends, and nothing is in its way. A run's end looks again;
   * while only what clears by itself is in the way, look again shortly.
   */
  #ready(entry: CacheEntry, now: number): boolean {
    if (now >= entry.at + entry.lifetimeMs * LATE_SHARE) return false;
    const busy = this.#host.busy();
    if (busy === "held") this.#lookAt(now + CHECK_MS);
    return busy === undefined;
  }
}
