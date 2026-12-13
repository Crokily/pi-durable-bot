import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql, SqlExecutor, SqlValue } from "../core/sql.ts";

// One-time links: the password, desktop, login, setup and chat links, each in a table of its own, share one lifecycle.
// A link is written before it is given out, with a random token, and a time until which it works unopened. A link with
// Start (all but the password link) is bound at Start to the first browser: it gets a secret for its cookie, the table
// keeps only its SHA-256, and from then on only that browser uses the link, until its time after Start. A timer of
// this process ends the link when its time comes; a link whose time came while Pots was stopped ends at the next
// start. When a link is used or ends, the bot's wake is written in the same transaction as the change it is about,
// into the bot's timers with a request ID made from the link's ID, so a crash never loses it or sends it twice; the
// timers are told after the commit. What differs from one kind to the next stays in its own code: the password link
// has no Start, the desktop link's wake waits until the screen is set back, a login's wake until its model was tried.

/** Random bytes of a token: 144 bits, 24 base64url characters. */
const TOKEN_BYTES = 18;
const DAY_MS = 86_400_000;
/** Links are listed and kept this long after they were made, once they ended and the bot heard of them. */
export const LINK_KEEP_MS = 7 * DAY_MS;
/** A token as the URLs carry it. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export const newToken = (): string => randomBytes(TOKEN_BYTES).toString("base64url");
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/**
 * Where a link works, one scope for its whole life and for the links made from it (a setup link's login and chat):
 * local, only in this computer's browser at 127.0.0.1; lan, only at this computer's address on its local network;
 * public, only at the public address (publicUrl or the Quick Tunnel). The page server checks it the same way on every
 * route, with the Origin the page of that scope has.
 */
export type Scope = "local" | "lan" | "public";

export const scopeOf = (link: { local?: number | boolean; lan?: number | boolean }): Scope => (link.lan ? "lan" : link.local ? "local" : "public");

/** How the links wake the bot: in the transaction of the change, then the timers look again. */
export interface LinkWakes {
  /** Write a wake of the bot, due now, in this transaction; once per request ID. */
  add(tx: SqlExecutor, note: string, requestId: string): Promise<void>;
  /** The transaction committed: the timers look at their table again. */
  added(): void;
}

/**
 * Wakes for a store with no bot to wake: the note goes to say(), once per request ID, after the commit. The notes are
 * written in the transaction of the change, as a bot's wakes are, so a change that rolls back says nothing.
 */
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

/** The columns every one-time link table has. */
export interface LinkRow {
  id: number;
  token: string;
  made_for: string | null;
  created_at: number;
  /** Before Start, when the link stops working unopened; after it, when it ends. */
  expires_at: number;
  state: string;
  woken_at: number | null;
}

/** A link with Start: its browser and times. */
export interface StartedRow extends LinkRow {
  started_at: number | null;
  /** SHA-256 of the cookie of the browser that pressed Start. */
  browser: string | null;
  ended_at: number | null;
}

/** The wake at a link's end: a note and its request ID; "none" when no wake is due for it, ever; undefined for not now. */
export type Wake = { note: string; requestId: string } | "none" | undefined;

export type Refused = { ok: false; status: number; code: string; error: string };
export type Bound<Row> = { ok: true; secret: string; row: Row } | Refused;

export const refused = (status: number, code: string, error: string): Refused => ({ ok: false, status, code, error });
export const ENDED = (state: string): Refused => refused(410, state, "This link has ended.");
/** A link that lives while its bot, or Pots, stops: the page asks again, and the next answer says how things are. */
export const STOPPING: Refused = refused(503, "not-running", "The bot is stopping now; try again in a moment.");
const ELSEWHERE: Refused = refused(409, "elsewhere", "This link is open on another device.");
export const MISSING: Refused = refused(404, "missing", "This link does not work.");

export interface LinksOptions {
  readonly sql: Sql;
  /** The table, such as bot_desktop_links. */
  readonly table: string;
  /** The letter of the link IDs, such as D for D3. */
  readonly prefix: string;
  readonly wakes: LinkWakes;
  readonly clock: () => number;
  /** End the links whose time has come; the timer of a link calls it. Without it, a link only reads as expired. */
  readonly expire?: () => Promise<void>;
  /**
   * Finish what a failure or a crash left unfinished, with the same request IDs: the links whose time came, the wakes
   * not written yet. At a start, and again later when a step failed; expire by default.
   */
  readonly finish?: () => Promise<void>;
  /** Where a failed step is said; the step runs again later. */
  readonly print?: (message: string, data?: Record<string, unknown>) => void;
}

/** The pauses before a failed step runs again: longer each time, then a minute each time, until it works. For tests: change it. */
export const retryTimes = { ms: [1_000, 5_000, 30_000, 60_000] };

/** The lifecycle of one kind of one-time link, in its table. */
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

  /** Write a new link, open, before it is given out; its timer is set. */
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

  /** The link by its ID (D3) or its token, for pots page unlink. */
  async find(link: string): Promise<Row | undefined> {
    const number = new RegExp(`^${this.#options.prefix}(\\d+)$`).exec(link);
    if (number) return this.byId(Number(number[1]));
    return TOKEN_PATTERN.test(link) ? this.row(link) : undefined;
  }

  /** The links that are open or started. */
  live(): Promise<Row[]> {
    return this.#options.sql.all<Row>(`SELECT * FROM ${this.#options.table} WHERE state IN ('open', 'started')`);
  }

  /** The live links whose time has come. */
  due(): Promise<Row[]> {
    return this.#options.sql.all<Row>(`SELECT * FROM ${this.#options.table} WHERE state IN ('open', 'started') AND expires_at <= ?`, this.now());
  }

  /** A row's state now: a live link past its time counts as expired, before its timer has run. */
  state(row: Row): string {
    return (row.state === "open" || row.state === "started") && row.expires_at <= this.now() ? "expired" : row.state;
  }

  /** Whether the browser with this cookie secret pressed Start. */
  mine(row: Row & { browser: string | null }, secret: string | undefined): boolean {
    if (!row.browser || !secret) return false;
    const given = Buffer.from(hash(secret), "hex");
    const kept = Buffer.from(row.browser, "hex");
    return given.length === kept.length && timingSafeEqual(given, kept);
  }

  /**
   * Start, for a link of this kind: the first browser to press it keeps the link and gets a new secret for its cookie;
   * the same browser may press it again (the page reloaded) and keeps its secret. until: the link's new end. set: more
   * columns written at the binding. Before the binding, the caller has checked what it needs; a link that ended
   * meanwhile, or that another browser bound a moment before, is refused here.
   */
  async bind(row: Row & StartedRow, secret: string | undefined, until: (row: Row, now: number) => number, set: Record<string, SqlValue> = {}): Promise<Bound<Row>> {
    const state = this.state(row);
    if (state === "started") return this.mine(row, secret) ? { ok: true, secret: secret!, row } : ELSEWHERE;
    if (state !== "open") return ENDED(state);
    const fresh = randomBytes(32).toString("base64url");
    const now = this.now();
    const names = Object.keys(set);
    const bound = await this.#options.sql.transaction(async (tx) => {
      const current = (await this.byId(row.id, tx)) as (Row & StartedRow) | undefined;
      // The same browser pressed Start twice at once: the first one bound it.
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
      // Another browser was a moment faster, or the link ended meanwhile.
      if (bound && this.state(bound) === "started") return this.mine(bound, secret) ? { ok: true, secret: secret!, row: bound } : ELSEWHERE;
      return ENDED(bound ? this.state(bound) : "missing");
    }
    this.arm(row.id, bound.expires_at);
    return { ok: true, secret: fresh, row: bound };
  }

  /**
   * The person acted on a started link: it works until this time now, as a link that ends a while after the last action.
   * In one transaction with the check that the link still lives, has not reached its time, and is this browser's: false
   * when it is not, and nothing changes.
   */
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

  /**
   * End a live link: its new state goes into the table, with more columns from change, in one transaction; in the same
   * one, the bot's wake, when wake gives one, or woken_at alone when it says that none is due. The ended row, or undefined when the link was not live.
   */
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
      // Expiry looks at the deadline again here: an action may have renewed the link since it was found due.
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

  /** The bot's wake about this link, and woken_at, in this transaction. Call woke() after the commit. */
  async wakeIn(tx: SqlExecutor, row: { id: number }, note: string, requestId: string): Promise<void> {
    await this.#options.wakes.add(tx, note, requestId);
    await tx.run(`UPDATE ${this.#options.table} SET woken_at = ? WHERE id = ?`, this.now(), row.id);
  }

  /** A wake written with wakeIn, or by the caller with wakes.add, committed: the timers look again. */
  woke(): void {
    this.#options.wakes.added();
  }

  /** A wake about the link that changes nothing of it, such as "Pots could not reach the desktop", once per request ID. */
  async wakeNow(note: string, requestId: string): Promise<void> {
    await this.#options.sql.transaction((tx) => this.#options.wakes.add(tx, note, requestId));
    this.#options.wakes.added();
  }

  /** Run expire when the link's time comes. */
  arm(id: number, expiresAt: number): void {
    const expire = this.#options.expire;
    if (this.#stopped || !expire) return;
    clearTimeout(this.#timers.get(id));
    this.#timers.set(
      id,
      setTimeout(() => void expire().catch((error: unknown) => this.later(error)), Math.max(0, expiresAt - this.now()) + 50).unref(),
    );
  }

  /**
   * A step failed (a wake not written, an end that failed): finish runs again after a pause, longer each time and at
   * most a minute, until it works or the links stop. A restart is another way the same work gets done.
   */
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

  /** After a start: set the timers of the live links, and end those whose time came while Pots was stopped. */
  async resume(): Promise<void> {
    for (const row of await this.live()) this.arm(row.id, row.expires_at);
    await (this.#options.finish ?? this.#options.expire)?.();
  }

  /** Forget the links made LINK_KEEP_MS ago that match where (SQL): those that ended and whose wakes are set. */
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
