import { createReadStream, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Address, type ChannelAdapter, type ChannelConfig, type ChannelEnv, type ChannelSink, type FileInfo, type Happening, nestedOf, NotSent, type PersonInfo, type PlaceInfo, type SentMessage, Unclear } from "../../core/channel.ts";
import { expandHome, writeState } from "../../core/env-file.ts";
import { NoAnswer } from "../../core/not-connected.ts";
import { Addresses, normal } from "./addresses.ts";
import { Imsg, type ImsgMessage, type ImsgStatus } from "./imsg.ts";
import { plainText } from "./text.ts";

interface Raw {
  readonly message: ImsgMessage;
  readonly service?: string | null;
  readonly sendId?: string;
}

interface Outcome {
  readonly outcome: { send_state: string; status_fields?: { error?: number } | null; checked_at: string };
  readonly message: ImsgMessage;
}

interface State {
  readonly since: number;
  readonly first: number;
  readonly row: number;
}

const ALL_FROM_THE_BEGINNING = -1;
const SEND_MS = 180_000;
const AGAIN_MS = 2_000;
const JUST_BEFORE_MS = 10 * 60_000;
const LOOKED_BACK = 200;
const OUTCOME_AFTER_MS = [15_000, 45_000, 240_000];
const OUTCOME_WITHIN_MS = 24 * 60 * 60_000;
const GROUP_NAMED = 2;
const WATCH_ENDED = new Set(["watch.overflow", "error"]);

const isGroup = (chat: string) => chat.includes(";+;");
const wordsOf = (text = "") => text.replaceAll("\ufffc", "").trim();
const pause = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms).unref());

async function insist(otherwise: string, sink: ChannelSink, stopping: AbortSignal, work: () => Promise<void>): Promise<void> {
  while (!stopping.aborted) {
    try {
      return await work();
    } catch (error) {
      if (stopping.aborted) return;
      sink.log(`${otherwise}; trying again`, { error: String(error) });
      await pause(AGAIN_MS);
    }
  }
}

export function imsgOf({ id, mac }: ChannelConfig): string {
  const imsg = (mac as { imsg?: unknown } | undefined)?.imsg;
  if (typeof imsg !== "string" || !isAbsolute(expandHome(imsg))) throw new Error(`channel ${id}: "mac" must give the full path of imsg, such as { "imsg": "/opt/homebrew/bin/imsg" }`);
  return expandHome(imsg);
}

export class MacChannel extends Addresses implements ChannelAdapter {
  readonly me: PersonInfo;
  readonly #command: string;
  readonly #stateFile: string;
  #state: State | undefined;
  #imsg?: Imsg;
  #sink?: ChannelSink;
  #stopping = new AbortController();
  #queue = Promise.resolve();

  constructor(config: ChannelConfig, env: ChannelEnv) {
    super(config.id);
    this.me = { address: `${config.id}:@me`, name: env.botName, bot: true };
    this.#command = imsgOf(config);
    this.#stateFile = join(env.botDir, "channels", `${config.id}.json`);
    this.#state = readState(this.#stateFile);
  }

  async start(sink: ChannelSink): Promise<void> {
    const began = Date.now();
    const stopping = new AbortController();
    this.#stopping = stopping;
    this.#sink = sink;
    let up = false;
    const imsg = new Imsg(this.#command, {
      told: (method, params) => {
        if (method === "message") this.#inTurn((params as { message: ImsgMessage }).message, sink, stopping.signal);
        else if (WATCH_ENDED.has(method)) imsg.close(`imsg stopped watching Messages: ${JSON.stringify(params)}`);
      },
      ended: (reason) => {
        if (stopping.signal.aborted) return;
        stopping.abort(new Error(reason));
        if (up) sink.connection({ state: "gave up", reason });
      },
      log: (line) => sink.log("imsg", { line }),
    });
    this.#imsg = imsg;
    stopping.signal.addEventListener("abort", () => imsg.close(`channel ${this.id} stopped`), { once: true });
    try {
      const { database } = await imsg.ask<ImsgStatus>("status");
      if (!database.ready) throw new NoAnswer(`Messages on this Mac cannot be read: macOS does not let ${process.execPath} into ~/Library/Messages yet, or Messages was never opened (${database.error})`);
      const newest = await this.#newestRow(imsg);
      const { since, first, row } = this.#state ?? { since: began - JUST_BEFORE_MS, first: newest, row: newest };
      this.#save({ since, first, row: Math.min(row, newest) });
      await imsg.ask("watch.subscribe", { since_rowid: this.#state!.row, include_reactions: true, attachments: true });
      const { messages } = await imsg.ask<{ messages: ImsgMessage[] }>("messages.after", { since_rowid: Math.max(first, row - LOOKED_BACK, 0), limit: LOOKED_BACK });
      this.#lookBack(messages.filter(({ id, created_at }) => id <= row && Date.parse(created_at) >= since), sink, stopping.signal);
      up = true;
    } catch (error) {
      imsg.close(String(error));
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.#stopping.abort(new Error(`channel ${this.id} stopped`));
  }

  async #newestRow(imsg: Imsg): Promise<number> {
    const { chats } = await imsg.ask<{ chats: { id: number }[] }>("chats.list", { limit: 1 });
    if (!chats[0]) return ALL_FROM_THE_BEGINNING;
    const { messages } = await imsg.ask<{ messages: ImsgMessage[] }>("messages.history", { chat_id: chats[0].id, limit: 1 });
    return messages[0]?.id ?? ALL_FROM_THE_BEGINNING;
  }

  /** A watch tells only of the changes since it began: https://github.com/openclaw/imsg/blob/main/docs/json.md#edits-and-unsends */
  #lookBack(messages: readonly ImsgMessage[], sink: ChannelSink, stopping: AbortSignal): void {
    for (const message of messages) {
      if (message.edited_at ?? message.unsent_at) this.#inTurn({ ...message, type: message.unsent_at ? "unsent" : "edited" }, sink, stopping);
      if (message.is_from_me && Date.parse(message.created_at) > Date.now() - OUTCOME_WITHIN_MS) void this.#follow(message, sink, stopping);
    }
  }

  #inTurn(message: ImsgMessage, sink: ChannelSink, stopping: AbortSignal): void {
    this.#queue = this.#queue.then(async () => {
      await insist("iMessage not stored", sink, stopping, async () => {
        await this.#take(message, sink, stopping);
        if (message.type === undefined) this.#save({ row: Math.max(this.#state!.row, message.id) });
      });
    });
  }

  /** Messages can write old messages as new rows, when it syncs with iCloud: https://docs.openclaw.ai/channels/imessage/messaging */
  async #take(message: ImsgMessage, sink: ChannelSink, stopping: AbortSignal): Promise<void> {
    if (message.type === undefined && Date.parse(message.created_at) < this.#state!.since) return;
    if (message.type !== undefined && (await this.#cameSo(message, sink))) return;
    const { service } = await this.#started.ask<{ service: string | null }>("message.send_status", { guid: message.guid });
    const change = message.type === "edited" ? `edited:${message.guid}:${message.edited_at}` : `${message.type ?? "message"}:${message.guid}`;
    await sink.receive(change, { message, service } satisfies Raw);
    if (message.is_from_me && message.type === undefined) void this.#follow(message, sink, stopping);
  }

  async #cameSo({ chat_guid, guid, edited_at, unsent_at }: ImsgMessage, sink: ChannelSink): Promise<boolean> {
    const logged = (await sink.logged(this.message(chat_guid, guid))) as Raw[];
    return logged.some(({ message }) => message.guid === guid && message.edited_at === edited_at && message.unsent_at === unsent_at);
  }

  #save(change: Partial<State>): void {
    this.#state = { since: 0, first: 0, row: 0, ...this.#state, ...change };
    try {
      writeState(this.#stateFile, this.#state);
    } catch (error) {
      this.#sink?.log("iMessage state not written", { file: this.#stateFile, error: String(error) });
    }
  }

  get #started(): Imsg {
    if (this.#stopping.signal.aborted) throw new NotSent((this.#stopping.signal.reason as Error).message);
    if (!this.#imsg) throw new NotSent(`channel ${this.id} is not started`);
    return this.#imsg;
  }

  async translate(value: unknown): Promise<Happening[]> {
    if ("outcome" in (value as object)) return this.#outcomeOf(value as Outcome);
    const { message, service, sendId } = value as Raw;
    const { chat_guid, guid, is_from_me, sender, sender_name, is_reaction, reacted_to_guid, reaction_emoji, item_type, reply_to_guid, reply_to_text, reply_to_sender, poll } = message;
    const address = this.message(chat_guid, guid);
    const by = is_from_me ? { person: this.me, fromMe: true } : { ...(sender ? { person: this.#personOf(sender, sender_name, service === "iMessage") } : {}), fromMe: false };
    const about = { at: Date.parse(message.created_at), place: this.#placeOf(message), ...by, raw: value, ...this.#nested(value as Raw) };
    if (is_reaction && reacted_to_guid) return [{ ...about, kind: message.is_reaction_add ? "reaction_added" : "reaction_removed", message: this.message(chat_guid, reacted_to_guid), text: reaction_emoji ?? "" }];
    if (item_type === GROUP_NAMED) return [{ ...about, kind: "system", text: message.group_title ? `named the group "${message.group_title}"` : "took the group's name away" }];
    if (item_type) return [{ ...about, kind: "state", text: `group change ${item_type}` }];
    if (poll?.kind === "vote") return [{ ...about, kind: "state", text: "poll vote", ...(reply_to_guid ? { message: this.message(chat_guid, reply_to_guid) } : {}) }];
    if (message.type === "unsent") return [{ ...about, at: Date.parse(message.unsent_at!), kind: "delete", message: address }];
    const text = poll ? ["[poll]", poll.question, ...(poll.options ?? []).map((option) => `- ${option.text}`)].filter(Boolean).join("\n") : wordsOf(message.text);
    if (message.type === "edited") return [{ ...about, at: Date.parse(message.edited_at!), kind: "edit", message: address, text }];
    const files = (message.attachments ?? []).map(({ transfer_name, mime_type, total_bytes, original_path }): FileInfo => ({
      ...(transfer_name ? { name: transfer_name } : {}),
      ...(mime_type ? { type: mime_type } : {}),
      ...(total_bytes ? { size: total_bytes } : {}),
      ...(original_path ? { url: pathToFileURL(original_path).href } : {}),
    }));
    const unsent = message.unsent_at !== undefined;
    return [
      { ...about, kind: "message", message: address, text, ...(reply_to_guid ? { replyTo: this.message(chat_guid, reply_to_guid) } : {}), ...(reply_to_text ? { quote: { ...(reply_to_sender ? { author: normal(reply_to_sender) } : {}), text: wordsOf(reply_to_text) } } : {}), ...(files.length ? { files } : {}), ...(sendId ? { sendId } : {}), ...(unsent ? { past: true } : {}) },
      ...(unsent ? [{ ...about, at: Date.parse(message.unsent_at!), kind: "delete", message: address }] : []),
    ];
  }

  #nested(raw: Raw): { nested?: NonNullable<Happening["nested"]> } {
    const { is_reaction, reply_to_text, reply_to_sender } = raw.message;
    const without = (key: "text" | "reply_to_text") => ({ ...raw, message: { ...raw.message, [key]: undefined } });
    if (is_reaction) return nestedOf([undefined], without("text"));
    return reply_to_text ? nestedOf([reply_to_sender ? this.person(reply_to_sender) : undefined], without("reply_to_text")) : {};
  }

  #personOf(handle: string, name = normal(handle), proven = true): PersonInfo {
    return { address: this.person(handle, proven), name, bot: false };
  }

  #placeOf({ chat_guid, chat_name, participants = [] }: ImsgMessage): PlaceInfo {
    const name = chat_name || participants.join(", ");
    return { address: this.place(chat_guid), kind: isGroup(chat_guid) ? "group" : "dm", ...(name ? { name } : {}) };
  }

  #outcomeOf(raw: Outcome): Happening[] {
    const { message, outcome } = raw;
    const { send_state, status_fields, checked_at } = outcome;
    const recipient = isGroup(message.chat_guid) ? undefined : message.chat_identifier;
    const by = recipient ? { person: this.#personOf(recipient) } : {};
    const about = { at: Date.parse(checked_at), place: this.#placeOf(message), message: this.message(message.chat_guid, message.guid), ...by, fromMe: false, raw };
    if (send_state === "failed") return [{ ...about, kind: "system", text: `Messages did not deliver this message (error ${status_fields?.error ?? "unknown"})` }];
    return [{ ...about, kind: "receipt", text: send_state }];
  }

  async fetchFile({ url }: FileInfo): Promise<Readable> {
    const path = url?.startsWith("file:") ? await realpath(fileURLToPath(url)) : "";
    const attachments = await realpath(join(homedir(), "Library", "Messages", "Attachments"));
    if (!path.startsWith(`${attachments}${sep}`)) throw new Error(`not a file of Messages: ${url}`);
    return createReadStream(path);
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const parsed = this.parse(to);
    const imsg = this.#started;
    if ("space" in parsed) await this.#sink?.sending(this.place(parsed.space));
    const target = "space" in parsed ? { chat_guid: parsed.space } : { to: parsed.handle, service: "imessage", allow_sms_fallback: false };
    const { id, guid, chat_guid = "space" in parsed ? parsed.space : undefined } = await imsg.ask<{ id?: number; guid?: string; chat_guid?: string }>("send", { ...target, text: plainText(text) }, SEND_MS);
    if (id === undefined || !guid || !chat_guid) throw new Error("Messages took the message, but imsg did not find it in the chat");
    return this.#sent({ id, guid, chat_guid, is_from_me: true, created_at: new Date().toISOString() }, sendId, text);
  }

  #sent(message: ImsgMessage, sendId: string, text: string): SentMessage {
    return { message: this.message(message.chat_guid, message.guid), place: this.place(message.chat_guid), raw: { message: { ...message, text }, sendId } satisfies Raw };
  }

  async #follow(message: ImsgMessage, sink: ChannelSink, stopping: AbortSignal): Promise<void> {
    let settled = false;
    for (const wait of OUTCOME_AFTER_MS) {
      await pause(wait);
      await insist("what became of an iMessage is not known yet", sink, stopping, async () => {
        const outcome = await this.#started.ask<Outcome["outcome"]>("message.send_status", { guid: message.guid });
        settled = outcome.send_state === "failed" || outcome.send_state === "delivered";
        if (settled) await sink.store(`${outcome.send_state}:${message.guid}`, { outcome, message } satisfies Outcome);
      });
      if (settled || stopping.aborted) return;
    }
  }

  async findSent(to: Address, sendId: string, since: number, text = "", ofOtherSends: ReadonlySet<Address> = new Set()): Promise<SentMessage> {
    const parsed = this.parse(to);
    const here = ({ chat_guid, chat_identifier = "" }: ImsgMessage) => ("space" in parsed ? chat_guid === parsed.space : !isGroup(chat_guid) && normal(chat_identifier) === parsed.handle);
    const { messages } = await this.#started.ask<{ messages: ImsgMessage[] }>("messages.search", { query: plainText(text), match: "exact", limit: 100 });
    const found = messages.find((message) => message.is_from_me && here(message) && Date.parse(message.created_at) >= since && !ofOtherSends.has(this.message(message.chat_guid, message.guid)));
    if (!found) throw new Unclear("Messages does not show it");
    return this.#sent(found, sendId, text);
  }

  async react(): Promise<void> {
    throw new Error("on a Mac this channel cannot set a Tapback; say it in a message");
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method.startsWith("watch.")) throw new Error(`${method} is the channel's own: messages it gave a call would not reach you`);
    if (method === "send" && typeof params.chat_guid === "string") await this.#sink?.sending(this.place(params.chat_guid));
    return this.#started.ask(method, params, SEND_MS);
  }
}

function readState(file: string): State | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as State;
  } catch {
    return undefined;
  }
}
