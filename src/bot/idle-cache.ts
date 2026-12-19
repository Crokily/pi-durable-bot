import type { CacheEntry } from "../agent/agent.ts";
import { idleCacheRequestId, renderIdleCacheNote } from "./prompt.ts";

const MIN_CACHED_TOKENS = 200_000;
const WAKE_AT_SHARE_OF_LIFETIME = 5 / 6;
const TOO_LATE_SHARE_OF_LIFETIME = 59 / 60;

const CHECK_MS = 30_000;

function idleCacheDue(entry: Pick<CacheEntry, "at" | "lifetimeMs">): number {
  return entry.at + entry.lifetimeMs * WAKE_AT_SHARE_OF_LIFETIME;
}

export interface IdleCacheHost {
  entry(): Promise<CacheEntry | undefined>;
  busy(): "run" | "held" | undefined;
  lastWakeWasOurs(): Promise<boolean>;
  paidBy(provider: string): Promise<{ subscription: string } | "key" | undefined>;
  wake(note: string, requestId: string): Promise<void>;
  print(message: string, data?: Record<string, unknown>): void;
}

export class IdleCacheWatch {
  readonly #host: IdleCacheHost;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #looking: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(host: IdleCacheHost) {
    this.#host = host;
  }

  look(): void {
    this.#looking = this.#looking.then(() => this.#look()).catch((error: unknown) => this.#host.print("idle cache wake failed", { error: String(error) }));
  }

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
    if (this.#closed || !entry || entry.tokens < MIN_CACHED_TOKENS) return;
    const now = Date.now();
    const due = idleCacheDue(entry);
    if (now < due) return this.#lookAt(due);
    if (!this.#ready(entry, now)) return;
    if (await this.#host.lastWakeWasOurs()) return;
    const paid = await this.#host.paidBy(entry.model.split("/")[0]!);
    const still = this.#closed ? undefined : await this.#host.entry();
    const at = Date.now();
    if (this.#closed || !still || still.at !== entry.at || still.model !== entry.model) return;
    if (at < due) return this.#lookAt(due);
    if (!this.#ready(still, at)) return;
    await this.#host.wake(renderIdleCacheNote(still, at, paid), idleCacheRequestId(still));
    this.#host.print("idle cache wake", { tokens: still.tokens, idleMs: at - still.at, model: still.model });
  }

  #lookAt(due: number): void {
    if (this.#closed) return;
    const now = Date.now();
    if (now >= due) return this.look();
    this.#timer = setTimeout(() => this.#lookAt(due), Math.min(due - now, CHECK_MS));
    this.#timer.unref?.();
  }

  #ready(entry: CacheEntry, now: number): boolean {
    if (now >= entry.at + entry.lifetimeMs * TOO_LATE_SHARE_OF_LIFETIME) return false;
    const busy = this.#host.busy();
    if (busy === "held") this.#lookAt(now + CHECK_MS);
    return busy === undefined;
  }
}
