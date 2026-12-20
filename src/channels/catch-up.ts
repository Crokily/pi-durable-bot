export interface CatchUpRecord<P> {
  recovering: Record<string, P>;
  fallback?: P;
  ended?: string[];
}

export function readCatchUp<P>(value: Partial<CatchUpRecord<P>>): CatchUpRecord<P> {
  return { recovering: value.recovering ?? {}, ...(value.fallback !== undefined ? { fallback: value.fallback } : {}), ...(value.ended ? { ended: value.ended } : {}) };
}

export class CatchUp<P> {
  readonly #record: CatchUpRecord<P>;
  readonly #before: (a: P, b: P) => boolean;
  #round = 0;

  constructor(record: CatchUpRecord<P>, before: (a: P, b: P) => boolean) {
    this.#record = record;
    this.#before = before;
  }

  get round(): number {
    return this.#round;
  }

  missed(since: P, newest: Iterable<readonly [string, P]> = []): void {
    const record = this.#record;
    const { fallback, ended = [] } = record;
    const timed = new Set<string>();
    for (const [place, at] of newest) {
      timed.add(place);
      this.#keep(place, at);
      if (fallback !== undefined && !ended.includes(place)) this.#keep(place, fallback);
    }
    for (const place of ended) if (!timed.has(place)) this.#keep(place, since);
    record.fallback = fallback !== undefined && this.#before(fallback, since) ? fallback : since;
    this.#round++;
  }

  startOf(place: string): P | undefined {
    const { recovering, fallback, ended } = this.#record;
    return recovering[place] ?? (ended?.includes(place) ? undefined : fallback);
  }

  claim(place: string): P | undefined {
    const start = this.startOf(place);
    if (start !== undefined) this.#record.recovering[place] = start;
    return start;
  }

  done(place: string, round: number): void {
    if (round !== this.#round) return;
    const record = this.#record;
    delete record.recovering[place];
    if (record.fallback !== undefined && !record.ended?.includes(place)) (record.ended ??= []).push(place);
  }

  finished(round: number): void {
    if (round !== this.#round) return;
    delete this.#record.fallback;
    delete this.#record.ended;
  }

  #keep(place: string, at: P): void {
    const known = this.#record.recovering[place];
    if (known === undefined || this.#before(at, known)) this.#record.recovering[place] = at;
  }
}
