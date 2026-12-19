import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql, SqlExecutor, SqlValue } from "../core/sql.ts";

const TOKEN_BYTES = 18;
const DAY_MS = 86_400_000;
export const LINK_KEEP_MS = 7 * DAY_MS;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export const newToken = (): string => randomBytes(TOKEN_BYTES).toString("base64url");
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

export type Scope = "local" | "lan" | "public";

export const scopeOf = (link: { local?: number | boolean; lan?: number | boolean }): Scope => (link.lan ? "lan" : link.local ? "local" : "public");

export interface LinkWakes {
  add(tx: SqlExecutor, note: string, requestId: string): Promise<void>;
  added(): void;
}

export function sayWakes(sql: Sql, say: (note: string) => void): LinkWakes {
  let saying = Promise.resolve();
  return {
    add: async (tx, note, requestId) => {
      await tx.exec("CREATE TABLE IF NOT EXISTS link_news (request_id TEXT PRIMARY KEY, note TEXT NOT NULL, said INTEGER NOT NULL DEFAULT 0)");
      await tx.run("INSERT OR IGNORE INTO link_news (request_id, note) VALUES (?, ?)", requestId, note);
    },
    added: () => {
      saying = saying
        .then(async () => {
          const news = await sql.all<{ request_id: string; note: string }>("SELECT request_id, note FROM link_news WHERE said = 0 ORDER BY rowid");
          for (const each of news) {
            await sql.run("UPDATE link_news SET said = 1 WHERE request_id = ?", each.request_id);
            say(each.note);
          }
        })
        .catch(() => {});
    },
  };
}

export interface LinkRow {
  id: number;
  token: string;
  made_for: string | null;
  created_at: number;
  expires_at: number;
  state: string;
  woken_at: number | null;
}

export interface StartedRow extends LinkRow {
  started_at: number | null;
  browser: string | null;
  ended_at: number | null;
}

export type Wake = { note: string; requestId: string } | "none" | undefined;

export type Refused = { ok: false; status: number; code: string; error: string };
export type Bound<Row> = { ok: true; secret: string; row: Row } | Refused;

export const refused = (status: number, code: string, error: string): Refused => ({ ok: false, status, code, error });
export const ENDED = (state: string): Refused => refused(410, state, "This link has ended.");
export const STOPPING: Refused = refused(503, "not-running", "The bot is stopping now; try again in a moment.");
const ELSEWHERE: Refused = refused(409, "elsewhere", "This link is open on another device.");
export const MISSING: Refused = refused(404, "missing", "This link does not work.");

export interface LinksOptions {
  readonly sql: Sql;
  readonly table: string;
  readonly prefix: string;
  readonly wakes: LinkWakes;
  readonly clock: () => number;
  readonly expire?: () => Promise<void>;
  readonly finish?: () => Promise<void>;
  readonly print?: (message: string, data?: Record<string, unknown>) => void;
}

export const retryTimes = { ms: [1_000, 5_000, 30_000, 60_000] };

export class Links<Row extends LinkRow> {
  readonly #options: LinksOptions;
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #retry: { timer?: ReturnType<typeof setTimeout>; running: boolean; again: boolean; tries: number } = { running: false, again: false, tries: 0 };
  #stopped = false;

  constructor(options: LinksOptions) {
    this.#options = options;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  id(row: { id: number }): string {
    return `${this.#options.prefix}${row.id}`;
  }

  now(): number {
    return this.#options.clock();
  }

  async make(columns: Record<string, SqlValue>, expiresAt: number): Promise<{ id: number; link: string; token: string; expiresAt: number }> {
    const token = newToken();
    const names = Object.keys(columns);
    const id = await this.#options.sql.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO ${this.#options.table} (token, created_at, expires_at, state${names.map((name) => `, ${name}`).join("")}) VALUES (?, ?, ?, 'open'${names.map(() => ", ?").join("")})`,
        token,
        this.now(),
        expiresAt,
        ...names.map((name) => columns[name]!),
      );
      return (await tx.get<{ id: number }>("SELECT last_insert_rowid() AS id"))!.id;
    });
    this.arm(id, expiresAt);
    return { id, link: this.id({ id }), token, expiresAt };
  }

  row(token: string): Promise<Row | undefined> {
    return this.#options.sql.get<Row>(`SELECT * FROM ${this.#options.table} WHERE token = ?`, token);
  }

  byId(id: number, tx: SqlExecutor = this.#options.sql): Promise<Row | undefined> {
    return tx.get<Row>(`SELECT * FROM ${this.#options.table} WHERE id = ?`, id);
  }

  async find(link: string): Promise<Row | undefined> {
    const number = new RegExp(`^${this.#options.prefix}(\\d+)$`).exec(link);
    if (number) return this.byId(Number(number[1]));
    return TOKEN_PATTERN.test(link) ? this.row(link) : undefined;
  }

  live(): Promise<Row[]> {
    return this.#options.sql.all<Row>(`SELECT * FROM ${this.#options.table} WHERE state IN ('open', 'started')`);
  }

  due(): Promise<Row[]> {
    return this.#options.sql.all<Row>(`SELECT * FROM ${this.#options.table} WHERE state IN ('open', 'started') AND expires_at <= ?`, this.now());
  }

  state(row: Row): string {
    return (row.state === "open" || row.state === "started") && row.expires_at <= this.now() ? "expired" : row.state;
  }

  mine(row: Row & { browser: string | null }, secret: string | undefined): boolean {
    if (!row.browser || !secret) return false;
    const given = Buffer.from(hash(secret), "hex");
    const kept = Buffer.from(row.browser, "hex");
    return given.length === kept.length && timingSafeEqual(given, kept);
  }

  async bind(row: Row & StartedRow, secret: string | undefined, until: (row: Row, now: number) => number, set: Record<string, SqlValue> = {}): Promise<Bound<Row>> {
    const state = this.state(row);
    if (state === "started") return this.mine(row, secret) ? { ok: true, secret: secret!, row } : ELSEWHERE;
    if (state !== "open") return ENDED(state);
    const fresh = randomBytes(32).toString("base64url");
    const now = this.now();
    const names = Object.keys(set);
    const bound = await this.#options.sql.transaction(async (tx) => {
      const current = (await this.byId(row.id, tx)) as (Row & StartedRow) | undefined;
      if (!current || this.state(current) !== "open") return current;
      await tx.run(
        `UPDATE ${this.#options.table} SET state = 'started', started_at = ?, browser = ?, expires_at = ?${names.map((name) => `, ${name} = ?`).join("")} WHERE id = ?`,
        now,
        hash(fresh),
        until(current, now),
        ...names.map((name) => set[name]!),
        row.id,
      );
      return (await this.byId(row.id, tx)) as Row & StartedRow;
    });
    if (!bound || bound.browser !== hash(fresh)) {
      if (bound && this.state(bound) === "started") return this.mine(bound, secret) ? { ok: true, secret: secret!, row: bound } : ELSEWHERE;
      return ENDED(bound ? this.state(bound) : "missing");
    }
    this.arm(row.id, bound.expires_at);
    return { ok: true, secret: fresh, row: bound };
  }

  async touch(row: { id: number; browser: string | null }, until: number): Promise<boolean> {
    const now = this.now();
    const current = await this.#options.sql.transaction(async (tx) => {
      const current = (await this.byId(row.id, tx)) as (Row & { browser: string | null }) | undefined;
      if (!current || current.state !== "started" || current.expires_at <= now || current.browser !== row.browser) return undefined;
      if (current.expires_at < until) await tx.run(`UPDATE ${this.#options.table} SET expires_at = ? WHERE id = ?`, until, row.id);
      return current;
    });
    if (!current) return false;
    this.arm(row.id, Math.max(current.expires_at, until));
    return true;
  }

  async end(
    id: number,
    state: string,
    change: Record<string, SqlValue> = {},
    wake?: (row: Row, tx: SqlExecutor) => Promise<Wake> | Wake,
  ): Promise<Row | undefined> {
    const names = Object.keys(change);
    const now = this.now();
    let woke = false;
    let renewed: number | undefined;
    const ended = await this.#options.sql.transaction(async (tx) => {
      renewed = undefined;
      woke = false;
      const row = await this.byId(id, tx);
      if (!row || (row.state !== "open" && row.state !== "started")) return undefined;
      if (state === "expired" && row.expires_at > now) {
        renewed = row.expires_at;
        return undefined;
      }
      const hasEnded = "ended_at" in row;
      await tx.run(
        `UPDATE ${this.#options.table} SET state = ?${hasEnded ? ", ended_at = ?" : ""}${names.map((name) => `, ${name} = ?`).join("")} WHERE id = ?`,
        state,
        ...(hasEnded ? [now] : []),
        ...names.map((name) => change[name]!),
        id,
      );
      const after = { ...row, state, ...(hasEnded ? { ended_at: now } : {}), ...change } as Row;
      const due = await wake?.(after, tx);
      if (!due) return after;
      if (due === "none") {
        await tx.run(`UPDATE ${this.#options.table} SET woken_at = ? WHERE id = ?`, this.now(), id);
        return { ...after, woken_at: this.now() };
      }
      await this.wakeIn(tx, after, due.note, due.requestId);
      woke = true;
      return { ...after, woken_at: this.now() };
    });
    if (renewed !== undefined) this.arm(id, renewed);
    else this.disarm(id);
    if (woke) this.#options.wakes.added();
    return ended;
  }

  async wakeIn(tx: SqlExecutor, row: { id: number }, note: string, requestId: string): Promise<void> {
    await this.#options.wakes.add(tx, note, requestId);
    await tx.run(`UPDATE ${this.#options.table} SET woken_at = ? WHERE id = ?`, this.now(), row.id);
  }

  woke(): void {
    this.#options.wakes.added();
  }

  async wakeNow(note: string, requestId: string): Promise<void> {
    await this.#options.sql.transaction((tx) => this.#options.wakes.add(tx, note, requestId));
    this.#options.wakes.added();
  }

  arm(id: number, expiresAt: number): void {
    const expire = this.#options.expire;
    if (this.#stopped || !expire) return;
    clearTimeout(this.#timers.get(id));
    this.#timers.set(
      id,
      setTimeout(() => void expire().catch((error: unknown) => this.later(error)), Math.max(0, expiresAt - this.now()) + 50).unref(),
    );
  }

  later(error?: unknown): void {
    const finish = this.#options.finish ?? this.#options.expire;
    if (error !== undefined) this.#options.print?.("a page link's step failed; Pots tries again", { table: this.#options.table, error: error instanceof Error ? error.message : String(error) });
    const retry = this.#retry;
    if (this.#stopped || !finish) return;
    if (retry.running) {
      retry.again = true;
      return;
    }
    if (retry.timer) return;
    const ms = retryTimes.ms[Math.min(retry.tries, retryTimes.ms.length - 1)]!;
    retry.tries += 1;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      retry.running = true;
      retry.again = false;
      void finish()
        .catch((error: unknown) => {
          this.#options.print?.("a page link's step failed; Pots tries again", { table: this.#options.table, error: error instanceof Error ? error.message : String(error) });
          retry.again = true;
        })
        .finally(() => {
          retry.running = false;
          if (retry.again) this.later();
          else retry.tries = 0;
        });
    }, ms).unref();
  }

  disarm(id: number): void {
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
  }

  async resume(): Promise<void> {
    for (const row of await this.live()) this.arm(row.id, row.expires_at);
    await (this.#options.finish ?? this.#options.expire)?.();
  }

  async forget(where: string, ...params: SqlValue[]): Promise<void> {
    await this.#options.sql.run(
      `DELETE FROM ${this.#options.table} WHERE created_at < ? AND (${where})`,
      this.now() - LINK_KEEP_MS,
      ...params,
    );
  }

  stop(): void {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    clearTimeout(this.#retry.timer);
    this.#retry.timer = undefined;
  }
}
