import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { StatusFacts } from "../bot/status-facts.ts";
import { TerminalDm, type TerminalLine } from "../channels/terminal/dm.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import { ENDED, type LinkWakes, LINK_KEEP_MS, Links, MISSING, refused, type Refused, type Scope, scopeOf, type StartedRow } from "./links.ts";

// The chat links of a bot (/c/<token>/), in its bot.sqlite beside the login and desktop links: the chat page, a second
// client of the bot's terminal DM, beside pots chat. The page reads and writes the DM through TerminalDm, and never
// learns its file format; the bot sees the same channel and the same person as in pots chat. The table keeps only the
// link's facts, and the page's send IDs and uploads; the conversation is the DM's. The link ends 24 hours after the
// person's last action, at Done, or by pots page unlink. Nothing here decides that the setup is done.

/** A chat link that nobody started stops working after this long. */
export const CHAT_UNOPENED_MS = 3_600_000;
/** A started chat link ends this long after the person's last action. */
export const CHAT_IDLE_MS = 24 * 3_600_000;
/** The name of the cookie that binds a chat link to the browser that pressed Start. */
export const CHAT_COOKIE = "pots_chat";
/** How long a page's question for news waits, and how often it looks. For tests: change them. */
export const chatTimes = { waitMs: 20_000, lookMs: 250 };
/** The lines the first state gives, at most: the end of the DM. */
const FIRST_LINES = 200;
/** The longest message the page sends. */
const MAX_TEXT = 20_000;
const MAX_FILES = 10;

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
CREATE TABLE IF NOT EXISTS bot_chat_sends (
  link_id INTEGER NOT NULL,
  send_id TEXT NOT NULL,
  line_id TEXT NOT NULL,
  PRIMARY KEY (link_id, send_id)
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

/** A line of the DM as the page shows it. */
export interface ChatLine {
  id: string;
  type: string;
  at: number;
  from: "bot" | "you";
  text?: string;
  message?: string;
  emoji?: string;
  files?: { name: string; type: string }[];
  secret?: { file: string; path: string; keys: string[] };
  answers?: string;
}

/** A request for secrets that no line answers yet. */
interface SecretAsk {
  message: string;
  text: string;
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
  /** The bot's folder: its terminal DM is in it. */
  readonly dir: string;
  readonly secretsDir: string;
  readonly wakes: LinkWakes;
  readonly print: Print;
  readonly clock?: () => number;
  /** The bot's status, as facts. */
  readonly status?: () => Promise<StatusFacts>;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
// A status change between polls matters too. Compare with what the page last saw, even if no line arrived.
const cursor = (offset: number, status: StatusFacts) => `${offset}.${hash(JSON.stringify(status)).slice(0, 16)}`;
const NOT_RUNNING: StatusFacts = { running: false, channels: [] };

export class BotChats {
  readonly #options: ChatOptions;
  readonly #sql: Sql;
  readonly #clock: () => number;
  readonly #links: Links<ChatRow>;
  readonly #dm: TerminalDm;
  #stopped = false;

  private constructor(options: ChatOptions) {
    this.#options = options;
    this.#sql = options.sql;
    this.#clock = options.clock ?? Date.now;
    this.#links = new Links<ChatRow>({ sql: options.sql, table: "bot_chat_links", prefix: "C", wakes: options.wakes, clock: this.#clock, expire: () => this.checkExpiry() });
    this.#dm = new TerminalDm(options.dir);
  }

  static async open(options: ChatOptions): Promise<BotChats> {
    await options.sql.exec(SCHEMA);
    await addMissingColumns(options.sql, [["bot_chat_links", "lan", "INTEGER NOT NULL DEFAULT 0"]]);
    return new BotChats(options);
  }

  /**
   * A chat link, written before it is given out. handoff: for the setup page that made the bot, a one-time code with
   * which that page, and only it, presses Start at once.
   */
  async create(input: { person?: string; handoff?: boolean; local?: boolean; lan?: boolean } = {}): Promise<{ id: string; token: string; expiresAt: number; handoff?: string }> {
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
    if (this.#links.state(row) !== "started" || this.#stopped) return ENDED(this.#links.state(row));
    if (!act) return row;
    const until = this.#clock() + CHAT_IDLE_MS;
    // The link ended or reached its time since it was read: the action is refused, as on a link that ended.
    if (!(await this.#links.touch(row, until))) return ENDED(this.#links.state((await this.#links.byId(row.id)) ?? row));
    return { ...row, expires_at: Math.max(row.expires_at, until) };
  }

  #line(line: TerminalLine): ChatLine {
    return {
      id: line.id,
      type: line.type,
      at: line.at,
      from: line.person === this.#dm.person ? "you" : "bot",
      ...(line.text !== undefined ? { text: line.text } : {}),
      ...(line.message ? { message: line.message } : {}),
      ...(line.emoji ? { emoji: line.emoji } : {}),
      ...(line.files?.length ? { files: line.files.map((file) => ({ name: file.name ?? "file", type: file.type ?? "application/octet-stream" })) } : {}),
      ...(line.secret ? { secret: { file: line.secret.file, path: join(this.#options.secretsDir, line.secret.file), keys: [...line.secret.keys] } } : {}),
      ...(line.answers ? { answers: line.answers } : {}),
    };
  }

  async #status(): Promise<StatusFacts> {
    return (await this.#options.status?.().catch(() => undefined)) ?? NOT_RUNNING;
  }

  /**
   * The DM for the page. after: the cursor of the last answer; the answer waits, up to chatTimes.waitMs, until the DM
   * has a new line or the bot's status changed. Without it, the last lines of the DM.
   */
  async state(token: string, secret: string | undefined, after?: string): Promise<Answer<ChatState>> {
    const own = await this.#own(token, secret, false);
    if ("ok" in own) return own;
    const offset = after === undefined ? 0 : Number.parseInt(after, 10);
    let status = await this.#status();
    if (after !== undefined) {
      const deadline = Date.now() + chatTimes.waitMs;
      while (!this.#stopped && cursor(offset, status) === after && this.#dm.end() <= offset && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, chatTimes.lookMs));
        status = await this.#status();
      }
    }
    const read = this.#dm.readFrom(offset);
    const lines = (after === undefined ? read.lines.slice(-FIRST_LINES) : read.lines).map((line) => this.#line(line));
    const open = this.#dm.openRequests().map((line) => ({
      message: line.id,
      text: line.text ?? "",
      file: line.secret!.file,
      path: join(this.#options.secretsDir, line.secret!.file),
      keys: [...line.secret!.keys],
    }));
    const row = (await this.#links.byId(own.id)) ?? own;
    return { ok: true, cursor: cursor(read.offset, status), lines, open, status, now: this.#clock(), expires: row.expires_at };
  }

  /** The person's message into the DM, once per the page's send ID; it waits there while the bot does not run. */
  async send(token: string, secret: string | undefined, input: { id: unknown; text: unknown; files?: unknown }): Promise<Answer<{ message: string }>> {
    const own = await this.#own(token, secret, true);
    if ("ok" in own) return own;
    if (typeof input.id !== "string" || input.id.length === 0 || input.id.length > 128) return refused(400, "invalid", '"id" must be the page\'s ID of the message, 1 to 128 characters, the same on a retry.');
    const text = typeof input.text === "string" ? input.text : "";
    if (text.length > MAX_TEXT) return refused(400, "invalid", `The message is longer than ${MAX_TEXT} characters.`);
    const ids = input.files === undefined ? [] : input.files;
    if (!Array.isArray(ids) || ids.length > MAX_FILES || ids.some((id) => typeof id !== "string")) return refused(400, "invalid", `"files" must be up to ${MAX_FILES} IDs of uploads.`);
    if (!text.trim() && ids.length === 0) return refused(400, "invalid", "The message is empty.");
    const sent = await this.#sql.get<{ line_id: string }>("SELECT line_id FROM bot_chat_sends WHERE link_id = ? AND send_id = ?", own.id, input.id);
    if (sent) return { ok: true, message: sent.line_id };
    const files: { name: string; type: string; url: string }[] = [];
    for (const id of ids as string[]) {
      const file = await this.#sql.get<{ name: string; type: string; url: string }>("SELECT name, type, url FROM bot_chat_files WHERE id = ? AND link_id = ?", id, own.id);
      if (!file) return refused(400, "invalid", `There is no upload ${JSON.stringify(id)} of this page.`);
      files.push(file);
    }
    // The send ID is taken first: a retry while this one writes finds it and does not write the line twice.
    const lineId = `m-${randomBytes(12).toString("hex")}`;
    const sendId = input.id;
    const first = await this.#sql.transaction(async (tx) => {
      const before = await tx.get<{ line_id: string }>("SELECT line_id FROM bot_chat_sends WHERE link_id = ? AND send_id = ?", own.id, sendId);
      if (before) return before.line_id;
      await tx.run("INSERT INTO bot_chat_sends (link_id, send_id, line_id) VALUES (?, ?, ?)", own.id, sendId, lineId);
      return undefined;
    });
    if (first) return { ok: true, message: first };
    try {
      this.#dm.say(text, { id: lineId, files });
    } catch (error) {
      await this.#sql.run("DELETE FROM bot_chat_sends WHERE link_id = ? AND send_id = ?", own.id, input.id);
      throw error;
    }
    return { ok: true, message: lineId };
  }

  /** A file for a message: kept in the terminal folder for the bot, never served back to a page. */
  async upload(token: string, secret: string | undefined, name: string, type: string, bytes: Uint8Array): Promise<Answer<{ file: { id: string; name: string; type: string; size: number } }>> {
    const own = await this.#own(token, secret, true);
    if ("ok" in own) return own;
    const saved = this.#dm.saveFile(name, type.slice(0, 200), bytes);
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
    let answer: ReturnType<TerminalDm["answerSecret"]>;
    try {
      answer = this.#dm.answerSecret(input.message, values as Record<string, string>, "the chat page", this.#options.secretsDir);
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
    return ended;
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
  }

  /** Whether a link over the local network is live. */
  async lanLive(): Promise<boolean> {
    return (await this.#links.live()).some((row) => row.lan === 1 && this.#links.state(row) !== "expired");
  }

  /** Forget the links that ended a week ago, with their send IDs and the records of their uploads. */
  async cleanup(): Promise<void> {
    const before = this.#clock() - LINK_KEEP_MS;
    await this.#sql.transaction(async (tx) => {
      await tx.run("DELETE FROM bot_chat_sends WHERE link_id IN (SELECT id FROM bot_chat_links WHERE created_at < ? AND state NOT IN ('open', 'started'))", before);
      await tx.run("DELETE FROM bot_chat_files WHERE link_id IN (SELECT id FROM bot_chat_links WHERE created_at < ? AND state NOT IN ('open', 'started'))", before);
    });
    await this.#links.forget("state NOT IN ('open', 'started')");
  }

  stop(): void {
    this.#stopped = true;
    this.#links.stop();
  }
}
