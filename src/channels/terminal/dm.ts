import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { FileInfo } from "../../core/channel.ts";
import { writeSecrets } from "../../core/env-file.ts";
import { platformFile } from "../test/index.ts";
import { type SecretRequest, secretRequest, terminalDir, terminalPerson } from "./index.ts";

// The person's side of a bot's terminal DM: the lines of terminal/platform.jsonl in the bot folder. pots chat and the
// chat page are two clients of it, side by side: both write the person's messages here and read the bot's, so they
// show one conversation, and the bot sees one channel. Only this file knows the file's format.

/** A line of the DM, as the terminal channel writes it. */
export interface TerminalLine {
  id: string;
  type: string;
  at: number;
  place: string;
  person: string;
  text?: string;
  emoji?: string;
  /** The message an edit, a delete or a reaction is about. */
  message?: string;
  /** Files the person sent with a message: their name, type and path in the terminal folder. */
  files?: FileInfo[];
  /** A bot message that asks for secrets. */
  secret?: SecretRequest;
  /** The id of the request for secrets that this message answers. */
  answers?: string;
}

export type SecretAnswer = { saved: string[]; skipped: string[]; path: string } | "answered" | "missing";

/** The longest file name an upload keeps. */
const MAX_NAME = 120;

export class TerminalDm {
  /** The terminal folder of the bot. */
  readonly dir: string;
  readonly file: string;
  readonly person: string;
  readonly place: string;

  constructor(botDir: string, person: string = terminalPerson()) {
    this.dir = terminalDir(botDir);
    this.file = platformFile(this.dir);
    this.person = person;
    this.place = `dm-${person}`;
  }

  /** The person writes a message; answers: the request for secrets it answers; id: the line's ID, else a new one. */
  say(text: string, options: { answers?: string; files?: FileInfo[]; id?: string } = {}): TerminalLine {
    mkdirSync(this.dir, { recursive: true });
    const line: TerminalLine = {
      id: options.id ?? `m-${randomUUID()}`,
      type: "message",
      at: Date.now(),
      place: this.place,
      person: this.person,
      text,
      ...(options.answers ? { answers: options.answers } : {}),
      ...(options.files?.length ? { files: options.files } : {}),
    };
    appendFileSync(this.file, `${JSON.stringify(line)}\n`);
    return line;
  }

  /** The size of the file now: the offset after its last whole line, as readFrom gives it. */
  end(): number {
    return existsSync(this.file) ? this.readFrom(0).offset : 0;
  }

  /** The lines of this DM that were added after offset (in bytes of the file), and the new offset. */
  readFrom(offset: number): { lines: TerminalLine[]; offset: number } {
    if (!existsSync(this.file) || statSync(this.file).size <= offset) return { lines: [], offset };
    const text = readFileSync(this.file).subarray(offset).toString("utf8");
    const end = text.lastIndexOf("\n");
    if (end < 0) return { lines: [], offset };
    const lines: TerminalLine[] = [];
    for (const raw of text.slice(0, end).split("\n")) {
      if (!raw.trim()) continue;
      try {
        const line = JSON.parse(raw) as TerminalLine;
        if (line.place === this.place) lines.push(line);
      } catch {
        // Not a line of the channel.
      }
    }
    return { lines, offset: offset + Buffer.byteLength(text.slice(0, end + 1)) };
  }

  /**
   * How far pots chat has shown the bot's messages, in bytes of the file: kept in the terminal folder; when it is
   * missing, or does not point to the end of a line of the file as it is now, the end of the person's last message.
   */
  shownUntil(): number {
    if (!existsSync(this.file)) return 0;
    const file = readFileSync(this.file);
    try {
      const offset = Number(readFileSync(join(this.dir, "shown"), "utf8").trim());
      if (Number.isInteger(offset) && offset > 0 && offset <= file.length && file[offset - 1] === 0x0a) return offset;
    } catch {
      // Not written yet.
    }
    let after = 0;
    for (let start = 0, end = file.indexOf(0x0a); end >= 0; start = end + 1, end = file.indexOf(0x0a, start)) {
      try {
        const line = JSON.parse(file.subarray(start, end).toString("utf8")) as TerminalLine;
        if (line.place === this.place && line.person === this.person) after = end + 1;
      } catch {
        // Not a line of the channel.
      }
    }
    return after;
  }

  markShown(offset: number): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, "shown"), `${offset}\n`);
    } catch {
      // Only a convenience: without it, the next pots chat -m starts after the person's last message.
    }
  }

  /** The bot's requests for secrets in the whole DM that no line answers yet, oldest first. */
  openRequests(): TerminalLine[] {
    return unanswered(this.readFrom(0).lines);
  }

  /**
   * Answer one request for secrets: the values go only to its file in the secrets folder, through writeSecrets; empty
   * keys are skipped; then a line tells the bot which keys came, never their values. A request is answered once, also
   * when pots chat and the chat page answer it at the same moment: the first to take it wins, the other gets
   * "answered". by: who answered, for the line ("pots chat", "the chat page").
   */
  answerSecret(request: string, values: Record<string, string>, by: string, secretsDir: string): SecretAnswer {
    const { lines } = this.readFrom(0);
    const asked = lines.find((line) => line.id === request && line.person === "bot" && line.secret);
    if (!asked?.secret) return "missing";
    if (lines.some((line) => line.answers === request)) return "answered";
    const { file, keys } = secretRequest({ ...asked.secret });
    const given = keys.filter((key) => typeof values[key] === "string" && values[key].trim() !== "");
    const skipped = keys.filter((key) => !given.includes(key));
    for (const key of given) if (/[\u0000-\u001f\u007f]/.test(values[key]!.trim())) throw new Error(`The value of ${key} has a line break or another control character; paste it again.`);
    // The claim of this request: a file made only if it is not there.
    const claims = join(this.dir, "answered");
    mkdirSync(claims, { recursive: true });
    const claim = join(claims, request.replace(/[^\w-]/g, "_"));
    try {
      closeSync(openSync(claim, "wx"));
    } catch {
      return "answered";
    }
    const path = join(secretsDir, file);
    try {
      if (given.length > 0) writeSecrets(path, Object.fromEntries(given.map((key) => [key, values[key]!.trim()])));
    } catch (error) {
      // Not written: the request stays open.
      rmSync(claim, { force: true });
      throw error;
    }
    const text = [given.length > 0 ? `wrote ${given.join(", ")} to ${path}` : "", skipped.length > 0 ? `skipped ${skipped.join(", ")}` : ""].filter(Boolean).join("; ");
    this.say(`(${by}: ${text})`, { answers: request });
    return { saved: given, skipped, path };
  }

  /**
   * Keep a file the person sends, for a message: in the terminal folder, where the channel reads it. Its name is kept
   * as a plain file name. The file as a message's files name it.
   */
  saveFile(name: string, type: string, bytes: Uint8Array): FileInfo & { size: number } {
    const plain = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f/]/g, "").trim().slice(-MAX_NAME) || "file";
    const folder = join("uploads", randomUUID());
    mkdirSync(join(this.dir, folder), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, folder, plain), bytes, { mode: 0o600 });
    return { name: plain, type: type || "application/octet-stream", url: `${folder}/${plain}`, size: bytes.length };
  }
}

/** The requests for secrets in these lines that no line answers yet. */
export function unanswered(lines: readonly TerminalLine[]): TerminalLine[] {
  const answered = new Set(lines.map((line) => line.answers));
  return lines.filter((line) => line.person === "bot" && line.secret && !answered.has(line.id));
}
