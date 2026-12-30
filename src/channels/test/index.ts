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
import { type AutomaticLine, beforePost } from "../../core/channel.ts";
import type { Choices } from "../../core/choices.ts";
import { expandHome } from "../../core/env-file.ts";
import { onceId } from "../../core/forms.ts";

function platformDir(config: ChannelConfig): string {
  if (typeof config.dir !== "string") throw new Error(`channel ${config.id}: "dir" must name the test platform directory`);
  return expandHome(config.dir);
}

export function validateChannel(config: ChannelConfig): void {
  platformDir(config);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, { readOnFirstStart = false } = {}): ChannelAdapter {
  const slow = typeof config.slowPosts === "object" && config.slowPosts !== null ? (config.slowPosts as Record<string, number>) : {};
  return new TestChannel(config.id, platformDir(config), typeof config.me === "string" ? config.me : "bot", env, slow, readOnFirstStart, config.buttons !== false);
}

export interface PlatformRecord {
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
  choices?: Choices;
  button?: string;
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
  readonly buttons?: ChannelAdapter["buttons"];

  constructor(id: string, dir: string, me: string, env: ChannelEnv, slow: Record<string, number>, readOnFirstStart: boolean, buttons: boolean) {
    this.id = id;
    if (buttons) this.buttons = () => true;
    this.#readOnFirstStart = readOnFirstStart;
    this.#slow = slow;
    const record = async (type: string, to: Address) => {
      if (existsSync(join(dir, "refuse-working"))) throw new Error("the test platform refuses typing");
      await appendFile(join(dir, "working.jsonl"), `${JSON.stringify({ type, to, at: Date.now() })}\n`);
    };
    this.working = { every: 1_000, show: (at) => record("show", at), stop: (at) => record("stop", at) };
    this.#dir = dir;
    this.#file = join(dir, "platform.jsonl");
    this.#me = me;
    this.#env = env;
    mkdirSync(dir, { recursive: true });
  }

  get me(): PersonInfo {
    return { address: `${this.id}:@${this.#me}`, name: this.#env.botName };
  }

  async start(sink: ChannelSink): Promise<void> {
    this.#sink = sink;
    this.#offset = !this.#readOnFirstStart && sink.firstStart && existsSync(this.#file) ? (await stat(this.#file)).size : 0;
    const poll = () => {
      this.#reading = this.#reading.then(() => this.#read(sink)).catch((error) => sink.log("read failed", { error: String(error) }));
    };
    poll();
    await this.#reading;
    this.#timer = setInterval(poll, POLL_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#reading;
  }

  async #read(sink: ChannelSink): Promise<void> {
    const { lines, end } = readLines(this.#file, this.#offset);
    for (const { record, at, next } of lines) {
      if (!record) sink.log("a line of platform.jsonl is not a record; skipped", { file: this.#file, offset: at, bytes: next - at - 1 });
      else await this.#receive(sink, record);
      this.#offset = next;
    }
    this.#offset = end;
  }

  async #receive(sink: ChannelSink, record: PlatformRecord): Promise<void> {
    if (record.type !== "interaction" || !record.message || onceId(record.button) === undefined) {
      await sink.receive(record.id, record);
      return;
    }
    const { thread, label } = await this.#pressed(record);
    const once = { message: this.#message(record.place, record.message), place: this.#place(record.place).address, person: `${this.id}:@${record.person}`, ...thread };
    if ((await sink.receive(record.id, record, once)) !== "first") return;
    await this.#append({ type: "update", place: record.place, message: record.message, text: `✓ ${label ?? record.button} — ${record.person}` });
  }

  async #pressed(press: PlatformRecord): Promise<{ thread?: { thread: Address }; label?: string }> {
    const on = (await this.#records()).find((each) => each.id === press.message);
    const label = on?.choices?.find((_, index) => `choice:${index + 1}` === onceId(press.button));
    return { ...(on?.thread ? { thread: { thread: this.#message(press.place, on.thread) } } : {}), ...(label !== undefined ? { label } : {}) };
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
      case "interaction": {
        if (record.button === undefined) break;
        const { thread: on, label } = await this.#pressed(record);
        return [{ kind: "interaction", ...common, ...message, ...on, text: `clicked button${label !== undefined ? ` "${label}"` : ""} (${onceId(record.button) ?? record.button})` }];
      }
    }
    return [{ kind: record.type, ...common, ...message, ...(record.text !== undefined ? { text: record.text } : {}) }];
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

  async send(to: Address, text: string, sendId: string, _line?: AutomaticLine, choices?: Choices): Promise<SentMessage> {
    const { place, thread } = await beforePost(() => this.#target(to));
    await this.#sink?.sending(this.#place(place).address);
    const slow = this.#slow[text];
    if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
    const record = await this.#append({ type: "message", place, text, send_id: sendId, ...(thread ? { thread } : {}), ...(choices ? { choices } : {}) });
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

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "records") return this.#records();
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

function parseRecord(line: string): PlatformRecord | undefined {
  try {
    const record = JSON.parse(line) as PlatformRecord;
    return record && typeof record === "object" && typeof record.id === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}

interface PlatformLine {
  record: PlatformRecord | undefined;
  at: number;
  next: number;
}

export function readLines(file: string, from: number): { lines: PlatformLine[]; end: number } {
  if (!existsSync(file)) return { lines: [], end: 0 };
  const fd = openSync(file, "r");
  let bytes: Buffer;
  try {
    const total = fstatSync(fd).size;
    if (total <= from) return { lines: [], end: total };
    bytes = Buffer.alloc(total - from);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, from + read);
      if (n === 0) break;
      read += n;
    }
    bytes = bytes.subarray(0, read);
  } finally {
    closeSync(fd);
  }
  const lines: PlatformLine[] = [];
  let start = 0;
  for (let end = bytes.indexOf(0x0a); end >= 0; start = end + 1, end = bytes.indexOf(0x0a, start)) {
    const text = bytes.subarray(start, end).toString("utf8");
    if (text.trim()) lines.push({ record: parseRecord(text), at: from + start, next: from + end + 1 });
  }
  return { lines, end: from + start };
}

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

export async function appendRecord(file: string, record: object): Promise<void> {
  await appendFile(file, `${await lineStart(file)}${JSON.stringify(record)}\n`);
}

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
  }
  appendFileSync(file, `${start}${JSON.stringify(record)}\n`);
}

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
