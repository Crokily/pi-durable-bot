import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { appendFile, open, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  Address,
  ChannelAdapter,
  ChannelConfig,
  ChannelEnv,
  ChannelSink,
  FileInfo,
  Happening,
  PersonInfo,
  PlaceInfo,
  SentMessage,
  WorkingSign,
} from "../../core/channel.ts";
import { expandHome } from "../../core/env-file.ts";

/**
 * A channel that connects to no real platform. The "platform" is one append-only file, `platform.jsonl`, in a
 * directory: people (tests) append records, the adapter reads them as events, and what the bot sends is appended too.
 * It exists to show that adding a channel only adds an adapter.
 *
 * Records: { id, type, at, place, person, ... } with type
 *   message (text, thread?, send_id?, files?), edit (message, text), delete (message),
 *   reaction_added / reaction_removed (message, emoji), join, leave.
 * Places are plain names. A name starting with "dm-" is a one-to-one DM, "group-" a group chat, others are channels.
 * Addresses: <id>:#<place>, <id>:#<place>/<message id>, <id>:@<person>.
 * files: [{ name, type, url }], where url is a file path, relative to the directory; fetchFile reads it.
 * The bot's typing goes to `working.jsonl` in the same directory, { type: "show" | "stop", to, at }, shown again every
 * `workingEvery` ms (by default 1000). While a file `refuse-working` is there, the platform refuses to show it.
 * `slowPosts` ({ <text>: ms }) makes the platform take that long to post a message with that text, as a real platform
 * sometimes takes longer for one post than for the next.
 */
function platformDir(config: ChannelConfig): string {
  if (typeof config.dir !== "string") throw new Error(`channel ${config.id}: "dir" must name the test platform directory`);
  return expandHome(config.dir);
}

export function validateChannel(config: ChannelConfig): void {
  platformDir(config);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, { readOnFirstStart = false } = {}): ChannelAdapter {
  const every = typeof config.workingEvery === "number" ? config.workingEvery : 1_000;
  const slow = typeof config.slowPosts === "object" && config.slowPosts !== null ? (config.slowPosts as Record<string, number>) : {};
  return new TestChannel(config.id, platformDir(config), typeof config.me === "string" ? config.me : "bot", env, every, slow, readOnFirstStart);
}

interface PlatformRecord {
  id: string;
  type: string;
  at: number;
  place: string;
  person: string;
  text?: string;
  thread?: string;
  message?: string;
  emoji?: string;
  send_id?: string;
  files?: FileInfo[];
}

const POLL_MS = 300;

class TestChannel implements ChannelAdapter {
  readonly id: string;
  readonly #dir: string;
  readonly #file: string;
  readonly #me: string;
  readonly #env: ChannelEnv;
  readonly #slow: Record<string, number>;
  readonly #readOnFirstStart: boolean;
  #offset = 0;
  #timer?: NodeJS.Timeout;
  #reading: Promise<void> = Promise.resolve();
  #sink?: ChannelSink;
  readonly working: WorkingSign;

  constructor(id: string, dir: string, me: string, env: ChannelEnv, every: number, slow: Record<string, number>, readOnFirstStart: boolean) {
    this.#readOnFirstStart = readOnFirstStart;
    this.id = id;
    this.#slow = slow;
    const record = async (type: string, to: Address) => {
      if (existsSync(join(dir, "refuse-working"))) throw new Error("the test platform refuses typing");
      await appendFile(join(dir, "working.jsonl"), `${JSON.stringify({ type, to, at: Date.now() })}\n`);
    };
    this.working = { every, show: (at) => record("show", at), stop: (at) => record("stop", at) };
    this.#dir = dir;
    this.#file = join(dir, "platform.jsonl");
    this.#me = me;
    this.#env = env;
    mkdirSync(dir, { recursive: true });
  }

  get me(): PersonInfo {
    return { address: `${this.id}:@${this.#me}`, name: this.#env.botName };
  }

  /**
   * Read the platform from its start, so what came while the gateway was down is filled in; the inbox drops what it
   * already has. On the first start skip existing history unless the file takes messages for the bot before it starts.
   */
  async start(sink: ChannelSink): Promise<void> {
    this.#sink = sink;
    this.#offset = !this.#readOnFirstStart && sink.lastAlive() === undefined && existsSync(this.#file) ? (await stat(this.#file)).size : 0;
    const poll = () => {
      this.#reading = this.#reading.then(() => this.#read(sink)).catch((error) => sink.log("read failed", { error: String(error) }));
    };
    poll();
    await this.#reading;
    this.#timer = setInterval(poll, POLL_MS);
  }

  async backfill(): Promise<void> {
    // start() reads the whole platform file; nothing else is missed.
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#reading;
  }

  async #read(sink: ChannelSink): Promise<void> {
    if (!existsSync(this.#file)) return;
    const size = (await stat(this.#file)).size;
    if (size <= this.#offset) return;
    const text = (await readFile(this.#file)).subarray(this.#offset, size).toString("utf8");
    const end = text.lastIndexOf("\n");
    if (end < 0) return;
    let at = this.#offset;
    for (const line of text.slice(0, end).split("\n")) {
      const lineAt = at;
      at += Buffer.byteLength(line) + 1;
      if (!line.trim()) {
        this.#offset = at;
        continue;
      }
      const record = parseRecord(line);
      // A line a crash cut short, which the next record then ended: not a record. It is skipped, and said in the log.
      if (!record) sink.log("a line of platform.jsonl is not a record; skipped", { file: this.#file, offset: lineAt, bytes: Buffer.byteLength(line) });
      else await sink.receive(record.id, record);
      this.#offset = at;
    }
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "place" in parsed ? `${this.id}:#${parsed.place}` : undefined;
  }

  #place(name: string): PlaceInfo {
    return { address: `${this.id}:#${name}`, name, kind: name.startsWith("dm-") ? "dm" : name.startsWith("group-") ? "group" : "channel" };
  }

  #message(place: string, id: string): Address {
    return `${this.id}:#${place}/${id}`;
  }

  #parse(address: Address): { place: string; message?: string } | { person: string } {
    const rest = address.slice(this.id.length + 1);
    const place = /^#([\w-]+)(?:\/([\w-]+))?$/.exec(rest);
    if (place) return { place: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    const person = /^@([\w-]+)$/.exec(rest);
    if (person) return { person: person[1]! };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  async translate(raw: unknown): Promise<Happening[]> {
    const record = raw as PlatformRecord;
    const person: PersonInfo = record.person === this.#me ? this.me : { address: `${this.id}:@${record.person}`, name: record.person };
    const common = { at: record.at, place: this.#place(record.place), person, fromMe: record.person === this.#me, raw: record };
    const messageId = record.type === "message" ? record.id : record.message;
    const message = messageId ? { message: this.#message(record.place, messageId) } : {};
    const thread = record.thread ? { thread: this.#message(record.place, record.thread), threadRoot: this.#message(record.place, record.thread) } : {};
    const mentions = [...(record.text ?? "").matchAll(/@([\w-]+)/g)].map((match) => match[1]!);
    switch (record.type) {
      case "message":
      case "edit":
        return [
          {
            kind: record.type,
            ...common,
            ...message,
            ...thread,
            text: record.text ?? "",
            mentionsMe: mentions.includes(this.#me),
            mentions: mentions.map((name) => `${this.id}:@${name}`),
            ...(record.send_id ? { sendId: record.send_id } : {}),
            ...(record.files?.length ? { files: record.files } : {}),
          },
        ];
      case "reaction_added":
      case "reaction_removed":
        return [{ kind: record.type, ...common, ...message, text: `:${record.emoji ?? "?"}:` }];
      default:
        return [{ kind: record.type, ...common, ...message, ...(record.text !== undefined ? { text: record.text } : {}) }];
    }
  }

  async #records(): Promise<PlatformRecord[]> {
    if (!existsSync(this.#file)) return [];
    return (await readFile(this.#file, "utf8"))
      .split("\n")
      .filter((line) => line.trim())
      .flatMap((line) => parseRecord(line) ?? []);
  }

  async #append(record: Omit<PlatformRecord, "id" | "at" | "person"> & { id?: string }): Promise<PlatformRecord> {
    const full: PlatformRecord = { id: `${record.type === "message" ? "m" : "e"}-${randomUUID()}`, at: Date.now(), person: this.#me, ...record } as PlatformRecord;
    await appendRecord(this.#file, full);
    return full;
  }

  async #target(to: Address): Promise<{ place: string; thread?: string }> {
    const parsed = this.#parse(to);
    if ("person" in parsed) return { place: `dm-${parsed.person}` };
    if (!parsed.message) return { place: parsed.place };
    const target = (await this.#records()).find((record) => record.id === parsed.message);
    return { place: parsed.place, thread: target?.thread ?? parsed.message };
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const { place, thread } = await this.#target(to);
    await this.#sink?.sending(this.#place(place).address);
    const slow = this.#slow[text];
    if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
    const record = await this.#append({ type: "message", place, text, send_id: sendId, ...(thread ? { thread } : {}) });
    return { message: this.#message(place, record.id), place: this.#place(place).address, raw: record };
  }

  async findSent(to: Address, sendId: string): Promise<SentMessage | undefined> {
    const { place } = await this.#target(to);
    const record = (await this.#records()).find((item) => item.type === "message" && item.place === place && item.send_id === sendId);
    return record && { message: this.#message(place, record.id), place: this.#place(place).address, raw: record };
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("place" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    await this.#append({ type: remove ? "reaction_removed" : "reaction_added", place: parsed.place, message: parsed.message, emoji: emoji.replace(/^:|:$/g, "") });
  }

  async fetchFile(file: FileInfo): Promise<Uint8Array> {
    return readFile(resolve(this.#dir, file.url ?? ""));
  }

  /** Platform methods: post { to, text } (a message of the bot's, not through send), edit { message, text }, delete { message }, records {}. */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "records") return this.#records();
    // A message the bot posts without send, as a platform's own method for a photo or a card does.
    if (method === "post") {
      const { place, thread } = await this.#target(String(params.to ?? ""));
      await this.#sink?.sending(this.#place(place).address);
      return this.#append({ type: "message", place, text: String(params.text ?? ""), ...(thread ? { thread } : {}) });
    }
    const address = typeof params.message === "string" ? this.#parse(params.message) : undefined;
    if (!address || !("place" in address) || !address.message) throw new Error(`${method}: "message" must be a message address`);
    if (method === "edit") return this.#append({ type: "edit", place: address.place, message: address.message, text: String(params.text ?? "") });
    if (method === "delete") return this.#append({ type: "delete", place: address.place, message: address.message });
    throw new Error(`unknown method ${method}; methods: post, edit, delete, records`);
  }
}

/** A record of a line, or undefined for a line that is not one (cut short by a crash). */
function parseRecord(line: string): PlatformRecord | undefined {
  try {
    const record = JSON.parse(line) as PlatformRecord;
    return record && typeof record === "object" && typeof record.id === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}

/** The line a record starts on: a new one when a crash left the file's last line without its end. */
async function lineStart(file: string): Promise<string> {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return "";
  try {
    const { size } = await handle.stat();
    if (size === 0) return "";
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] === 0x0a ? "" : "\n";
  } finally {
    await handle.close();
  }
}

/**
 * Append a record to a platform file as one line, in one write. A last line a crash cut short is ended first, so the
 * record is never joined to it: the short line is then a line that is not a record, which readers skip.
 */
export async function appendRecord(file: string, record: object): Promise<void> {
  await appendFile(file, `${await lineStart(file)}${JSON.stringify(record)}\n`);
}

/** appendRecord, for callers that cannot wait. */
export function appendRecordSync(file: string, record: object): void {
  let start = "";
  try {
    const fd = openSync(file, "r");
    try {
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) start = "\n";
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not there yet.
  }
  appendFileSync(file, `${start}${JSON.stringify(record)}\n`);
}

/** For tests: the platform file of a test channel directory. */
export function platformFile(dir: string): string {
  return join(expandHome(dir), "platform.jsonl");
}

export function readPlatform(dir: string): PlatformRecord[] {
  const file = platformFile(dir);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as PlatformRecord);
}
