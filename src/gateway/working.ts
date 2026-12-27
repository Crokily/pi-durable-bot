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
  showing?: Promise<void> | undefined;
  failures: number;
  skip: number;
  mayBeOn?: boolean;
}

interface Own {
  readonly where: Address;
  readonly cap: NodeJS.Timeout;
  refused?: true;
}

async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

export class Working {
  readonly #signOf: (at: Address) => WorkingSign | undefined;
  readonly #children: () => readonly ChildSign[];
  readonly #print: Print;
  readonly #capMs: number;
  readonly #shown = new Map<Address, Shown>();
  readonly #own = new Map<Address, Own>();
  readonly #lastOwn = new Map<Address, Address>();
  readonly #calls = new Map<Address, Promise<void>>();
  readonly #onTheirWay = new Set<Shown>();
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
    const shown = before ?? this.#open({ place, at });
    if (!shown) return;
    clearTimeout(this.#own.get(place)?.cap);
    const cap = setTimeout(() => this.stop(place), left);
    cap.unref();
    this.#own.set(place, { where, cap });
    if (!before) this.#afterLastOwn(place, where);
    if (!before || before.failures > 0) this.#show(shown);
  }

  stop(place: Address): void {
    const own = this.#own.get(place);
    if (!own) return;
    clearTimeout(own.cap);
    this.#own.delete(place);
    this.#lastOwn.set(place, own.where);
    this.#endUnlessHeld(own.where);
  }

  childrenChanged(): void {
    if (this.#closed) return;
    for (const child of this.#children()) {
      const shown = this.#shown.has(this.#where(child.at)) ? undefined : this.#open(child);
      if (shown) this.#show(shown);
    }
    for (const where of this.#shown.keys()) if (!this.#held(where)) setTimeout(() => this.#endUnlessHeld(where), CHILD_END_WAIT_MS).unref();
  }

  async beforeSend(place: Address, waitMs = SHOW_WAIT_MS): Promise<void> {
    this.stop(place);
    const late = [...this.#onTheirWay].filter((shown) => shown.place === place && shown.stopped.signal.aborted);
    if (late.length > 0) await within(waitMs, Promise.all(late.map(({ showing }) => showing)));
  }

  afterSend(place: Address): void {
    for (const shown of this.#shown.values()) if (shown.place === place && shown.failures === 0 && this.#childAt(shown.where)) this.#show(shown);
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
    return [...this.#own].filter(([, { refused }]) => !refused).map(([place]) => place);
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

  #childAt(where: Address): boolean {
    return this.#children().some(({ at }) => this.#where(at) === where);
  }

  #ownAt(where: Address): Own | undefined {
    return [...this.#own.values()].find((own) => own.where === where);
  }

  #held(where: Address): boolean {
    return this.#ownAt(where) !== undefined || this.#childAt(where);
  }

  #open({ place, at }: ChildSign): Shown | undefined {
    const sign = this.#sign(at);
    if (!sign) return undefined;
    const repeat = setInterval(() => this.#repeat(shown), Math.max(1_000, sign.every));
    repeat.unref();
    const shown: Shown = { place, at, where: this.#where(at), repeat, stopped: new AbortController(), failures: 0, skip: 0 };
    this.#shown.set(shown.where, shown);
    return shown;
  }

  #afterLastOwn(place: Address, where: Address): void {
    const last = this.#lastOwn.get(place);
    const leaving = last !== undefined && !this.#shown.has(last) && this.#calls.get(last);
    if (leaving) void this.#call(where, () => within(SHOW_WAIT_MS, leaving));
  }

  #repeat(shown: Shown): void {
    if (!this.#childAt(shown.where)) {
      const own = this.#ownAt(shown.where);
      if (!own) this.#end(shown);
      if (!own || own.refused || this.#sign(shown.at)?.stays) return;
    }
    if (shown.skip > 0) shown.skip--;
    else if (shown.failures < MOST_FAILURES) this.#show(shown);
  }

  #show(shown: Shown): void {
    if (shown.showing) return;
    shown.showing = this.#call(shown.where, () => this.#request(shown)).finally(() => (shown.showing = undefined));
  }

  async #request(shown: Shown): Promise<void> {
    const { signal } = shown.stopped;
    if (signal.aborted) return;
    const wasOff = !shown.mayBeOn && !this.#childAt(shown.where);
    shown.mayBeOn = true;
    this.#onTheirWay.add(shown);
    try {
      await this.#sign(shown.at)?.show(shown.at, signal);
      shown.failures = 0;
      shown.skip = 0;
    } catch (error) {
      if (wasOff) shown.mayBeOn = false;
      if (!signal.aborted) this.#failed(shown, error);
    } finally {
      this.#onTheirWay.delete(shown);
    }
  }

  #failed(shown: Shown, error: unknown): void {
    const { place, where } = shown;
    const own = this.#ownAt(where);
    const child = this.#childAt(where);
    if (own) own.refused = true;
    shown.failures = child ? shown.failures + 1 : 1;
    shown.skip = 2 ** (shown.failures - 1) - 1;
    if (child ? shown.failures === MOST_FAILURES : own) this.#print("could not show that the bot works; stopped there", { place, error: String(error) });
  }

  #endUnlessHeld(where: Address): void {
    const shown = this.#shown.get(where);
    if (shown && !this.#held(where)) this.#end(shown);
  }

  #end(shown: Shown): void {
    const { place, at, where } = shown;
    clearInterval(shown.repeat);
    this.#shown.delete(where);
    shown.stopped.abort();
    const sign = this.#sign(at);
    if (!sign?.stop || shown.mayBeOn === false) return;
    void this.#call(where, async () => {
      try {
        await sign.stop!(at);
      } catch (error) {
        if (shown.failures < MOST_FAILURES) this.#print("could not stop showing that the bot works", { place, error: String(error) });
      }
    });
  }

  #call(where: Address, work: () => Promise<void>): Promise<void> {
    const call = (this.#calls.get(where)?.then(work) ?? work()).finally(() => {
      if (this.#calls.get(where) === call) this.#calls.delete(where);
    });
    this.#calls.set(where, call);
    return call;
  }
}
