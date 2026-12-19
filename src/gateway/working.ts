import type { Address, WorkingSign } from "../core/channel.ts";
import type { Print } from "./config.ts";

export const WORKING_CAP_MS = 10 * 60_000;

const SHOW_WAIT_MS = 2_000;

interface Shown {
  readonly at: Address;
  readonly sign: WorkingSign;
  readonly repeat: NodeJS.Timeout;
  cap: NodeJS.Timeout;
  showing: boolean;
  readonly stopped: AbortController;
}

export class Working {
  readonly #signOf: (at: Address) => WorkingSign | undefined;
  readonly #print: Print;
  readonly #capMs: number;
  readonly #shown = new Map<Address, Shown>();
  readonly #calls = new Map<Address, Promise<void>>();
  readonly #shows = new Map<Address, Promise<void>>();
  #closed = false;

  constructor(options: { sign: (at: Address) => WorkingSign | undefined; print: Print; capMs?: number }) {
    this.#signOf = options.sign;
    this.#print = options.print;
    this.#capMs = options.capMs ?? WORKING_CAP_MS;
  }

  start(place: Address, at: Address, since = Date.now()): void {
    if (this.#closed) return;
    const left = this.#capMs - (Date.now() - since);
    const before = this.#shown.get(place);
    if (before?.at === at && left > 0) {
      clearTimeout(before.cap);
      before.cap = this.#capTimer(place, left);
      return;
    }
    this.stop(place);
    if (left <= 0) return;
    const sign = this.#sign(at);
    if (!sign) return;
    const show = () => {
      if (shown.showing) return;
      shown.showing = true;
      const { signal } = shown.stopped;
      const waits = this.#calls.has(place);
      let done!: () => void;
      const tracked = new Promise<void>((resolve) => (done = resolve));
      this.#shows.set(place, tracked);
      void tracked.then(() => {
        if (this.#shows.get(place) === tracked) this.#shows.delete(place);
      });
      let started = false;
      if (waits) signal.addEventListener("abort", () => started || done(), { once: true });
      const call = this.#call(place, () => {
        if (waits && signal.aborted) return Promise.resolve();
        started = true;
        return sign.show(at, signal);
      });
      call.then(done, done);
      call.then(
        () => void (shown.showing = false),
        (error: unknown) => {
          shown.showing = false;
          if (this.#shown.get(place) !== shown) return;
          this.#end(place, shown);
          this.#print("could not show that the bot works; stopped there", { place, error: String(error) });
        },
      );
    };
    const repeat = setInterval(show, Math.max(1_000, sign.every));
    repeat.unref();
    const shown: Shown = { at, sign, repeat, cap: this.#capTimer(place, left), showing: false, stopped: new AbortController() };
    this.#shown.set(place, shown);
    show();
  }

  stop(place: Address): void {
    const shown = this.#shown.get(place);
    if (!shown) return;
    this.#end(place, shown);
    const { sign, at } = shown;
    if (!sign.stop) return;
    this.#call(place, () => sign.stop!(at)).catch((error: unknown) => this.#print("could not stop showing that the bot works", { place, error: String(error) }));
  }

  async beforeSend(place: Address, waitMs = SHOW_WAIT_MS): Promise<void> {
    const before = this.#shows.get(place);
    this.stop(place);
    if (!before) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([before, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }

  stopAll(): void {
    for (const place of [...this.#shown.keys()]) this.stop(place);
  }

  close(): void {
    this.#closed = true;
    this.stopAll();
  }

  get places(): Address[] {
    return [...this.#shown.keys()];
  }

  #sign(at: Address): WorkingSign | undefined {
    try {
      return this.#signOf(at);
    } catch {
      return undefined;
    }
  }

  #capTimer(place: Address, ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => this.stop(place), ms);
    timer.unref();
    return timer;
  }

  #end(place: Address, shown: Shown): void {
    clearInterval(shown.repeat);
    clearTimeout(shown.cap);
    shown.stopped.abort();
    this.#shown.delete(place);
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
