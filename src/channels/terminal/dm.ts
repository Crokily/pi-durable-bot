import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { defaultEmojiResolver } from "chat";
import type { FileInfo } from "../../core/channel.ts";
import { CLAIM_LINE, removeClaim, writeSecrets } from "../../core/env-file.ts";
import { appendRecordSync, platformFile } from "../test/index.ts";
import { type SecretRequest, secretRequest, TERMINAL_BOT, terminalChannel, terminalPerson } from "./index.ts";

// The person's side of a bot's terminal DM: the lines of platform.jsonl in the folder of the bot's terminal channel.
// pots chat and the chat page are two clients of it, side by side: both write the person's messages here and read the
// bot's, so they show one conversation, and the bot sees one channel. Only this file knows the file's format: the
// clients get facts (who wrote, the message, its edits, deletes and reactions, its files, requests for secrets and
// their answers) and an opaque cursor.

/** A line of the DM, as facts: a message, or an edit, a delete or a reaction about one. */
export interface DmLine {
  /** The message's ID, of the channel. */
  id: string;
  type: string;
  at: number;
  from: "bot" | "you";
  text?: string;
  /** The message an edit, a delete or a reaction is about. */
  message?: string;
  /** A reaction: the emoji itself. */
  emoji?: string;
  /** Files the person sent with a message: their name, type and path in the terminal folder. */
  files?: FileInfo[];
  /** A bot message that asks for secrets. */
  secret?: SecretRequest;
  /** The answer to a request for secrets: the request's ID, and the keys saved and skipped. */
  answers?: string;
  saved?: string[];
  skipped?: string[];
  /** A message as it is now (history): when it was last edited, whether it was deleted, its reactions. */
  edited?: number;
  deleted?: boolean;
  reactions?: string[];
}

export type SecretAnswer = { saved: string[]; skipped: string[]; path: string } | "answered" | "missing";

/** The longest file name an upload keeps. */
const MAX_NAME = 120;
/** A claim on a request for secrets this old whose answer is not in the DM was cut off by a crash. For tests: change it. */
export const dmTimes = { staleClaimMs: 30_000 };

/** A line of the file, as the channel writes it. */
interface Raw {
  id: string;
  type: string;
  at: number;
  place: string;
  person: string;
  text?: string;
  emoji?: string;
  message?: string;
  files?: FileInfo[];
  secret?: SecretRequest;
  answers?: string;
  saved?: string[];
  skipped?: string[];
}

/** What a claim file says: which answer took the request, and what it writes. */
interface Claim {
  claim: string;
  path: string;
  saved: string[];
  skipped: string[];
  by: string;
}

/** The emoji of a reaction the bot named, such as white_check_mark: ✅. */
function emojiOf(name: string): string {
  const plain = /^:?([\w+-]+):?$/.exec(name.trim())?.[1];
  if (!plain) return name;
  const emoji = defaultEmojiResolver.toGChat(defaultEmojiResolver.fromSlack(plain));
  return emoji && !/^[\w+-]+$/.test(emoji) ? emoji : name;
}

export class TerminalDm {
  /** The terminal channel's folder. */
  readonly dir: string;
  readonly file: string;
  readonly person: string;
  readonly place: string;
  /** The messages so far, as they are now, read once and then only what was added. */
  readonly #messages = new Map<string, DmLine>();
  readonly #answered = new Set<string>();
  #indexed = 0;

  /** dir: the folder of the bot's terminal channel (terminalChannel). */
  constructor(dir: string, person: string = terminalPerson()) {
    this.dir = dir;
    this.file = platformFile(this.dir);
    this.person = person;
    this.place = `dm-${person}`;
  }

  /** The DM of the bot's terminal channel in these channels of its bot.json, or undefined when it has none. */
  static of(botDir: string, channels: readonly { id: string; type: string; dir?: unknown }[], person?: string): TerminalDm | undefined {
    const channel = terminalChannel(botDir, channels);
    return channel && new TerminalDm(channel.dir, person);
  }

  /** The address the channel gives this DM line in the message log. */
  messageAddress(channel: string, id: string): string {
    return `${channel}:#${this.place}/${id}`;
  }

  /** The person writes a message; answers: the request for secrets it answers; id: the line's ID, else a new one. */
  say(text: string, options: { answers?: string; saved?: string[]; skipped?: string[]; files?: FileInfo[]; id?: string } = {}): DmLine {
    mkdirSync(this.dir, { recursive: true });
    const raw: Raw = {
      id: options.id ?? `m-${randomUUID()}`,
      type: "message",
      at: Date.now(),
      place: this.place,
      person: this.person,
      text,
      ...(options.answers ? { answers: options.answers, saved: options.saved ?? [], skipped: options.skipped ?? [] } : {}),
      ...(options.files?.length ? { files: options.files } : {}),
    };
    appendRecordSync(this.file, raw);
    return this.#fact(raw);
  }

  /** The cursor at the end of the DM now. */
  end(): string {
    return String(this.#index());
  }

  /** Whether the DM has more than it had at this cursor: one look at the file's size. */
  changedSince(cursor: string): boolean {
    return size(this.file) > offsetOf(cursor);
  }

  /** The lines of this DM added after cursor (from its start without one), and the cursor after them. */
  read(cursor?: string): { lines: DmLine[]; cursor: string } {
    const { lines, offset } = this.#readFrom(cursor === undefined ? 0 : offsetOf(cursor));
    return { lines: lines.map((raw) => this.#fact(raw)), cursor: String(offset) };
  }

  /**
   * The last messages of the DM as they are now, with their edits, deletes and reactions, and the cursor after them.
   * Each request for secrets still open is in it, also when it is older.
   */
  history(count: number): { lines: DmLine[]; cursor: string } {
    const offset = this.#index();
    const all = [...this.#messages.values()];
    const last = new Set(all.slice(-count));
    for (const line of this.#open()) last.add(line);
    return { lines: all.filter((line) => last.has(line)).map((line) => ({ ...line, ...(line.reactions ? { reactions: [...line.reactions] } : {}) })), cursor: String(offset) };
  }

  /** Whether the DM has a line with this ID. */
  has(id: string): boolean {
    this.#index();
    return this.#messages.has(id);
  }

  /** The bot's requests for secrets that are not deleted and that no line answers yet, oldest first. */
  openRequests(): DmLine[] {
    this.#index();
    return this.#open();
  }

  #open(): DmLine[] {
    return [...this.#messages.values()].filter((line) => line.from === "bot" && line.secret && !line.deleted && !this.#answered.has(line.id));
  }

  /** The bot's request for secrets with this ID, as it is now; undefined when there is none or it was deleted. */
  request(id: string): DmLine | undefined {
    this.#index();
    const line = this.#messages.get(id);
    return line?.from === "bot" && line.secret && !line.deleted ? line : undefined;
  }

  /** Whether a line answers this request for secrets. */
  answered(id: string): boolean {
    this.#index();
    return this.#answered.has(id);
  }

  /**
   * Answer one request for secrets: the values go only to its file in the secrets folder, through writeSecrets; empty
   * keys are skipped; then a line tells the bot which keys came, never their values. A request is answered once, also
   * when pots chat and the chat page answer it at the same moment: the first to take it wins, the other gets
   * "answered". The claim is a file made only if it is not there; the secrets file names the claim in the same write,
   * so after a crash recover() finishes an answer whose values were written, and opens the request again otherwise.
   * by: who answered, for the line ("pots chat", "the chat page").
   */
  answerSecret(request: string, values: Record<string, string>, by: string, secretsDir: string): SecretAnswer {
    this.recover();
    const asked = this.request(request);
    if (!asked?.secret) return "missing";
    if (this.#answered.has(request)) return "answered";
    const { file, keys } = secretRequest({ ...asked.secret });
    const given = keys.filter((key) => typeof values[key] === "string" && values[key].trim() !== "");
    const skipped = keys.filter((key) => !given.includes(key));
    for (const key of given) if (/[\u0000-\u001f\u007f]/.test(values[key]!.trim())) throw new Error(`The value of ${key} has a line break or another control character; paste it again.`);
    const path = join(secretsDir, file);
    const claim: Claim = { claim: randomUUID(), path, saved: given, skipped, by };
    const claimFile = this.#claimFile(request);
    mkdirSync(join(this.dir, "answered"), { recursive: true });
    let fd: number;
    try {
      fd = openSync(claimFile, "wx", 0o600);
    } catch (error) {
      // Only a claim that is there means another answer took the request; any other failure is a failure.
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "answered";
      throw error;
    }
    try {
      writeSync(fd, JSON.stringify(claim));
    } finally {
      closeSync(fd);
    }
    // The other answer may have finished between the look above and the claim.
    if (this.answered(request)) {
      rmSync(claimFile, { force: true });
      return "answered";
    }
    try {
      if (given.length > 0) writeSecrets(path, Object.fromEntries(given.map((key) => [key, values[key]!.trim()])), claim.claim);
    } catch (error) {
      // Not written: the request stays open.
      rmSync(claimFile, { force: true });
      throw error;
    }
    this.#finish(request, claim);
    return { saved: given, skipped, path };
  }

  /** The line that tells the bot an answer came, once, then the claim's line in the secrets file and its file go. */
  #finish(request: string, claim: Claim): void {
    if (!this.answered(request)) {
      const text = [claim.saved.length > 0 ? `wrote ${claim.saved.join(", ")} to ${claim.path}` : "", claim.skipped.length > 0 ? `skipped ${claim.skipped.join(", ")}` : ""].filter(Boolean).join("; ");
      this.say(`(${claim.by}: ${text})`, { answers: request, saved: claim.saved, skipped: claim.skipped, id: `${request}-answer` });
    }
    if (claim.saved.length > 0) removeClaim(claim.path, claim.claim);
    rmSync(this.#claimFile(request), { force: true });
  }

  #claimFile(request: string): string {
    return join(this.dir, "answered", request.replace(/[^\w-]/g, "_"));
  }

  /**
   * Finish what a crash cut off in an answer to a request for secrets: a claim older than dmTimes.staleClaimMs whose
   * values are in the secrets file gets its line to the bot; one whose values are not is taken back, so the request is
   * open again.
   */
  recover(): void {
    const folder = join(this.dir, "answered");
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    if (names.length === 0) return;
    this.#index();
    for (const name of names) {
      const file = join(folder, name);
      let claim: Claim | undefined;
      try {
        if (Date.now() - statSync(file).mtimeMs < dmTimes.staleClaimMs) continue;
        claim = JSON.parse(readFileSync(file, "utf8")) as Claim;
      } catch {
        claim = undefined;
      }
      const request = [...this.#messages.keys()].find((id) => id.replace(/[^\w-]/g, "_") === name);
      // A claim cut off before it said what it writes wrote nothing.
      if (!claim || !request || typeof claim.claim !== "string" || !Array.isArray(claim.saved)) {
        rmSync(file, { force: true });
        continue;
      }
      const written = claim.saved.length === 0 || this.#answered.has(request) || secretsFileHas(claim.path, claim.claim);
      if (written) this.#finish(request, claim);
      else rmSync(file, { force: true });
    }
  }

  /**
   * Keep a file the person sends, for a message: in the terminal folder, where the channel reads it. Its name is kept
   * as a plain file name. The file as a message's files name it: its url has "/" on every system.
   */
  saveFile(name: string, type: string, bytes: Uint8Array): FileInfo & { size: number } {
    const plain = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f/]/g, "").trim().slice(-MAX_NAME) || "file";
    const folder = randomUUID();
    mkdirSync(join(this.dir, "uploads", folder), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, "uploads", folder, plain), bytes, { mode: 0o600 });
    return { name: plain, type: type || "application/octet-stream", url: posix.join("uploads", folder, plain), size: bytes.length };
  }

  /** Remove a file saveFile kept, which no message names. */
  removeFile(url: string): void {
    const folder = /^uploads\/([\w-]+)\/[^/]+$/.exec(url)?.[1];
    if (folder) rmSync(join(this.dir, "uploads", folder), { recursive: true, force: true });
  }

  /**
   * How far pots chat has shown the bot's messages: kept in the terminal folder; when it is missing, or does not point
   * to the end of a line of the file as it is now, the end of the person's last message.
   */
  shownUntil(): string {
    if (!existsSync(this.file)) return "0";
    const file = readFileSync(this.file);
    try {
      const offset = Number(readFileSync(join(this.dir, "shown"), "utf8").trim());
      if (Number.isInteger(offset) && offset > 0 && offset <= file.length && file[offset - 1] === 0x0a) return String(offset);
    } catch {
      // Not written yet.
    }
    let after = 0;
    for (let start = 0, end = file.indexOf(0x0a); end >= 0; start = end + 1, end = file.indexOf(0x0a, start)) {
      const raw = parse(file.subarray(start, end).toString("utf8"));
      if (raw && raw.place === this.place && raw.person === this.person) after = end + 1;
    }
    return String(after);
  }

  markShown(cursor: string): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, "shown"), `${offsetOf(cursor)}\n`);
    } catch {
      // Only a convenience: without it, the next pots chat -m starts after the person's last message.
    }
  }

  /** The lines of this place after offset, read from the file between offset and its last whole line. */
  #readFrom(offset: number): { lines: Raw[]; offset: number } {
    const total = size(this.file);
    if (total <= offset) return { lines: [], offset: Math.min(offset, total) };
    const bytes = Buffer.alloc(total - offset);
    const fd = openSync(this.file, "r");
    try {
      let read = 0;
      while (read < bytes.length) {
        const n = readSync(fd, bytes, read, bytes.length - read, offset + read);
        if (n === 0) break;
        read += n;
      }
    } finally {
      closeSync(fd);
    }
    const end = bytes.lastIndexOf(0x0a);
    if (end < 0) return { lines: [], offset };
    const lines: Raw[] = [];
    for (const text of bytes.subarray(0, end).toString("utf8").split("\n")) {
      const raw = parse(text);
      if (raw && raw.place === this.place) lines.push(raw);
    }
    return { lines, offset: offset + end + 1 };
  }

  /** Read what was added since the last look into the messages as they are now; the offset after it. */
  #index(): number {
    const total = size(this.file);
    if (total < this.#indexed) {
      // The file was replaced: read it again.
      this.#messages.clear();
      this.#answered.clear();
      this.#indexed = 0;
    }
    if (total === this.#indexed) return this.#indexed;
    const { lines, offset } = this.#readFrom(this.#indexed);
    for (const raw of lines) {
      const line = this.#fact(raw);
      if (line.type === "message") {
        if (!this.#messages.has(line.id)) this.#messages.set(line.id, line);
        if (line.answers) this.#answered.add(line.answers);
        continue;
      }
      const target = line.message ? this.#messages.get(line.message) : undefined;
      if (!target) continue;
      if (line.type === "edit") {
        target.text = line.text ?? "";
        target.edited = line.at;
      } else if (line.type === "delete") target.deleted = true;
      else if (line.emoji && (line.type === "reaction_added" || line.type === "reaction_removed")) {
        const reactions = new Set(target.reactions ?? []);
        if (line.type === "reaction_added") reactions.add(line.emoji);
        else reactions.delete(line.emoji);
        target.reactions = [...reactions];
      }
    }
    this.#indexed = offset;
    return offset;
  }

  #fact(raw: Raw): DmLine {
    return {
      id: raw.id,
      type: raw.type,
      at: raw.at,
      from: raw.person === TERMINAL_BOT ? "bot" : "you",
      ...(raw.text !== undefined ? { text: raw.text } : {}),
      ...(raw.message ? { message: raw.message } : {}),
      ...(raw.emoji ? { emoji: emojiOf(raw.emoji) } : {}),
      ...(raw.files?.length ? { files: raw.files } : {}),
      ...(raw.secret ? { secret: { file: raw.secret.file, keys: [...raw.secret.keys] } } : {}),
      ...(raw.answers ? { answers: raw.answers, saved: raw.saved ?? [], skipped: raw.skipped ?? [] } : {}),
    };
  }
}

function size(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function offsetOf(cursor: string): number {
  const offset = Number(cursor);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

function parse(text: string): Raw | undefined {
  if (!text.trim()) return undefined;
  try {
    const raw = JSON.parse(text) as Raw;
    return raw && typeof raw === "object" && typeof raw.id === "string" ? raw : undefined;
  } catch {
    // A line a crash cut short: not a line of the channel.
    return undefined;
  }
}

function secretsFileHas(path: string, claim: string): boolean {
  try {
    return readFileSync(path, "utf8").split("\n").includes(`${CLAIM_LINE}${claim}`);
  } catch {
    return false;
  }
}
