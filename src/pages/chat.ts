import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { botPaths } from "../bot/definition.ts";
import { type StatusFacts, statusFacts } from "../bot/status-facts.ts";
import { type DmLine, TerminalDm } from "../channels/terminal/dm.ts";
import { terminalDir } from "../channels/terminal/index.ts";
import { safeReason } from "../core/safe-reason.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import { MAX_FILE_BYTES } from "../gateway/files.ts";
import { ENDED, STOPPING, type LinkWakes, LINK_KEEP_MS, Links, MISSING, refused, type Refused, type Scope, scopeOf, type StartedRow } from "./links.ts";

// The chat links of a bot (/c/<token>/), in its bot.sqlite beside the login and desktop links: the chat page, a second
// client of the bot's terminal DM, beside pots chat. The page reads and writes the DM through TerminalDm, the terminal
// channel's own client, in the folder that channel uses, and never learns its file format; the bot sees the same
// channel and the same person as in pots chat. The table keeps only the link's facts and the page's uploads; the
// conversation is the DM's. The link ends 24 hours after the person's last action, at Done, or by pots page unlink.
// Nothing here decides that the setup is done. While the bot does not run, StoppedChats shows its chat links' pages
// that it does not run, from its own bot.sqlite, read only.

/** A chat link that nobody started stops working after this long. */
export const CHAT_UNOPENED_MS = 3_600_000;
/** A started chat link ends this long after the person's last action. */
export const CHAT_IDLE_MS = 24 * 3_600_000;
/** The name of the cookie that binds a chat link to the browser that pressed Start. */
export const CHAT_COOKIE = "pots_chat";
/** How long a page's question for news waits, and how often it looks. For tests: change them. */
export const chatTimes = { waitMs: 20_000, lookMs: 250 };
/** The messages the first state gives, at most: the end of the DM. */
const FIRST_LINES = 200;
/** What one message of the page may have; the page's composer gets the same limits. */
export const CHAT_LIMITS = { text: 20_000, files: 10, fileBytes: MAX_FILE_BYTES } as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_chat_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  made_for TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER,
  browser TEXT,
  ended_at INTEGER,
  woken_at INTEGER,
  handoff TEXT,
  local INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bot_chat_files (
  id TEXT PRIMARY KEY,
  link_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

type Stored = "open" | "started" | "done" | "expired" | "revoked";

interface ChatRow extends StartedRow {
  state: Stored;
  /** SHA-256 of the one-time hand-off code of a link the setup page made: only that page can press its Start. */
  handoff: string | null;
  /** 1: the link is opened on this computer, at 127.0.0.1. */
  local: number;
  /** 1: the link is opened over the local network, at this computer's LAN address. */
  lan: number;
}

export interface ChatView {
  readonly id: string;
  readonly state: Stored | "expired";
  readonly mine: boolean;
  readonly expiresAt: number;
  readonly startedAt: number | null;
  /** The setup page made it: it starts with the hand-off code, with no button. */
  readonly handoff: boolean;
  readonly local: boolean;
  readonly lan: boolean;
}

/** A line of the DM as the page shows it: the DM's facts, with where a request's secrets go. */
type ChatLine = Omit<DmLine, "files" | "secret"> & {
  files?: { name: string; type: string }[];
  secret?: { file: string; path: string; keys: string[] };
};

/** A request for secrets that no line answers yet. */
interface SecretAsk {
  message: string;
  text: string;
  at: number;
  file: string;
  path: string;
  keys: string[];
}

export interface ChatState {
  cursor: string;
  lines: ChatLine[];
  open: SecretAsk[];
  status: StatusFacts;
  /** This computer's clock when the state was read, so that a page measures the bot's work with it. */
  now: number;
  expires: number;
}

type Answer<T> = ({ ok: true } & T) | Refused;

export interface ChatOptions {
  readonly sql: Sql;
  /** The bot's folder. */
  readonly dir: string;
  readonly secretsDir: string;
  readonly wakes: LinkWakes;
  readonly print: Print;
  readonly clock?: () => number;
  /** The bot's status, as facts. */
  readonly status?: () => Promise<StatusFacts>;
  /** The folder of the bot's terminal channel now, from its bot.json; undefined when it has none. Default: the terminal folder in the bot folder. */
  readonly terminal?: () => string | undefined;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
// A status change between polls matters too. Compare with what the page last saw, even if no line arrived.
const cursor = (dm: string, status: StatusFacts) => `${dm}.${hash(JSON.stringify(status)).slice(0, 16)}`;
/** The DM's own cursor in a cursor of the page. */
const dmCursor = (after: string) => after.slice(0, after.lastIndexOf("."));
const NOT_RUNNING: StatusFacts = { running: false, channels: [] };
const NO_TERMINAL = (): Refused => refused(409, "no-terminal", "The bot has no terminal channel now, which this chat is.");

/** A DM line for the page. */
function pageLine(line: DmLine, secretsDir: string): ChatLine {
  const { files, secret, ...rest } = line;
  return {
    ...rest,
    ...(files?.length ? { files: files.map((file) => ({ name: file.name ?? "file", type: file.type ?? "application/octet-stream" })) } : {}),
    ...(secret ? { secret: { file: secret.file, path: join(secretsDir, secret.file), keys: [...secret.keys] } } : {}),
  };
}

/** What the page shows of a DM: its new lines after a cursor (its last messages without one) and the requests open. */
function dmState(dm: TerminalDm, after: string | undefined, secretsDir: string): { cursor: string; lines: ChatLine[]; open: SecretAsk[] } {
  const read = after === undefined ? dm.history(FIRST_LINES) : dm.read(dmCursor(after));
  const open = dm.openRequests().map((line) => ({ message: line.id, text: line.text ?? "", at: line.at, file: line.secret!.file, path: join(secretsDir, line.secret!.file), keys: [...line.secret!.keys] }));
  return { cursor: read.cursor, lines: read.lines.map((line) => pageLine(line, secretsDir)), open };
}

/** Wait until wake() is called, the signal aborts, or ms pass. */
function pause(ms: number, waiters: Set<() => void>, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export class BotChats {
  readonly #options: ChatOptions;
  readonly #sql: Sql;
  readonly #clock: () => number;
  readonly #links: Links<ChatRow>;
  #dm: TerminalDm | undefined;
  /** The page's questions for news that wait now, by link: a link that ends answers them at once. */
  readonly #waiters = new Map<number, Set<() => void>>();
  /** One send at a time per link, so a retry that comes while the first one writes finds its line. */
  readonly #sending = new Map<number, Promise<unknown>>();
  #stopped = false;

  private constructor(options: ChatOptions) {
    this.#options = options;
    this.#sql = options.sql;
    this.#clock = options.clock ?? Date.now;
    this.#links = new Links<ChatRow>({ sql: options.sql, table: "bot_chat_links", prefix: "C", wakes: options.wakes, clock: this.#clock, expire: () => this.checkExpiry() });
  }

  static async open(options: ChatOptions): Promise<BotChats> {
    await options.sql.exec(SCHEMA);
    await addMissingColumns(options.sql, [
      ["bot_chat_links", "lan", "INTEGER NOT NULL DEFAULT 0"],
      // The message an upload went with: an upload no message names is removed when its link ends.
      ["bot_chat_files", "line_id", "TEXT"],
    ]);
    return new BotChats(options);
  }

  /** The DM of the bot's terminal channel, in the folder it uses now; undefined when the bot has none. */
  #terminal(): TerminalDm | undefined {
    const dir = this.#options.terminal ? this.#options.terminal() : terminalDir(this.#options.dir);
    if (dir === undefined) return undefined;
    if (this.#dm?.dir !== dir) this.#dm = new TerminalDm(dir);
    return this.#dm;
  }

  /**
   * A chat link, written before it is given out. handoff: for the setup page that made the bot, a one-time code with
   * which that page, and only it, presses Start at once. A bot without a terminal channel has no chat to link to.
   */
  async create(input: { person?: string; handoff?: boolean; local?: boolean; lan?: boolean } = {}): Promise<{ id: string; token: string; expiresAt: number; handoff?: string }> {
    if (!this.#terminal()) throw new Error('the bot has no terminal channel, which the chat page shows; add {"id": "terminal", "type": "terminal"} to "channels" in its bot.json');
    const person = input.person?.trim() || null;
    if (person && (person.length > 200 || /[\u0000-\u001f\u007f]/.test(person))) throw new Error("bad --for: a person's address, on one line");
    const code = input.handoff ? randomBytes(18).toString("base64url") : undefined;
    const made = await this.#links.make({ made_for: person, handoff: code ? hash(code) : null, local: input.local ? 1 : 0, lan: input.lan ? 1 : 0 }, this.#clock() + CHAT_UNOPENED_MS);
    this.#options.print("chat link made", { link: made.link });
    return { id: made.link, token: made.token, expiresAt: made.expiresAt, ...(code ? { handoff: code } : {}) };
  }

  #view(row: ChatRow, secret?: string): ChatView {
    return { id: this.#links.id(row), state: this.#links.state(row) as Stored, mine: this.#links.mine(row, secret), expiresAt: row.expires_at, startedAt: row.started_at, handoff: row.handoff !== null, local: row.local === 1, lan: row.lan === 1 };
  }

  async view(token: string, secret?: string): Promise<ChatView | undefined> {
    const row = await this.#links.row(token);
    if (!row) return undefined;
    if (this.#links.state(row) !== row.state) await this.checkExpiry();
    return this.#view(row, secret);
  }

/** Start: the first browser keeps the link. A link the setup page made takes its hand-off code, once. */
  async start(token: string, secret: string | undefined, handoff?: string): Promise<Answer<{ secret: string; view: ChatView }>> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    if (this.#links.state(row) === "open" && row.handoff !== null && (typeof handoff !== "string" || hash(handoff) !== row.handoff)) {
      return refused(403, "elsewhere", "This link opens from the setup page that made it.");
    }
    const bound = await this.#links.bind(row, secret, (_, now) => now + CHAT_IDLE_MS, { handoff: null });
    if (!bound.ok) return bound;
    if (bound.secret !== secret) this.#options.print("chat page started", { link: this.#links.id(row) });
    return { ok: true, secret: bound.secret, view: this.#view(bound.row, bound.secret) };
  }

  /** A started link of this browser. act: the person acted, so its end moves to 24 hours from now. */
  async #own(token: string, secret: string | undefined, act: boolean): Promise<ChatRow | Refused> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    if (!this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
    if (this.#stopped && this.#links.state(row) === "started") return STOPPING;
    if (this.#links.state(row) !== "started") return ENDED(this.#links.state(row));
    if (!act) return row;
    const until = this.#clock() + CHAT_IDLE_MS;
    // The link ended or reached its time since it was read: the action is refused, as on a link that ended.
    if (!(await this.#links.touch(row, until))) return ENDED(this.#links.state((await this.#links.byId(row.id)) ?? row));
    return { ...row, expires_at: Math.max(row.expires_at, until) };
  }

  /** Whether this browser may use the link now: asked before an upload's bytes are read. */
  async may(token: string, secret: string | undefined): Promise<Answer<object>> {
    const own = await this.#own(token, secret, false);
    return "ok" in own ? own : { ok: true };
  }

  async #status(): Promise<StatusFacts> {
    return (await this.#options.status?.().catch(() => undefined)) ?? NOT_RUNNING;
  }

  /**
   * The DM for the page. after: the cursor of the last answer; the answer waits, up to chatTimes.waitMs, until the DM
   * has a new line or the bot's status changed. Without it, the last messages of the DM. The link is looked at again
   * after the wait, before anything is read: a link that ended meanwhile gives nothing, and its end answers at once.
   * signal: the page went away, so there is nothing to wait for.
   */
  async state(token: string, secret: string | undefined, after?: string, signal?: AbortSignal): Promise<Answer<ChatState>> {
    const own = await this.#own(token, secret, false);
    if ("ok" in own) return own;
    let dm = this.#terminal();
    if (!dm) return NO_TERMINAL();
    let status = await this.#status();
    if (after !== undefined) {
      const deadline = Date.now() + chatTimes.waitMs;
      const waiters = this.#waiters.get(own.id) ?? new Set();
      this.#waiters.set(own.id, waiters);
      try {
        while (!this.#stopped && !signal?.aborted && cursor(dmCursor(after), status) === after && !dm.changedSince(dmCursor(after)) && Date.now() < deadline) {
          await pause(chatTimes.lookMs, waiters, signal);
          const row = await this.#links.byId(own.id);
          if (!row || this.#links.state(row) !== "started") break;
          status = await this.#status();
        }
      } finally {
        if (waiters.size === 0) this.#waiters.delete(own.id);
      }
      const again = await this.#own(token, secret, false);
      if ("ok" in again) return again;
      dm = this.#terminal();
      if (!dm) return NO_TERMINAL();
    }
    const read = dmState(dm, after, this.#options.secretsDir);
    const row = (await this.#links.byId(own.id)) ?? own;
    return { ok: true, cursor: cursor(read.cursor, status), lines: read.lines, open: read.open, status, now: this.#clock(), expires: row.expires_at };
  }

  /** The person's message into the DM, once per the page's send ID; it waits there while the bot does not run. */
  async send(token: string, secret: string | undefined, input: { id: unknown; text: unknown; files?: unknown }): Promise<Answer<{ message: string }>> {
    const own = await this.#own(token, secret, true);
    if ("ok" in own) return own;
    if (typeof input.id !== "string" || input.id.length === 0 || input.id.length > 128) return refused(400, "invalid", '"id" must be the page\'s ID of the message, 1 to 128 characters, the same on a retry.');
    const text = typeof input.text === "string" ? input.text : "";
    if (text.length > CHAT_LIMITS.text) return refused(400, "invalid", `The message is longer than ${CHAT_LIMITS.text} characters.`);
    const ids = input.files === undefined ? [] : input.files;
    if (!Array.isArray(ids) || ids.length > CHAT_LIMITS.files || ids.some((id) => typeof id !== "string")) return refused(400, "invalid", `"files" must be up to ${CHAT_LIMITS.files} IDs of uploads.`);
    if (!text.trim() && ids.length === 0) return refused(400, "invalid", "The message is empty.");
    const dm = this.#terminal();
    if (!dm) return NO_TERMINAL();
    // The line's ID comes from the link and the send ID: a retry finds the line in the DM, also after a crash, and
    // one send at a time per link, so a retry while the first one writes waits for it.
    const lineId = `m-${hash(`${own.id}:${input.id}`).slice(0, 24)}`;
    const before = this.#sending.get(own.id) ?? Promise.resolve();
    const run = before.then(async (): Promise<Answer<{ message: string }>> => {
      if (dm.has(lineId)) return { ok: true, message: lineId };
      const files: { id: string; name: string; type: string; url: string }[] = [];
      for (const id of ids as string[]) {
        const file = await this.#sql.get<{ id: string; name: string; type: string; url: string }>("SELECT id, name, type, url FROM bot_chat_files WHERE id = ? AND link_id = ?", id, own.id);
        if (!file) return refused(400, "invalid", `There is no upload ${JSON.stringify(id)} of this page.`);
        files.push(file);
      }
      // The uploads are named for this line first: an upload whose line is not in the DM counts as not sent.
      for (const file of files) await this.#sql.run("UPDATE bot_chat_files SET line_id = ? WHERE id = ?", lineId, file.id);
      dm.say(text, { id: lineId, files: files.map(({ name, type, url }) => ({ name, type, url })) });
      return { ok: true, message: lineId };
    });
    const settled = run.then(
      () => {},
      () => {},
    );
    this.#sending.set(own.id, settled);
    try {
      return await run;
    } finally {
      if (this.#sending.get(own.id) === settled) this.#sending.delete(own.id);
    }
  }

  /** A file for a message: kept in the terminal folder for the bot, never served back to a page. */
  async upload(token: string, secret: string | undefined, name: string, type: string, bytes: Uint8Array): Promise<Answer<{ file: { id: string; name: string; type: string; size: number } }>> {
    const own = await this.#own(token, secret, true);
    if ("ok" in own) return own;
    const dm = this.#terminal();
    if (!dm) return NO_TERMINAL();
    const saved = dm.saveFile(name, type.slice(0, 200), bytes);
    const id = `f-${randomBytes(12).toString("hex")}`;
    await this.#sql.run("INSERT INTO bot_chat_files (id, link_id, name, type, url, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, own.id, saved.name ?? "file", saved.type ?? "application/octet-stream", saved.url ?? "", saved.size, this.#clock());
    return { ok: true, file: { id, name: saved.name ?? "file", type: saved.type ?? "application/octet-stream", size: saved.size } };
  }

  /** The answer to one request for secrets: the values go only to its file in the secrets folder. */
  async secret(token: string, secret: string | undefined, input: { message: unknown; values: unknown }): Promise<Answer<{ saved: string[]; skipped: string[] }>> {
    const own = await this.#own(token, secret, true);
    if ("ok" in own) return own;
    if (typeof input.message !== "string") return refused(400, "invalid", '"message" must be the ID of the request.');
    const values = input.values;
    if (typeof values !== "object" || values === null || Array.isArray(values) || Object.values(values).some((value) => typeof value !== "string")) {
      return refused(400, "invalid", '"values" must be an object of keys and their values.');
    }
    const dm = this.#terminal();
    if (!dm) return NO_TERMINAL();
    let answer: ReturnType<TerminalDm["answerSecret"]>;
    try {
      answer = dm.answerSecret(input.message, values as Record<string, string>, "the chat page", this.#options.secretsDir);
    } catch (error) {
      return refused(400, "invalid", error instanceof Error ? error.message : String(error));
    }
    if (answer === "missing") return refused(400, "invalid", "There is no such request.");
    if (answer === "answered") return refused(409, "ended", "This request was answered already.");
    this.#options.print("chat page answered a request for secrets", { link: this.#links.id(own), saved: answer.saved, skipped: answer.skipped });
    return { ok: true, saved: answer.saved, skipped: answer.skipped };
  }

  /** The person is done: the link ends. */
  async done(token: string, secret: string | undefined): Promise<Answer<object>> {
    const own = await this.#own(token, secret, false);
    if ("ok" in own) return own;
    await this.#end(own.id, "done");
    return { ok: true };
  }

  async #end(id: number, state: "done" | "expired" | "revoked"): Promise<ChatRow | undefined> {
    // The conversation tells the bot what it needs: no wake for the link's end.
    const ended = await this.#links.end(id, state, {}, () => "none");
    if (ended) this.#options.print("chat link ended", { link: this.#links.id(ended), state });
    // The page's questions for news that wait end now, with nothing.
    for (const wake of [...(this.#waiters.get(id) ?? [])]) wake();
    await this.#removeUnsent(id).catch((error: unknown) => this.#options.print("chat uploads not removed", { link: `C${id}`, error: String(error) }));
    return ended;
  }

  /** Remove the uploads of an ended link that no message in the DM names: the page took them, but they were not sent. */
  async #removeUnsent(link: number): Promise<void> {
    const dm = this.#terminal();
    if (!dm) return;
    for (const file of await this.#sql.all<{ id: string; url: string; line_id: string | null }>("SELECT id, url, line_id FROM bot_chat_files WHERE link_id = ?", link)) {
      if (file.line_id !== null && dm.has(file.line_id)) continue;
      dm.removeFile(file.url);
      await this.#sql.run("DELETE FROM bot_chat_files WHERE id = ?", file.id);
    }
  }

  async checkExpiry(): Promise<void> {
    for (const row of await this.#links.due()) await this.#end(row.id, "expired");
  }

  /** pots page unlink: by the link's ID (C2) or its token. */
  async revoke(link: string): Promise<string | undefined> {
    const row = await this.#links.find(link);
    if (!row) return undefined;
    if (row.state === "open" || row.state === "started") await this.#end(row.id, "revoked");
    return this.#links.id(row);
  }

  async list(): Promise<{ link: string; token: string; scope: Scope; for: string | null; created: number; expires: number; state: Stored; started: number | null; ended: number | null }[]> {
    const rows = await this.#sql.all<ChatRow>("SELECT * FROM bot_chat_links WHERE state != 'revoked' ORDER BY id");
    return rows.map((row) => ({ link: this.#links.id(row), token: row.token, scope: scopeOf(row), for: row.made_for, created: row.created_at, expires: row.expires_at, state: this.#links.state(row) as Stored, started: row.started_at, ended: row.ended_at }));
  }

  async resume(): Promise<void> {
    await this.#links.resume();
    // An answer to a request for secrets that a crash cut off.
    this.#terminal()?.recover();
  }

  /** Whether a link over the local network is live. */
  async lanLive(): Promise<boolean> {
    return (await this.#links.live()).some((row) => row.lan === 1 && this.#links.state(row) !== "expired");
  }

  /**
   * Remove the unsent uploads of links that ended (a stop or a crash may have come before their end removed them), and
   * forget the links that ended a week ago, with the records of their uploads.
   */
  async cleanup(): Promise<void> {
    for (const { link_id } of await this.#sql.all<{ link_id: number }>("SELECT DISTINCT link_id FROM bot_chat_files WHERE link_id IN (SELECT id FROM bot_chat_links WHERE state NOT IN ('open', 'started'))")) {
      await this.#removeUnsent(link_id);
    }
    const before = this.#clock() - LINK_KEEP_MS;
    await this.#sql.run("DELETE FROM bot_chat_files WHERE link_id IN (SELECT id FROM bot_chat_links WHERE created_at < ? AND state NOT IN ('open', 'started'))", before);
    await this.#links.forget("state NOT IN ('open', 'started')");
  }

  stop(): void {
    this.#stopped = true;
    this.#links.stop();
    for (const waiters of this.#waiters.values()) for (const wake of [...waiters]) wake();
  }
}


/** A chat link of a bot that does not run now, as StoppedChats finds it. */
export interface StoppedChat {
  readonly bot: string;
  readonly name: string;
  readonly view: ChatView;
}

/**
 * The chat links of the bots that do not run now. A bot's links are its own, in its bot.sqlite, which only the bot
 * writes; while it does not run, this reads them, read only, so that its chat page says it does not run (and why, from
 * its bot.json.error) and still shows the conversation, until it runs again. Nothing is written for such a link: no
 * Start, no message, no answer, so a page never says something waits that was not written.
 */
export class StoppedChats {
  readonly #botsDir: string;
  readonly #running: (id: string) => boolean;
  readonly #secretsDir: string;
  readonly #clock: () => number;
  /** The bot of a token found, so the next request reads one database, not all. */
  readonly #owners = new Map<string, string>();
  readonly #dms = new Map<string, TerminalDm>();

  constructor(options: { botsDir: string; secretsDir: string; running: (id: string) => boolean; clock?: () => number }) {
    this.#botsDir = options.botsDir;
    this.#running = options.running;
    this.#secretsDir = options.secretsDir;
    this.#clock = options.clock ?? Date.now;
  }

  /** The link with this token of a bot that does not run, as the browser with this cookie secret sees it. */
  find(token: string, secret?: string): StoppedChat | undefined {
    const owner = this.#owners.get(token);
    const ids = owner ? [owner] : this.#ids();
    for (const bot of ids) {
      if (this.#running(bot)) continue;
      const row = this.#row(bot, token);
      if (!row) continue;
      if (this.#owners.size > 10_000) this.#owners.clear();
      this.#owners.set(token, bot);
      const state = (row.state === "open" || row.state === "started") && row.expires_at <= this.#clock() ? "expired" : row.state;
      const mine = row.browser !== null && secret !== undefined && hash(secret) === row.browser;
      return { bot, name: this.#name(bot), view: { id: `C${row.id}`, state, mine, expiresAt: row.expires_at, startedAt: row.started_at, handoff: row.handoff !== null, local: row.local === 1, lan: row.lan === 1 } };
    }
    if (owner) this.#owners.delete(token);
    return undefined;
  }

  /**
   * The page's state of such a link: the conversation, and that the bot does not run. after: as BotChats.state, it
   * waits until the DM has a new line, the bot runs again, or the time is up.
   */
  async state(found: StoppedChat, after?: string, signal?: AbortSignal): Promise<Answer<ChatState>> {
    if (found.view.state !== "started" || !found.view.mine) return found.view.state === "started" ? refused(403, "elsewhere", "Only the device that pressed Start can use this link.") : ENDED(found.view.state);
    const dir = join(this.#botsDir, found.bot);
    const status = statusFacts(undefined, undefined, this.#why(dir));
    const dm = this.#dm(found.bot, dir);
    if (after !== undefined) {
      const deadline = Date.now() + chatTimes.waitMs;
      const waiters = new Set<() => void>();
      while (!signal?.aborted && cursor(dmCursor(after), status) === after && !dm.changedSince(dmCursor(after)) && !this.#running(found.bot) && Date.now() < deadline) {
        await pause(chatTimes.lookMs, waiters, signal);
      }
    }
    const read = dmState(dm, after, this.#secretsDir);
    return { ok: true, cursor: cursor(read.cursor, status), lines: read.lines, open: read.open, status, now: this.#clock(), expires: found.view.expiresAt };
  }

  #ids(): string[] {
    try {
      return readdirSync(this.#botsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  #row(bot: string, token: string): ChatRow | undefined {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(botPaths(join(this.#botsDir, bot)).db, { readOnly: true, timeout: 2_000 });
      return db.prepare("SELECT * FROM bot_chat_links WHERE token = ?").get(token) as ChatRow | undefined;
    } catch {
      // No database, or no chat links in it.
      return undefined;
    } finally {
      db?.close();
    }
  }

  #definition(dir: string): { name?: unknown; channels?: unknown } {
    try {
      return JSON.parse(readFileSync(botPaths(dir).definition, "utf8")) as { name?: unknown; channels?: unknown };
    } catch {
      return {};
    }
  }

  #name(bot: string): string {
    const name = this.#definition(join(this.#botsDir, bot)).name;
    return typeof name === "string" && name.trim() ? name : bot;
  }

  /** Why the bot does not run, when its bot.json.error says: its first line. */
  #why(dir: string): string | undefined {
    try {
      const first = readFileSync(botPaths(dir).definitionError, "utf8").trim().split("\n")[0] ?? "";
      return first ? safeReason(first) : undefined;
    } catch {
      return undefined;
    }
  }

  #dm(bot: string, dir: string): TerminalDm {
    const channels = this.#definition(dir).channels;
    const found = Array.isArray(channels) ? TerminalDm.of(dir, channels as { id: string; type: string }[]) : undefined;
    const folder = found?.dir ?? terminalDir(dir);
    let dm = this.#dms.get(bot);
    if (dm?.dir !== folder) {
      dm = found ?? new TerminalDm(folder);
      this.#dms.set(bot, dm);
    }
    return dm;
  }
}
