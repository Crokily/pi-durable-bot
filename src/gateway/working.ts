import type { Address, WorkingSign } from "../core/channel.ts";
import type { Print } from "./config.ts";

export const WORKING_CAP_MS = 10 * 60_000;

const SHOW_WAIT_MS = 2_000;
const CHILD_END_WAIT_MS = 1_000;

export interface ChildSign {
  readonly place: Address;
  readonly at: Address;
}

interface SignAt extends ChildSign {
  readonly sign: WorkingSign;
  readonly where: Address;
}

interface Shown extends SignAt {
  readonly ended: AbortController;
  next?: NodeJS.Timeout;
  asking?: Promise<void> | undefined;
  failures: number;
  told?: true;
}

export class Working {
  readonly #signOf: (at: Address) => WorkingSign | undefined;
  readonly #children: () => readonly ChildSign[];
  readonly #print: Print;
  readonly #capMs: number;
  readonly #own = new Map<Address, { readonly where: Address; readonly cap: NodeJS.Timeout }>();
  readonly #shown = new Map<Address, Shown>();
  readonly #onTheirWay = new Set<Shown>();
  readonly #calls = new Map<Address, Promise<void>>();
  #closed = false;

  constructor(options: { sign: (at: Address) => WorkingSign | undefined; children?: () => readonly ChildSign[]; print: Print; capMs?: number }) {
    this.#signOf = options.sign;
    this.#children = options.children ?? (() => []);
    this.#print = options.print;
    this.#capMs = options.capMs ?? WORKING_CAP_MS;
  }

  start(place: Address, at: Address, since = Date.now()): void {
    const left = this.#capMs - (Date.now() - since);
    const sign = this.#closed || left <= 0 ? undefined : this.#signAt({ place, at });
    if (this.#own.get(place)?.where !== sign?.where) this.stop(place);
    if (!sign) return;
    clearTimeout(this.#own.get(place)?.cap);
    const cap = setTimeout(() => this.stop(place), left);
    cap.unref();
    this.#own.set(place, { where: sign.where, cap });
    this.#open(sign);
  }

  stop(place: Address): void {
    const own = this.#own.get(place);
    if (!own) return;
    clearTimeout(own.cap);
    this.#own.delete(place);
    const shown = this.#shown.get(own.where);
    if (shown && !this.#held().has(own.where)) this.#end(shown);
  }

  childrenChanged(): void {
    if (this.#closed) return;
    for (const sign of this.#childSigns()) this.#open(sign);
    setTimeout(() => {
      const held = this.#held();
      for (const shown of this.#shown.values()) if (!held.has(shown.where)) this.#end(shown);
    }, CHILD_END_WAIT_MS).unref();
  }

  async beforeSend(place: Address, waitMs = SHOW_WAIT_MS): Promise<void> {
    this.stop(place);
    const late = [...this.#onTheirWay].filter((shown) => shown.place === place && shown.ended.signal.aborted).map((shown) => shown.asking);
    if (late.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(late), new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }

  afterSend(place: Address): void {
    const held = this.#held();
    for (const shown of this.#shown.values()) if (shown.place === place && shown.failures === 0 && held.has(shown.where)) this.#show(shown);
  }

  stopAll(): void {
    for (const { cap } of this.#own.values()) clearTimeout(cap);
    this.#own.clear();
    for (const shown of this.#shown.values()) this.#end(shown);
  }

  close(): void {
    this.#closed = true;
    this.stopAll();
  }

  get places(): Address[] {
    return [...this.#own.keys()];
  }

  #signAt({ place, at }: ChildSign): SignAt | undefined {
    try {
      const sign = this.#signOf(at);
      return sign && { place, at, sign, where: sign.where?.(at) ?? at };
    } catch {
      return undefined;
    }
  }

  #childSigns(): SignAt[] {
    return this.#children().flatMap((child) => this.#signAt(child) ?? []);
  }

  #held(): Set<Address> {
    return new Set([...this.#own.values(), ...this.#childSigns()].map(({ where }) => where));
  }

  #open(sign: SignAt): void {
    if (this.#shown.has(sign.where)) return;
    const shown: Shown = { ...sign, ended: new AbortController(), failures: 0 };
    this.#shown.set(shown.where, shown);
    this.#show(shown);
  }

  #show(shown: Shown): void {
    shown.asking ??= this.#inTurn(shown.where, () => this.#ask(shown)).finally(() => (shown.asking = undefined));
  }

  async #ask(shown: Shown): Promise<void> {
    const { signal } = shown.ended;
    if (signal.aborted) return;
    clearTimeout(shown.next);
    this.#onTheirWay.add(shown);
    const every = Math.max(1_000, shown.sign.every);
    const asked = Date.now();
    try {
      await shown.sign.show(shown.at, signal);
      shown.failures = 0;
      this.#lookAgain(shown, asked + every - Date.now());
    } catch (error) {
      this.#lookAgain(shown, every * 2 ** (shown.failures - 1));
      shown.failures++;
      if (shown.told || signal.aborted) return;
      shown.told = true;
      this.#print("could not show that the bot works; asks again, each time after a longer wait", { place: shown.place, error: String(error) });
    } finally {
      this.#onTheirWay.delete(shown);
    }
  }

  #lookAgain(shown: Shown, wait: number): void {
    if (shown.ended.signal.aborted) return;
    shown.next = setTimeout(() => (this.#held().has(shown.where) ? this.#show(shown) : this.#end(shown)), wait);
    shown.next.unref();
  }

  #end(shown: Shown): void {
    const { place, at, sign, where } = shown;
    clearTimeout(shown.next);
    this.#shown.delete(where);
    shown.ended.abort();
    if (!sign.stop) return;
    void this.#inTurn(where, () => sign.stop!(at)).catch((error: unknown) => {
      if (shown.failures === 0) this.#print("could not stop showing that the bot works", { place, error: String(error) });
    });
  }

  #inTurn(where: Address, work: () => Promise<void>): Promise<void> {
    const before = this.#calls.get(where);
    const call = before ? before.then(work, work) : work();
    this.#calls.set(where, call);
    const over = () => {
      if (this.#calls.get(where) === call) this.#calls.delete(where);
    };
    call.then(over, over);
    return call;
  }
}
