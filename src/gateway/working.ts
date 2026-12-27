import type { Address, WorkingSign } from "../core/channel.ts";
import type { Print } from "./config.ts";

export const WORKING_CAP_MS = 10 * 60_000;

const SHOW_WAIT_MS = 2_000;
const CHILD_END_WAIT_MS = 1_000;
const MOST_FAILURES = 7;

export interface ChildSign {
  readonly place: Address;
  readonly at: Address;
}

interface Shown extends ChildSign {
  readonly where: Address;
  readonly repeat: NodeJS.Timeout;
  readonly stopped: AbortController;
  showing?: Promise<void>;
  wasShown: boolean;
  failures: number;
  skip: number;
}

const gaveUp = (shown: Shown) => shown.failures >= MOST_FAILURES;

export class Working {
  readonly #signOf: (at: Address) => WorkingSign | undefined;
  readonly #children: () => readonly ChildSign[];
  readonly #print: Print;
  readonly #capMs: number;
  readonly #shown = new Map<Address, Shown>();
  readonly #own = new Map<Address, { readonly where: Address; readonly cap: NodeJS.Timeout }>();
  readonly #calls = new Map<Address, Promise<void>>();
  readonly #late = new Map<Address, Promise<void>>();
  #closed = false;

  constructor(options: { sign: (at: Address) => WorkingSign | undefined; children?: () => readonly ChildSign[]; print: Print; capMs?: number }) {
    this.#signOf = options.sign;
    this.#children = options.children ?? (() => []);
    this.#print = options.print;
    this.#capMs = options.capMs ?? WORKING_CAP_MS;
  }

  start(place: Address, at: Address, since = Date.now()): void {
    if (this.#closed) return;
    const left = this.#capMs - (Date.now() - since);
    const where = this.#where(at);
    if (left <= 0 || this.#own.get(place)?.where !== where) this.stop(place);
    if (left <= 0) return;
    const before = this.#shown.get(where);
    if (before && gaveUp(before)) this.#show(before);
    if (!before && !this.#open({ place, at })) return;
    clearTimeout(this.#own.get(place)?.cap);
    const cap = setTimeout(() => this.stop(place), left);
    cap.unref();
    this.#own.set(place, { where, cap });
  }

  stop(place: Address): void {
    const own = this.#own.get(place);
    if (!own) return;
    clearTimeout(own.cap);
    this.#own.delete(place);
    this.#endUnlessHeld(own.where);
  }

  childrenChanged(): void {
    if (this.#closed) return;
    for (const child of this.#children()) if (!this.#shown.has(this.#where(child.at))) this.#open(child);
    const held = this.#held();
    for (const where of this.#shown.keys()) if (!held.has(where)) setTimeout(() => this.#endUnlessHeld(where), CHILD_END_WAIT_MS).unref();
  }

  async beforeSend(place: Address, waitMs = SHOW_WAIT_MS): Promise<void> {
    this.stop(place);
    const late = this.#late.get(place);
    if (!late) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([late, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }

  afterSend(place: Address): void {
    if (this.#closed) return;
    for (const child of this.#children()) {
      if (child.place !== place) continue;
      const shown = this.#shown.get(this.#where(child.at));
      if (shown) this.#show(shown);
      else this.#open(child);
    }
  }

  stopAll(): void {
    for (const { cap } of this.#own.values()) clearTimeout(cap);
    this.#own.clear();
    for (const shown of [...this.#shown.values()]) this.#end(shown);
  }

  close(): void {
    this.#closed = true;
    this.stopAll();
  }

  get places(): Address[] {
    return [...this.#own.keys()];
  }

  #sign(at: Address): WorkingSign | undefined {
    try {
      return this.#signOf(at);
    } catch {
      return undefined;
    }
  }

  #where(at: Address): Address {
    try {
      return this.#signOf(at)?.where?.(at) ?? at;
    } catch {
      return at;
    }
  }

  #childrenAt(): Set<Address> {
    return new Set(this.#children().map(({ at }) => this.#where(at)));
  }

  #held(): Set<Address> {
    const held = this.#childrenAt();
    for (const { where } of this.#own.values()) held.add(where);
    return held;
  }

  #open({ place, at }: ChildSign): Shown | undefined {
    const sign = this.#sign(at);
    if (!sign) return undefined;
    const repeat = setInterval(() => this.#repeat(shown), Math.max(1_000, sign.every));
    repeat.unref();
    const shown: Shown = { place, at, where: this.#where(at), repeat, stopped: new AbortController(), wasShown: false, failures: 0, skip: 0 };
    this.#shown.set(shown.where, shown);
    this.#show(shown);
    return shown;
  }

  #repeat(shown: Shown): void {
    if (!this.#held().has(shown.where)) this.#end(shown);
    else if (shown.skip > 0) shown.skip--;
    else if (!gaveUp(shown)) this.#show(shown);
  }

  #show(shown: Shown): void {
    if (shown.showing) return;
    const { place, at } = shown;
    const { signal } = shown.stopped;
    const waits = this.#calls.has(place);
    let started = false;
    const call = this.#call(place, async () => {
      if (waits && signal.aborted) return;
      started = true;
      await this.#sign(at)?.show(at, signal);
    });
    shown.showing = new Promise<void>((resolve) => {
      if (waits) signal.addEventListener("abort", () => started || resolve(), { once: true });
      call.then(resolve, resolve);
    });
    call.then(
      () => {
        shown.showing = undefined;
        shown.wasShown = true;
        shown.failures = 0;
        shown.skip = 0;
      },
      (error: unknown) => {
        shown.showing = undefined;
        this.#failed(shown, error);
      },
    );
  }

  #failed(shown: Shown, error: unknown): void {
    if (this.#shown.get(shown.where) !== shown || gaveUp(shown)) return;
    const child = this.#childrenAt().has(shown.where);
    shown.failures = child || shown.wasShown ? shown.failures + 1 : MOST_FAILURES;
    if (!gaveUp(shown)) {
      shown.skip = 2 ** (shown.failures - 1) - 1;
      return;
    }
    const { place, where } = shown;
    if (!child && this.#own.get(place)?.where === where) this.stop(place);
    this.#print("could not show that the bot works; stopped there", { place, error: String(error) });
  }

  #endUnlessHeld(where: Address): void {
    const shown = this.#shown.get(where);
    if (shown && !this.#held().has(where)) this.#end(shown);
  }

  #end(shown: Shown): void {
    const { place, at, where, showing } = shown;
    clearInterval(shown.repeat);
    this.#shown.delete(where);
    if (showing) {
      this.#late.set(place, showing);
      void showing.then(() => {
        if (this.#late.get(place) === showing) this.#late.delete(place);
      });
    }
    shown.stopped.abort();
    const sign = this.#sign(at);
    if (!sign?.stop || gaveUp(shown)) return;
    this.#call(place, () => sign.stop!(at)).catch((error: unknown) => this.#print("could not stop showing that the bot works", { place, error: String(error) }));
  }

  #call(place: Address, work: () => Promise<void>): Promise<void> {
    const next = (this.#calls.get(place) ?? Promise.resolve()).then(work);
    const settled = next.then(
      () => {},
      () => {},
    );
    this.#calls.set(place, settled);
    void settled.then(() => {
      if (this.#calls.get(place) === settled) this.#calls.delete(place);
    });
    return next;
  }
}
