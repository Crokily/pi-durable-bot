import { createHash } from "node:crypto";
import { openAsBlob, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { EventDispatcher, type HttpInstance, type HttpRequestOptions, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { Address, ChannelAdapter, ChannelConfig, ChannelEnv, ChannelSink, FileInfo, Happening, PersonInfo, PlaceInfo, SentMessage } from "../../core/channel.ts";
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";
import { keepLineBreaks } from "../markdown.ts";

// Feishu and Lark: one platform, one API, two domains (open.feishu.cn, open.larksuite.com).
// Addresses (only this file parses them):
//   place    <id>:#<chat ID>                  feishu:#oc_a0553eda9014c201e6969b478895c230  (a group or a DM: both are chats)
//   message  <id>:#<chat ID>/<message ID>     feishu:#oc_a0…/om_dc13264520392913993dd051dba21dcf
//   person   <id>:@<open ID>                  feishu:@ou_7d8a6e6df7621556ce0d21922b676706  (an app that shows only by its
//                                              app ID, as in history: feishu:@cli_…)
// A thread (a topic, 话题) is the address of its first message, as on Slack. A message is in a thread only when Feishu
// gives it a thread_id; a reply without one is a message of the chat that answers another (replyTo).

/**
 * What the inbox stores for this channel. event: an event as Feishu pushed it over the long connection (its
 * verification token taken out), with the chat of a reaction's message, which the event does not name. notice:
 * routing metadata for unknown events and read receipts, without the original body. history: a
 * message the backfill read. sent: a message this bot posted or edited, by send (with its send ID) or by call.
 */
type Raw =
  | { source: "event"; event: PushedEvent; chat?: string }
  | { source: "notice"; type: string; at?: number; chat?: string; actor?: string; messages?: string[] }
  | { source: "history"; message: ApiMessage }
  | { source: "sent"; sendId?: string; message: ApiMessage };

/** An event as Feishu pushes it (schema 2.0). */
interface PushedEvent {
  schema?: string;
  header: { event_id: string; event_type: string; create_time?: string; app_id?: string; tenant_key?: string; token?: string };
  event: any;
}

interface UserId {
  open_id?: string;
  union_id?: string;
  user_id?: string;
}

/** A message as the REST API gives it: history, get, and the answer to a send. */
interface ApiMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  msg_type?: string;
  create_time?: string;
  update_time?: string;
  deleted?: boolean;
  updated?: boolean;
  chat_id?: string;
  sender?: { id?: string; id_type?: string; sender_type?: string; tenant_key?: string };
  body?: { content?: string };
  mentions?: { key?: string; id?: string; id_type?: string; name?: string }[];
  upper_message_id?: string;
}

/** A message as the receive event gives it. */
interface EventMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  chat_id: string;
  chat_type?: string;
  message_type?: string;
  content?: string;
  create_time?: string;
  update_time?: string;
  mentions?: { key?: string; id?: UserId; name?: string; mentioned_type?: string }[];
}

/** One message in the shape this file reads, from any of the sources. */
interface Message {
  id: string;
  chat: string;
  chatType?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  type: string;
  content: string;
  at: number;
  updatedAt?: number;
  updated: boolean;
  deleted: boolean;
  /** open_id or app_id. */
  sender?: string;
  senderType?: string;
  mentions: { key: string; id?: string; name?: string; bot: boolean }[];
}

/** What the channel learned, kept in channels/<id>.json in the bot's folder. */
interface State {
  /** topics: the chat shows as topics (a topic group, or a group in topic form), as a forum of posts does. */
  chats: Record<string, { name?: string; kind?: string; topics?: boolean; description?: string; checked?: number }>;
  people: Record<string, { name?: string; bot?: boolean; checked?: number }>;
  /** The DM chat with a person, by open ID. */
  dms: Record<string, string>;
  /** The chat of a message, by message ID, for reactions, whose event names no chat. The oldest go first. */
  messages: Record<string, string>;
  /** The bot's own reactions: "<message ID> <emoji_type>" to the reaction ID, so a remove needs no list. */
  reactions: Record<string, string>;
  /**
   * Where the backfill of a chat began, in Unix ms, until it read that chat to the end: a backfill that failed or was
   * stopped starts there again, also after a restart, though newer messages were logged meanwhile.
   */
  recovering: Record<string, number>;
  /**
   * The start, in Unix ms, of every chat not found yet, kept until a backfill at start found them all; the chats whose
   * backfill ended meanwhile do not need it.
   */
  fallback?: number;
  /** Chats whose backfill ended since the fallback was kept. */
  ended?: string[];
}

const DOMAINS: Record<string, string> = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" };
/** Feishu's limit for the request body of a post or a card; a text's is 150 KB. */
const MAX_POST_BYTES = 30 * 1024;
/** How many messages the message-to-chat map keeps. */
const REMEMBER_MESSAGES = 20_000;
const REMEMBER_REACTIONS = 5_000;
/** How long a person whose name the contacts API did not give is not asked again. */
const NAME_RETRY_MS = 24 * 60 * 60_000;
/** At most this many known threads per place are read again by a backfill: one request each at least. */
const BACKFILL_THREADS = 20;
/** A known thread whose last message is this much older than where the backfill starts is not read again. */
const QUIET_THREAD_MS = 7 * 24 * 60 * 60_000;
const PAGE_SIZE = 50;
/** Token errors: invalid or expired tenant_access_token. The token is got again once. */
const TOKEN_CODES = new Set([99991661, 99991663, 99991668]);
const QUOTA_CODE = 99991403;
const RATE_CODE = 99991400;
/** Sending's own rate limit (5 messages a second to one person or group). */
const SEND_RATE_CODE = 230020;
const UNKNOWN_EMOJI_CODE = 231001;
const NO_REACTION_CODE = 231011;
const EMOJI_LIST = "https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce";

const SECRET_KEYS = ["FEISHU_APP_ID", "FEISHU_APP_SECRET"] as const;
/** How long one request may take in all, its tries included; a download only until its answer begins. */
const REQUEST_MS = 30_000;
/** A request that sends a file gets a minute more for each 5 MB it sends, as on Slack: enough down to about 0.7 Mbit/s. */
const UPLOAD_MS_PER_BYTE = 60_000 / 5_000_000;

function secretsFile(config: ChannelConfig): string {
  if (typeof config.secrets !== "string") throw new Error(`channel ${config.id}: "secrets" must name the env file with FEISHU_APP_ID and FEISHU_APP_SECRET`);
  return expandHome(config.secrets);
}

export function validateChannel(config: ChannelConfig): void {
  readSecrets(secretsFile(config), SECRET_KEYS);
  baseUrl(config);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, requestMs = REQUEST_MS): ChannelAdapter {
  return new FeishuChannel(config.id, secretsFile(config), baseUrl(config), env, requestMs);
}

/** The OpenAPI's base: feishu (the default), lark, or the https URL of a private deployment. */
function baseUrl(config: ChannelConfig): string {
  const domain = config.domain ?? "feishu";
  if (typeof domain !== "string") throw new Error(`channel ${config.id}: "domain" must be "feishu", "lark" or an https URL`);
  if (DOMAINS[domain]) return DOMAINS[domain];
  let url: URL;
  try {
    url = new URL(domain);
  } catch {
    throw new Error(`channel ${config.id}: "domain" must be "feishu", "lark" or an https URL, not ${JSON.stringify(domain)}`);
  }
  // http only on this computer, for tests.
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Error(`channel ${config.id}: "domain" must be an https URL`);
  return url.origin;
}

/** An error answer of Feishu's API: the HTTP status, Feishu's code and msg, and its hints. Never the token. */
class FeishuError extends Error {
  readonly status: number;
  readonly code: number | undefined;
  readonly feishuMessage: string;
  /** Seconds to wait, when Feishu said. */
  readonly retryAfter: number | undefined;

  constructor(what: string, status: number, code: number | undefined, msg: string, extra: string, retryAfter?: number) {
    super(`Feishu ${what}: HTTP ${status}${code !== undefined ? `, code ${code}` : ""}: ${msg}${extra}${explain(code)}`);
    this.status = status;
    this.code = code;
    this.feishuMessage = msg;
    this.retryAfter = retryAfter;
  }
}

function explain(code: number | undefined): string {
  if (code === QUOTA_CODE) {
    return ". This tenant's monthly OpenAPI calls are used up (on Feishu's free plan); they reset on the 1st of the month. Until then sends, reactions, history and downloads fail.";
  }
  if (code === RATE_CODE || code === SEND_RATE_CODE) return ". Feishu's rate limit for this API: wait, then try again.";
  return "";
}

/** The backfill stops at a quota error, so that it does not spend more calls that fail. */
const isQuota = (error: unknown) => error instanceof FeishuError && error.code === QUOTA_CODE;

export class FeishuChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #base: string;
  readonly #env: ChannelEnv;
  readonly #requestMs: number;
  readonly #stateFile: string;
  #state: State;
  #saveTimer?: NodeJS.Timeout;
  #appId?: string;
  #appSecret?: string;
  #token?: { value: string; until: number };
  #tokenWork?: Promise<string>;
  #bot?: { openId: string; name: string };
  #ws?: WSClient;
  #sink?: ChannelSink;
  /** Events are stored one after another, in the order they came. */
  #storing: Promise<unknown> = Promise.resolve();
  #refilling: Promise<void> = Promise.resolve();
  /** Aborted by stop: requests and the backfill end. */
  #stopping = new AbortController();
  /** When the last event came, in Unix ms, and when the connection dropped: where the backfill after a reconnect starts. */
  #lastEventAt = 0;
  #droppedAt?: number;
  /** Where the backfill that waits for its turn after a reconnect starts. */
  #pendingSince?: number;
  /** Lookups of people's names under way, so one person is asked once at a time. */
  readonly #lookups = new Map<string, Promise<void>>();

  constructor(id: string, secrets: string, base: string, env: ChannelEnv, requestMs = REQUEST_MS) {
    this.id = id;
    this.#secrets = secrets;
    this.#base = base;
    this.#env = env;
    this.#requestMs = requestMs;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
    this.#state = readState(this.#stateFile);
  }

  get me(): PersonInfo | undefined {
    return this.#bot ? { address: this.person(this.#bot.openId), name: this.#bot.name, bot: true } : undefined;
  }

  // ---- Connect ----

  /**
   * Get a token and the bot's identity, then open the long connection with the SDK's WSClient. The SDK acks each event
   * only after the dispatcher's invoke returns, and acks 500 when it throws, so Feishu pushes the event again; invoke
   * returns once the event is stored.
   */
  async start(sink: ChannelSink): Promise<void> {
    const secrets = readSecrets(this.#secrets, SECRET_KEYS);
    this.#appId = secrets.FEISHU_APP_ID!.trim();
    this.#appSecret = secrets.FEISHU_APP_SECRET!;
    if (!/^cli_[0-9a-fA-F]{16}$/.test(this.#appId)) throw new Error(`FEISHU_APP_ID in ${this.#secrets} is not an app ID (cli_ and 16 hex digits)`);
    this.#stopping = new AbortController();
    this.#token = undefined;
    this.#sink = sink;
    try {
      await this.#tenantToken();
    } catch (error) {
      const host = new URL(this.#base).hostname;
      throw new Error(
        `Feishu at ${host} does not take the app ${this.#appId} (${error instanceof Error ? error.message : String(error)}); check FEISHU_APP_ID and FEISHU_APP_SECRET in ${this.#secrets}, and "domain": "lark" in bot.json for a Lark app (larksuite.com)`,
      );
    }
    const info = (await this.#api("GET", "/bot/v3/info", {}, { whole: true })) as { bot?: { open_id?: string; app_name?: string } };
    if (!info.bot?.open_id) throw new Error("Feishu did not say who the bot is: turn on the bot ability of the app (Features → Bot) and publish a version");
    this.#bot = { openId: info.bot.open_id, name: info.bot.app_name ?? this.#env.botName };
    // Where the backfill starts in each known place, read and kept before the connection opens: live messages logged
    // after this must not move it past messages that came while the bot was down. A place with nothing logged, or not
    // known yet, starts at the last time the gateway ran. An earlier start kept by a backfill that did not end wins. A
    // fallback kept by a backfill that did not find every place is the start of every place logged since: it may have
    // been one of them. A place whose backfill ended since then, with no time logged (it was empty, or the log does not
    // list it), starts at the last time the gateway ran, as the fallback no longer covers it. A start that cannot be
    // kept fails the start. On the first start there is nothing to fill.
    const lastAlive = sink.lastAlive();
    if (lastAlive !== undefined) {
      const state = this.#state;
      const timed = new Set<string>();
      for (const place of await sink.places()) {
        const chat = this.#chatOf(place);
        const newest = chat ? await sink.newestMessage(place) : undefined;
        if (!chat || !newest) continue;
        const at = (await sink.logged(newest).catch(() => [])).map((raw) => this.#timeOfRaw(raw, newest)).find((time) => time !== undefined);
        if (at === undefined) continue;
        timed.add(chat);
        state.recovering[chat] = Math.min(at, state.recovering[chat] ?? Infinity);
        if (state.fallback !== undefined && !state.ended?.includes(chat)) state.recovering[chat] = Math.min(state.recovering[chat], state.fallback);
      }
      for (const chat of state.ended ?? []) if (!timed.has(chat)) state.recovering[chat] = Math.min(lastAlive, state.recovering[chat] ?? Infinity);
      state.fallback = Math.min(state.fallback ?? Infinity, lastAlive);
      writeState(this.#stateFile, state);
    }
    await this.#connect(sink);
  }

  async #connect(sink: ChannelSink): Promise<void> {
    const logger = quietLogger(sink.log);
    const opened = Promise.withResolvers<void>();
    const ws = new WSClient({
      appId: this.#appId!,
      appSecret: this.#appSecret!,
      domain: this.#base,
      logger,
      loggerLevel: LoggerLevel.warn,
      httpInstance: fetchInstance(),
      source: "pots",
      onReady: () => opened.resolve(),
      onError: (error) => {
        opened.reject(new Error(`Feishu's long connection failed: ${error.message}. In the developer console, under Events & Callbacks, the subscription mode must be "long connection".`));
        sink.log("Feishu's long connection failed, and it will not reconnect", { error: error.message });
      },
      onReconnecting: () => {
        this.#droppedAt ??= this.#lastEventAt || Date.now();
        sink.log("long connection dropped; connecting again");
      },
      onReconnected: () => {
        // Feishu does not say it keeps events for a long connection that is down: read what came meanwhile, from a
        // minute before the last event before the drop.
        const since = (this.#droppedAt ?? Date.now()) - 60_000;
        this.#droppedAt = undefined;
        sink.log("long connection reconnected");
        // One backfill waits at most: reconnects that come while it waits join it, from the earliest drop.
        if (this.#pendingSince !== undefined) {
          this.#pendingSince = Math.min(this.#pendingSince, since);
          return;
        }
        this.#pendingSince = since;
        this.#refilling = this.#refilling
          .then(async () => {
            const from = this.#pendingSince ?? since;
            this.#pendingSince = undefined;
            // A chat the backfill at start has not read yet starts at the fallback, while there is one.
            const state = this.#state;
            await this.#backfill(sink, (chat) => (state.fallback !== undefined && !state.ended?.includes(chat) ? Math.min(from, state.fallback) : from));
          })
          .catch((error) => sink.log("backfill failed", { error: String(error) }));
      },
    });
    this.#ws = ws;
    const dispatcher = new Dispatcher((data) => this.#take(sink, data as PushedEvent), logger);
    await ws.start({ eventDispatcher: dispatcher });
    await opened.promise;
  }

  /** Take no more events, then store the ones already taken before stop ends. */
  async stop(): Promise<void> {
    const ws = this.#ws;
    this.#ws = undefined;
    ws?.close({ force: true });
    this.#stopping.abort();
    await this.#storing.catch(() => {});
    await this.#refilling.catch(() => {});
    this.#flushState();
  }

  /**
   * One pushed event: store it, after the ones before it, and only then return, so the SDK acks it. A failed store
   * throws: the SDK acks 500, and Feishu pushes the event again. A card click's answer is {}: the card stays as it is.
   */
  #take(sink: ChannelSink, pushed: PushedEvent): Promise<unknown> {
    this.#lastEventAt = Date.now();
    const work = this.#storing.then(async () => {
      const stored = await this.#toStore(pushed);
      if (!stored) return undefined;
      await sink.receive(stored.id, stored.raw);
      return pushed.header?.event_type === "card.action.trigger" ? {} : undefined;
    });
    this.#storing = work.catch((error: unknown) => sink.log("event not stored; Feishu pushes it again", { error: String(error) }));
    return work;
  }

  /** The event ID and raw event to store for a pushed event, or undefined for one that is not stored. */
  async #toStore(pushed: PushedEvent): Promise<{ id: string; raw: Raw } | undefined> {
    const type = pushed?.header?.event_type;
    if (!type || !pushed.header.event_id) return undefined;
    if (pushed.event == null) return { id: `${type}:${pushed.header.event_id}`, raw: this.#notice(type, pushed.header.create_time, {}) };
    // Tokens stay out of the log: the verification token, and a card click's token for updating the card (30 minutes).
    const { token: _token, ...header } = pushed.header;
    const { token: _cardToken, ...body } = (pushed.event ?? {}) as Record<string, unknown>;
    const event = { ...pushed, header, event: type === "card.action.trigger" ? body : pushed.event };
    const e = pushed.event ?? {};
    switch (type) {
      case "im.message.receive_v1": {
        const message = e.message as EventMessage;
        this.#learn(fromEvent(e));
        // Feishu may push one message twice with two event IDs: the message ID is the event ID, also for the backfill.
        return { id: `message:${message.message_id}`, raw: { source: "event", event } };
      }
      case "im.message.recalled_v1":
        return { id: `recalled:${e.message_id}`, raw: { source: "event", event } };
      case "im.message.reaction.created_v1":
      case "im.message.reaction.deleted_v1": {
        const chat = await this.#chatOfMessage(e.message_id);
        const who = e.user_id?.open_id ?? e.app_id ?? e.operator_type ?? "?";
        const what = type.endsWith("created_v1") ? "created" : "deleted";
        return { id: `reaction:${what}:${e.message_id}:${who}:${e.reaction_type?.emoji_type}:${e.action_time}`, raw: { source: "event", event, ...(chat ? { chat } : {}) } };
      }
      case "card.action.trigger":
        return { id: `card:${header.event_id}`, raw: { source: "event", event } };
      case "im.chat.member.bot.added_v1":
      case "im.chat.member.bot.deleted_v1":
      case "im.chat.member.user.added_v1":
      case "im.chat.member.user.deleted_v1":
      case "im.chat.member.user.withdrawn_v1":
      case "im.chat.updated_v1":
      case "im.chat.disbanded_v1":
        this.#learnChatEvent(type, e);
        return { id: `${type}:${header.event_id}`, raw: { source: "event", event } };
      default:
        return { id: `${type}:${header.event_id}`, raw: this.#notice(type, header.create_time, e) };
    }
  }

  /** Unknown events retain routing metadata only, never the pushed body or token. */
  #notice(type: string, createTime: string | undefined, e: any): Extract<Raw, { source: "notice" }> {
    const read = type === "im.message.message_read_v1";
    const at = Number(read ? e.reader?.read_time ?? createTime : createTime);
    const chat = e.chat_id ?? e.message?.chat_id;
    const actor = e.operator_id?.open_id ?? e.operator?.open_id ?? e.user_id?.open_id ?? e.user?.open_id ?? e.sender?.sender_id?.open_id ?? e.reader?.reader_id?.open_id;
    const messages =
      read && Array.isArray(e.message_id_list) ? [...new Set<string>(e.message_id_list.filter((id: unknown) => typeof id === "string" && /^om_[A-Za-z0-9_]+$/.test(id)))] : [];
    return {
      source: "notice",
      type,
      ...(Number.isFinite(at) && at > 0 && at <= 8.64e15 ? { at } : {}),
      ...(typeof chat === "string" && /^oc_[A-Za-z0-9_]+$/.test(chat) ? { chat } : {}),
      ...(typeof actor === "string" && /^ou_[A-Za-z0-9_]+$/.test(actor) ? { actor } : {}),
      ...(messages.length ? { messages } : {}),
    };
  }

  #translateNotice(raw: Extract<Raw, { source: "notice" }>, receivedAt: number): Happening[] {
    const read = raw.type === "im.message.message_read_v1";
    const person = raw.actor ? { address: this.person(raw.actor) } : undefined;
    return (raw.messages ?? [undefined]).map((messageId) => {
      const chat = raw.chat ?? (messageId ? this.#state.messages[messageId] : undefined) ?? (read && raw.actor ? this.#state.dms[raw.actor] : undefined);
      const known = chat ? this.#state.chats[chat] : undefined;
      const place: PlaceInfo | undefined = chat ? { address: this.place(chat), kind: known?.kind === "p2p" || read ? "dm" : known?.topics ? "forum" : "channel" } : undefined;
      return {
        kind: read ? "receipt" : "other",
        platformEvent: raw.type,
        ...(read ? { receiptStatus: "read" as const } : {}),
        at: raw.at ?? receivedAt,
        ...(place ? { place } : {}),
        ...(person ? { person } : {}),
        ...(chat && messageId ? { message: this.message(chat, messageId) } : {}),
        fromMe: person !== undefined && person.address === this.me?.address,
      };
    });
  }

  /**
   * The chat of a message, for a reaction: from what this channel learned, or else from Feishu (one request, which
   * counts against the quota). Undefined when Feishu does not say.
   */
  async #chatOfMessage(messageId: string): Promise<string | undefined> {
    const known = this.#state.messages[messageId];
    if (known) return known;
    try {
      // In the line of events to store: it must end, also when Feishu does not answer or the channel stops.
      const signal = AbortSignal.any([this.#stopping.signal, AbortSignal.timeout(10_000)]);
      const data = (await this.#api("GET", `/im/v1/messages/${encodeURIComponent(messageId)}`, {}, { signal })) as { items?: ApiMessage[] };
      const chat = data.items?.[0]?.chat_id;
      if (chat) this.#rememberMessage(messageId, chat);
      return chat;
    } catch (error) {
      this.#sink?.log("message's chat not found", { message: messageId, error: String(error) });
      return undefined;
    }
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  // ---- Addresses ----

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "chat" in parsed ? this.place(parsed.chat) : undefined;
  }

  place(chat: string): Address {
    return `${this.id}:#${chat}`;
  }

  message(chat: string, message: string): Address {
    return `${this.id}:#${chat}/${message}`;
  }

  person(id: string): Address {
    return `${this.id}:@${id}`;
  }

  #parse(address: Address): { chat: string; message?: string } | { user: string } {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#(oc_[\w-]+)(?:\/(om_[\w-]+))?$/.exec(rest);
    if (place) return { chat: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    const person = /^@((?:ou|cli|on)_[\w-]+)$/.exec(rest);
    if (person) return { user: person[1]! };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  #chatOf(address: Address): string | undefined {
    try {
      const parsed = this.#parse(address);
      return "chat" in parsed ? parsed.chat : undefined;
    } catch {
      return undefined;
    }
  }

  /** The time of a logged message's raw event, in Unix ms: its create_time. */
  #timeOfRaw(value: unknown, address: Address): number | undefined {
    const message = messageOfRaw(value);
    if (!message || !address.endsWith(`/${message.message_id}`)) return undefined;
    const at = Number(message.create_time);
    return Number.isFinite(at) && at > 0 ? at : undefined;
  }

  // ---- Translate ----

  /** receivedAt: the time of an event that has none of its own, also when it is translated again after a restart. */
  async translate(value: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    const raw = value as Raw;
    if (raw.source === "history") {
      const message = fromApi(raw.message, receivedAt);
      if (message.deleted) {
        // Recalled while the bot was down.
        return [
          {
            kind: "delete",
            at: message.updatedAt ?? message.at,
            place: await this.#placeInfo(message.chat),
            message: this.message(message.chat, message.id),
            fromMe: false,
            placeholder: recallLine(undefined),
            raw: raw.message,
          },
        ];
      }
      if (message.type === "system") return [await this.#message("system", message, raw.message)];
      return [await this.#message(message.updated ? "edit" : "message", message, raw.message)];
    }
    if (raw.source === "sent") {
      const message = fromApi(raw.message, receivedAt);
      return [await this.#message(message.updated ? "edit" : "message", message, raw.message, raw.sendId)];
    }
    if (raw.source === "notice") return this.#translateNotice(raw, receivedAt);
    const { header, event: e } = raw.event;
    const at = Number(header.create_time) || receivedAt;
    switch (header.event_type) {
      case "im.message.receive_v1": {
        const message = fromEvent(e, at);
        return [await this.#message(message.type === "system" ? "system" : "message", message, e)];
      }
      case "im.message.recalled_v1": {
        const chat = e.chat_id as string;
        return [
          {
            kind: "delete",
            at: Number(e.recall_time) || at,
            place: await this.#placeInfo(chat),
            message: this.message(chat, e.message_id),
            fromMe: false,
            ...(e.recall_type ? { text: `recalled (${e.recall_type})` } : {}),
            placeholder: recallLine(e.recall_type),
            raw: e,
          },
        ];
      }
      case "im.message.reaction.created_v1":
      case "im.message.reaction.deleted_v1": {
        const chat = raw.chat;
        const by = await this.#operator(e);
        return [
          {
            kind: header.event_type.includes("created") ? "reaction_added" : "reaction_removed",
            at: Number(e.action_time) || at,
            ...(chat ? { place: await this.#placeInfo(chat), message: this.message(chat, e.message_id) } : {}),
            ...(by ? { person: by } : {}),
            fromMe: by?.address === this.me?.address,
            text: e.reaction_type?.emoji_type ?? "?",
            raw: e,
          },
        ];
      }
      case "im.chat.member.bot.added_v1":
      case "im.chat.member.bot.deleted_v1": {
        const by = e.operator_id?.open_id ? await this.#personInfo(e.operator_id.open_id) : undefined;
        const added = header.event_type.includes("added");
        return [
          {
            kind: added ? "join" : "leave",
            at,
            place: await this.#placeInfo(e.chat_id, e.name),
            ...(this.me ? { person: this.me } : {}),
            // Someone else added or removed the bot.
            fromMe: !by,
            ...(by ? { text: `${added ? "added" : "removed"} by ${by.name ?? by.address} (${by.address})` } : {}),
            raw: e,
          },
        ];
      }
      case "im.chat.member.user.added_v1":
      case "im.chat.member.user.deleted_v1":
      case "im.chat.member.user.withdrawn_v1": {
        const type = header.event_type;
        const joined = type.includes("added");
        const by = e.operator_id?.open_id ? await this.#personInfo(e.operator_id.open_id) : undefined;
        const place = await this.#placeInfo(e.chat_id, e.name);
        const users = (e.users ?? []) as { name?: string; user_id?: UserId }[];
        return Promise.all(
          users.map(async (user): Promise<Happening> => {
            const id = user.user_id?.open_id;
            if (id && user.name) this.#knowName(id, user.name);
            const person = id ? await this.#personInfo(id) : undefined;
            const done = joined ? "added" : type.includes("withdrawn") ? "invitation withdrawn" : "removed";
            const other = by && by.address !== person?.address;
            return {
              kind: joined ? "join" : "leave",
              at,
              place,
              ...(person ? { person } : {}),
              fromMe: false,
              ...(other || type.includes("withdrawn") ? { text: `${done}${other ? ` by ${by.name ?? by.address} (${by.address})` : ""}` } : {}),
              raw: e,
            };
          }),
        );
      }
      case "im.chat.updated_v1": {
        const by = e.operator_id?.open_id ? await this.#personInfo(e.operator_id.open_id) : undefined;
        const text = chatChanges(e.before_change ?? {}, e.after_change ?? {}, (id) => this.person(id));
        return [{ kind: "system", at, place: await this.#placeInfo(e.chat_id), ...(by ? { person: by } : {}), fromMe: by?.address === this.me?.address, text, raw: e }];
      }
      case "im.chat.disbanded_v1": {
        const by = e.operator_id?.open_id ? await this.#personInfo(e.operator_id.open_id) : undefined;
        return [{ kind: "system", at, place: await this.#placeInfo(e.chat_id, e.name), ...(by ? { person: by } : {}), fromMe: false, text: "disbanded the group", raw: e }];
      }
      case "card.action.trigger":
        // A callback's create_time is in microseconds.
        return [await this.#interaction(e, Math.floor(Number(header.create_time) / 1000) || receivedAt)];
      default:
        return this.#translateNotice(this.#notice(header.event_type, header.create_time, e ?? {}), receivedAt);
    }
  }

  async #message(kind: "message" | "edit" | "system", m: Message, raw: unknown, sendId?: string): Promise<Happening> {
    this.#learn(m);
    const root = m.threadId ? (m.rootId ?? m.id) : undefined;
    const thread = root ? this.message(m.chat, root) : undefined;
    // Inside a thread, a message answers its first message unless it answers another one.
    const answered = m.parentId && m.parentId !== root ? m.parentId : undefined;
    const mine = (id: string | undefined) => id !== undefined && (id === this.#bot?.openId || id === this.#appId);
    const person = m.sender ? await this.#personInfo(m.sender, m.senderType) : undefined;
    const mentions = m.mentions.filter((each) => each.id);
    const text = kind === "system" ? systemText(m.content) : await this.#text(m);
    return {
      kind,
      at: kind === "edit" ? (m.updatedAt ?? m.at) : m.at,
      place: await this.#placeInfo(m.chat, undefined, m.chatType),
      message: this.message(m.chat, m.id),
      ...(thread ? { thread, threadRoot: thread } : {}),
      ...(answered ? { replyTo: this.message(m.chat, answered) } : {}),
      ...(person ? { person } : {}),
      fromMe: sendId !== undefined || mine(m.sender),
      mentionsMe: mentions.some((each) => mine(each.id)),
      text,
      ...(mentions.length ? { mentions: [...new Set(mentions.map((each) => this.person(each.id!)))] } : {}),
      ...files(m),
      ...(sendId ? { sendId } : {}),
      raw,
    };
  }

  /** A message's text, by its type; mentions as @name. */
  async #text(m: Message): Promise<string> {
    let content: any;
    try {
      content = JSON.parse(m.content || "{}");
    } catch {
      return m.content;
    }
    const names = new Map(m.mentions.map((each) => [each.key, each.name ?? each.id ?? each.key]));
    const named = (text: string) => text.replace(/@_user_\d+|@_all/g, (key) => (key === "@_all" ? "@all" : names.has(key) ? `@${names.get(key)}` : key));
    return named(messageText(m.type, content, (id) => this.#state.people[id]?.name));
  }

  /**
   * A click on a card's button, or a form's submission. The text names the action, its value and the form's fields;
   * the card's message is in open_message_id. The answer to Feishu was {}: the card stays as it is.
   */
  async #interaction(e: any, at: number): Promise<Happening> {
    const chat = e.context?.open_chat_id as string | undefined;
    const messageId = e.context?.open_message_id as string | undefined;
    const by = e.operator?.open_id ? await this.#personInfo(e.operator.open_id) : undefined;
    const action = e.action ?? {};
    const lines: string[] = [];
    const what = action.form_value ? "submitted a form" : `used ${action.tag ?? "a component"}`;
    lines.push(`${what}${action.name ? ` ${JSON.stringify(action.name)}` : ""}${action.value !== undefined ? ` with value ${JSON.stringify(action.value)}` : ""}`);
    if (action.option !== undefined) lines.push(`chose: ${JSON.stringify(action.option)}`);
    if (action.options !== undefined) lines.push(`chose: ${JSON.stringify(action.options)}`);
    if (action.input_value !== undefined) lines.push(`typed: ${String(action.input_value)}`);
    if (action.checked !== undefined) lines.push(`checked: ${String(action.checked)}`);
    for (const [field, value] of Object.entries(action.form_value ?? {})) {
      lines.push(`${field}: ${(typeof value === "string" ? value || "(empty)" : JSON.stringify(value)).replace(/\r?\n/g, "\n  ")}`);
    }
    return {
      kind: "interaction",
      at,
      ...(chat ? { place: await this.#placeInfo(chat) } : {}),
      ...(chat && messageId ? { message: this.message(chat, messageId) } : {}),
      ...(by ? { person: by } : {}),
      fromMe: false,
      text: lines.join("\n"),
      raw: e,
    };
  }

  /** Who reacted: a person by open ID, or an app by app ID. */
  async #operator(e: any): Promise<PersonInfo | undefined> {
    if (e.operator_type === "app" || (!e.user_id?.open_id && e.app_id)) return this.#personInfo(e.app_id, "app");
    return e.user_id?.open_id ? this.#personInfo(e.user_id.open_id) : undefined;
  }

  /**
   * A person by open ID, or an app by app ID. A person's name comes from what the channel learned (mentions, member
   * events) or from the contacts API, which does not count against the quota; a name it does not give is asked again
   * a day later at the soonest. Never fails.
   */
  async #personInfo(id: string, type?: string): Promise<PersonInfo> {
    if (id === this.#bot?.openId || id === this.#appId) return this.me!;
    const bot = type === "app" || type === "bot" || id.startsWith("cli_");
    const known = this.#state.people[id];
    if (!known?.name && !bot && id.startsWith("ou_") && !(known?.checked && Date.now() - known.checked < NAME_RETRY_MS)) {
      let lookup = this.#lookups.get(id);
      if (!lookup) {
        lookup = this.#lookUpPerson(id).finally(() => this.#lookups.delete(id));
        this.#lookups.set(id, lookup);
      }
      await lookup;
    }
    const name = this.#state.people[id]?.name;
    return { address: this.person(id), ...(name ? { name } : {}), ...(bot ? { bot: true } : {}) };
  }

  async #lookUpPerson(id: string): Promise<void> {
    try {
      const data = (await this.#api("GET", `/contact/v3/users/${encodeURIComponent(id)}`, { user_id_type: "open_id" }, { signal: AbortSignal.timeout(5000) })) as {
        user?: { name?: string; en_name?: string; nickname?: string };
      };
      const name = data.user?.name || data.user?.nickname || data.user?.en_name;
      this.#state.people[id] = { ...this.#state.people[id], ...(name ? { name } : {}), checked: Date.now() };
    } catch (error) {
      this.#state.people[id] = { ...this.#state.people[id], checked: Date.now() };
      this.#env.log("person's name not found", { person: id, error: String(error) });
    }
    this.#save();
  }

  /**
   * A chat as a place: a group is a "channel" (a named group, as a Slack channel is), a DM is "dm". A group's name
   * comes from the chat API once (it counts against the quota) and is kept; im.chat.updated_v1 keeps it current.
   */
  async #placeInfo(chat: string, name?: string, chatType?: string): Promise<PlaceInfo> {
    const known = (this.#state.chats[chat] ??= {});
    if (name && known.name !== name) {
      known.name = name;
      this.#save();
    }
    if (chatType && known.kind !== chatType) {
      known.kind = chatType;
      this.#save();
    }
    if (known.kind !== "p2p" && (known.name === undefined || known.topics === undefined) && !(known.checked && Date.now() - known.checked < NAME_RETRY_MS)) {
      try {
        const data = (await this.#api("GET", `/im/v1/chats/${encodeURIComponent(chat)}`, {}, { signal: AbortSignal.timeout(5000) })) as {
          name?: string;
          description?: string;
          chat_mode?: string;
          group_message_type?: string;
        };
        if (data.name !== undefined) known.name = data.name;
        if (data.description !== undefined) known.description = data.description;
        if (data.chat_mode) known.kind = data.chat_mode;
        known.topics = data.chat_mode === "topic" || data.group_message_type === "thread";
      } catch (error) {
        this.#env.log("chat not found", { chat, error: String(error) });
      }
      known.checked = Date.now();
      this.#save();
    }
    const dm = known.kind === "p2p";
    const shown = dm ? this.#dmName(chat) : known.name;
    return { address: this.place(chat), kind: dm ? "dm" : known.topics ? "forum" : "channel", ...(shown ? { name: shown } : {}), ...(!dm && known.description !== undefined ? { description: known.description } : {}) };
  }

  /** A DM's name: the person in it, when the channel knows who. */
  #dmName(chat: string): string | undefined {
    const person = Object.entries(this.#state.dms).find(([, each]) => each === chat)?.[0];
    return person ? this.#state.people[person]?.name : undefined;
  }

  // ---- What the channel learns ----

  /** From a message: its chat, the chat's kind, the DM with its sender, and the names of the people it mentions. */
  #learn(m: Message): void {
    this.#rememberMessage(m.id, m.chat);
    const chat = (this.#state.chats[m.chat] ??= {});
    if (m.chatType && chat.kind !== m.chatType) chat.kind = m.chatType;
    if (m.chatType === "p2p" && m.sender?.startsWith("ou_") && m.sender !== this.#bot?.openId) this.#state.dms[m.sender] = m.chat;
    // A DM not found yet while the fallback is kept (the chat list has no DMs): it keeps the fallback as its own start,
    // and the backfill under way reads it.
    const { fallback, ended, recovering } = this.#state;
    if (chat.kind === "p2p" && fallback !== undefined && !ended?.includes(m.chat) && recovering[m.chat] === undefined) recovering[m.chat] = fallback;
    // Other bots too: their apps have no contact to look up, so a mention is where their name shows.
    for (const mention of m.mentions) if (mention.id && mention.name && mention.id !== this.#bot?.openId) this.#knowName(mention.id, mention.name);
    this.#save();
  }

  #learnChatEvent(type: string, e: any): void {
    const chat = (this.#state.chats[e.chat_id] ??= {});
    if (type === "im.chat.updated_v1") {
      const after = e.after_change ?? {};
      if (typeof after.name === "string") chat.name = after.name;
      if (typeof after.description === "string") chat.description = after.description;
      if (typeof after.group_message_type === "string") chat.topics = chat.kind === "topic" || after.group_message_type === "thread";
    } else if (typeof e.name === "string" && e.name) chat.name = e.name;
    if (type.includes(".bot.") || type.includes(".user.")) chat.kind ??= "group";
    for (const user of e.users ?? []) if (user.user_id?.open_id && user.name) this.#knowName(user.user_id.open_id, user.name);
    this.#save();
  }

  #knowName(id: string, name: string): void {
    const known = this.#state.people[id];
    if (known?.name === name) return;
    this.#state.people[id] = { ...known, name };
    this.#save();
  }

  #rememberMessage(message: string, chat: string): void {
    const map = this.#state.messages;
    if (map[message] === chat) return;
    delete map[message];
    map[message] = chat;
    const keys = Object.keys(map);
    for (let i = 0; i < keys.length - REMEMBER_MESSAGES; i++) delete map[keys[i]!];
    this.#save();
  }

  /** Write the state file a second after a change, so a busy chat writes it once a second at most. */
  #save(): void {
    // A stopped channel writes no more: a channel started in its place keeps the same file. stop writes it once last.
    if (this.#saveTimer || this.#stopping.signal.aborted) return;
    this.#saveTimer = setTimeout(() => this.#flushState(), 1000);
    this.#saveTimer.unref();
  }

  #flushState(): void {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    try {
      writeState(this.#stateFile, this.#state);
    } catch (error) {
      this.#env.log("could not keep what the channel learned", { error: String(error) });
    }
  }

  // ---- Backfill ----

  /**
   * Store the messages that came while the bot was down: in every chat the bot is in, and in every DM the log knows.
   * Each place starts at its newest message that was logged when the channel started; a place with nothing logged
   * starts at the last time the gateway ran. Nothing on the first start. Oldest first in each chat.
   */
  async backfill(sink: ChannelSink): Promise<void> {
    const lastAlive = sink.lastAlive();
    if (lastAlive === undefined) return;
    const state = this.#state;
    // One backfill at a time, with the one after a reconnect, and stop waits for it. Each known place starts where the
    // start kept it; the fallback stays until a backfill found every place.
    const work = this.#refilling.then(() => this.#backfill(sink, (chat) => state.recovering[chat] ?? state.fallback ?? lastAlive));
    this.#refilling = work.then(() => {}, () => {});
    if (!(await work)) return;
    delete state.fallback;
    delete state.ended;
    this.#save();
  }

  /** True when every place was found: then a place not read to the end has its own start kept. */
  async #backfill(sink: ChannelSink, startOf: (chat: string) => number): Promise<boolean> {
    const signal = this.#stopping.signal;
    let added = 0;
    const chats = new Set<string>();
    // Each chat's start is kept before any of it is read, and dropped once it is read to the end. An earlier start kept
    // by a backfill that did not end wins.
    const recovering = this.#state.recovering;
    const from = (chat: string) => Math.min(startOf(chat), recovering[chat] ?? Infinity);
    const keep = (chat: string) => {
      if (chats.has(chat)) return;
      chats.add(chat);
      recovering[chat] = from(chat);
    };
    try {
      // Every place the log knows is kept first, so a failing chat list loses none of them. DMs are read from here (the
      // chat list has groups only); groups only when the chat list has them: a group the bot left is not read, as each
      // read costs a request.
      for (const place of await sink.places()) {
        const chat = this.#chatOf(place);
        if (!chat) continue;
        recovering[chat] = from(chat);
        const kind = this.#state.chats[chat]?.kind;
        if (kind === "p2p" || kind === undefined) keep(chat);
      }
      // DMs with a start of their own that the log did not list: found live while a backfill was under way.
      const dms = () => {
        for (const chat of Object.keys(recovering)) if (!chats.has(chat) && this.#state.chats[chat]?.kind === "p2p") keep(chat);
      };
      dms();
      const known = [...Object.keys(recovering)].filter((chat) => !chats.has(chat));
      this.#flushState();
      for (let pageToken: string | undefined; ; ) {
        const page = (await this.#api("GET", "/im/v1/chats", { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) }, { signal })) as {
          items?: { chat_id: string; name?: string; description?: string; chat_mode?: string }[];
          has_more?: boolean;
          page_token?: string;
        };
        for (const chat of page.items ?? []) {
          keep(chat.chat_id);
          const known = (this.#state.chats[chat.chat_id] ??= {});
          if (chat.name !== undefined) known.name = chat.name;
          if (chat.description !== undefined) known.description = chat.description;
          // The chat list has groups only.
          known.kind = chat.chat_mode ?? (known.kind === "p2p" ? known.kind : "group");
          if (chat.chat_mode === "topic") known.topics = true;
        }
        this.#flushState();
        if (page.has_more === true && !page.page_token) throw new Error("Feishu said there are more chats but gave no page token");
        if (!page.has_more) break;
        pageToken = page.page_token;
      }
      // A group left unfinished that is no longer in the chat list: the bot is not in it any more.
      for (const chat of known) if (!chats.has(chat)) delete recovering[chat];
      // A Set's loop also reaches the chats added to it while it runs.
      for (const chat of chats) {
        if (signal.aborted) return false;
        try {
          const done = await this.#backfillChat(sink, chat, recovering[chat] ?? startOf(chat), signal);
          added += done.added;
          if (done.complete) {
            delete recovering[chat];
            const state = this.#state;
            if (state.fallback !== undefined && !state.ended?.includes(chat)) (state.ended ??= []).push(chat);
          }
          this.#save();
        } catch (error) {
          if (isQuota(error) || signal.aborted) throw error;
          sink.log("backfill skipped a place", { chat, error: String(error) });
        }
        dms();
      }
    } catch (error) {
      if (signal.aborted) return false;
      if (isQuota(error)) {
        sink.log("backfill stopped: the monthly API quota is used up", { messages: added, error: String(error) });
        return false;
      }
      throw error;
    }
    if (signal.aborted) return false;
    sink.log("backfill done", { messages: added });
    return true;
  }

  /**
   * One chat from `since` on, all pages, oldest first. Then its threads: those whose first message the listing gave,
   * and at most BACKFILL_THREADS threads the log knows there that were active in the week before, the most recent
   * first. A thread is read from its newest
   * message back to `since`, since Feishu takes no time range for threads. Older threads that got replies are missed.
   */
  async #backfillChat(sink: ChannelSink, chat: string, since: number, signal: AbortSignal): Promise<{ added: number; complete: boolean }> {
    // Read first, then store in the order the messages were written, topics' replies among the chat's messages.
    const found: ApiMessage[] = [];
    let complete = true;
    const threads = new Set<string>();
    for (let pageToken: string | undefined; ; ) {
      const page = await this.#listMessages({ container_id_type: "chat", container_id: chat, start_time: Math.floor(since / 1000), sort_type: "ByCreateTimeAsc", page_token: pageToken }, signal);
      for (const message of page.items) {
        if (message.thread_id) threads.add(message.thread_id);
        found.push(message);
      }
      if (!page.hasMore) break;
      pageToken = page.pageToken;
    }
    // The log gives a place's threads by their last message, newest first: a thread quiet for a week before `since`
    // is not read, nor any after it, as each one read costs a request.
    const place = this.place(chat);
    for (const thread of (await sink.threads(place)).slice(0, BACKFILL_THREADS)) {
      const logged = (await sink.logged(thread).catch(() => [])).map(messageOfRaw);
      const last = Math.max(0, ...logged.map((message) => Number(message?.create_time) || 0));
      if (last && last < since - QUIET_THREAD_MS) break;
      const id = logged.find((message) => message?.thread_id)?.thread_id;
      if (id) threads.add(id);
    }
    const seen = new Set(found.map((message) => message.message_id));
    for (const thread of threads) {
      try {
        list: for (let pageToken: string | undefined; ; ) {
          const page = await this.#listMessages({ container_id_type: "thread", container_id: thread, sort_type: "ByCreateTimeDesc", page_token: pageToken }, signal);
          for (const message of page.items) {
            if (Number(message.create_time) < since) break list;
            if (!seen.has(message.message_id)) found.push(message);
            seen.add(message.message_id);
          }
          if (!page.hasMore) break;
          pageToken = page.pageToken;
        }
      } catch (error) {
        if (isQuota(error) || signal.aborted) throw error;
        // The chat stays to be read again from the same start.
        complete = false;
        sink.log("backfill skipped a thread", { chat, thread, error: String(error) });
      }
    }
    found.sort((a, b) => Number(a.create_time) - Number(b.create_time));
    let added = 0;
    for (const message of found) {
      if (signal.aborted) throw new Error("the channel stopped");
      added += await this.#storeHistory(sink, message, chat);
    }
    return { added, complete };
  }

  async #listMessages(query: Record<string, string | number | undefined>, signal: AbortSignal): Promise<{ items: ApiMessage[]; hasMore: boolean; pageToken?: string }> {
    // card_msg_content_type: a card as it was sent (its JSON), with its buttons, not Feishu's short form of it.
    const params = Object.fromEntries(Object.entries({ ...query, page_size: PAGE_SIZE, card_msg_content_type: "user_card_content" }).filter(([, value]) => value !== undefined)) as Record<string, string | number>;
    const page = (await this.#api("GET", "/im/v1/messages", params, { signal })) as { items?: ApiMessage[]; has_more?: boolean; page_token?: string };
    if (page.has_more === true && !page.page_token) throw new Error("Feishu said there are more messages but gave no page token");
    return { items: page.items ?? [], hasMore: page.has_more === true, ...(page.page_token ? { pageToken: page.page_token } : {}) };
  }

  /**
   * A message the history gave. A recalled one is stored as the recall (the live recall's event ID), an edited one as
   * an edit with its time, so a message the log has already gets the change; a plain one by its message ID.
   */
  async #storeHistory(sink: ChannelSink, message: ApiMessage, chat: string): Promise<number> {
    const full = { ...message, chat_id: message.chat_id ?? chat };
    this.#rememberMessage(full.message_id, full.chat_id);
    const id = full.deleted ? `recalled:${full.message_id}` : full.updated ? editId(full) : `message:${full.message_id}`;
    await sink.receive(id, { source: "history", message: full } satisfies Raw);
    return 1;
  }


  // ---- Send ----

  checkText(_to: Address, text: string): string | undefined {
    return tooLarge(this.#postBody(text));
  }

  /**
   * The bot's Markdown as a post with one md element, which Feishu renders as Markdown (tables too). It carries a
   * uuid made from the send ID: Feishu sends at most one message per uuid within an hour, so a resend after a crash
   * does not post twice. A text over Feishu's limit is refused, never cut.
   */
  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const body = this.#postBody(text);
    const refused = tooLarge(body);
    if (refused) throw new Error(refused);
    const uuid = createHash("sha256").update(sendId).digest("base64url").slice(0, 40);
    const parsed = this.#parse(to);
    let message: ApiMessage;
    if ("user" in parsed) {
      if (!parsed.user.startsWith("ou_")) throw new Error(`${to} is an app: a message goes to a person (an open ID, ou_…) or a chat`);
      const dm = this.#state.dms[parsed.user];
      if (dm) await this.#sink?.sending(this.place(dm));
      message = (await this.#api("POST", "/im/v1/messages", { receive_id_type: "open_id" }, { body: { receive_id: parsed.user, ...body, uuid } })) as ApiMessage;
    } else if (parsed.message) {
      await this.#sink?.sending(this.place(parsed.chat));
      message = (await this.#api("POST", `/im/v1/messages/${encodeURIComponent(parsed.message)}/reply`, {}, { body: { ...body, uuid } })) as ApiMessage;
    } else {
      await this.#sink?.sending(this.place(parsed.chat));
      message = (await this.#api("POST", "/im/v1/messages", { receive_id_type: "chat_id" }, { body: { receive_id: parsed.chat, ...body, uuid } })) as ApiMessage;
    }
    // Without the message's ID the send is not known to have gone: it fails, and a send again with the same uuid gives
    // the first message, if there was one.
    if (typeof message.message_id !== "string" || !message.message_id) throw new Error("Feishu's answer to the send has no message ID");
    const chat = message.chat_id ?? ("chat" in parsed ? parsed.chat : undefined);
    if (!chat) throw new Error("Feishu did not say which chat the message went to");
    const sent = { ...message, chat_id: chat };
    this.#rememberMessage(sent.message_id, chat);
    if ("user" in parsed) {
      this.#state.dms[parsed.user] = chat;
      (this.#state.chats[chat] ??= {}).kind = "p2p";
    }
    return { message: this.message(chat, sent.message_id), place: this.place(chat), raw: { source: "sent", sendId, message: sent } satisfies Raw };
  }

  /** The body of a post with the text as Markdown: person addresses become mentions, line breaks stay. */
  #postBody(text: string): { msg_type: "post"; content: string } {
    const prefix = this.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentioned = text.replace(new RegExp(`<@?${prefix}:@((?:ou|on)_[\\w-]+)>`, "g"), (_whole, id: string) => `<at user_id="${id}">${escapeHtml(this.#state.people[id]?.name ?? "")}</at>`);
    const content = { zh_cn: { content: [[{ tag: "md", text: keepLineBreaks(mentioned) }]] } };
    return { msg_type: "post", content: JSON.stringify(content) };
  }

  /** Feishu cannot find a message by its uuid; the uuid keeps a resend within an hour from posting twice. */
  async findSent(): Promise<SentMessage | undefined> {
    return undefined;
  }

  /**
   * Add or remove the bot's reaction. The emoji is Feishu's emoji_type (THUMBSUP, OK, DONE…); a name with colons, in
   * any case, and some common emoji are taken too. Adding one that is there, or removing one that is not, is no error.
   */
  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("chat" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    const type = emojiType(emoji);
    const path = `/im/v1/messages/${encodeURIComponent(parsed.message)}/reactions`;
    const key = `${parsed.message} ${type}`;
    try {
      if (!remove) {
        if (this.#state.reactions[key]) return;
        const added = (await this.#api("POST", path, {}, { body: { reaction_type: { emoji_type: type } } })) as { reaction_id?: string };
        if (added.reaction_id) this.#rememberReaction(key, added.reaction_id);
        return;
      }
      let id: string | undefined = this.#state.reactions[key];
      if (!id) {
        // Not added by this channel since its state began: the list of this emoji's reactions, for the bot's own, a
        // page of 50 per request, at most 5.
        const mine = new Set([this.#appId, this.#bot?.openId]);
        let token: string | undefined;
        for (let page = 0; !id && page < 5; page++) {
          const listed = (await this.#api("GET", path, { reaction_type: type, page_size: 50, ...(token ? { page_token: token } : {}) })) as {
            items?: { reaction_id: string; operator?: { operator_id?: string; operator_type?: string } }[];
            has_more?: boolean;
            page_token?: string;
          };
          id = listed.items?.find((item) => item.operator?.operator_type === "app" && mine.has(item.operator.operator_id))?.reaction_id;
          if (!listed.has_more || !listed.page_token) {
            token = undefined;
            break;
          }
          token = listed.page_token;
        }
        if (!id && token) throw new Error(`the message has more than 250 ${type} reactions, and yours is not among the first 250: it was not removed`);
        if (!id) return;
      }
      await this.#api("DELETE", `${path}/${encodeURIComponent(id)}`).catch((error: unknown) => {
        // Removed already, by hand or on another device.
        if (!(error instanceof FeishuError && error.code === NO_REACTION_CODE)) throw error;
      });
      delete this.#state.reactions[key];
      this.#save();
    } catch (error) {
      if (error instanceof FeishuError && error.code === UNKNOWN_EMOJI_CODE) {
        throw new Error(`${error.message}. A reaction is one of Feishu's emoji types, such as THUMBSUP, OK, DONE, SMILE or HEART: ${EMOJI_LIST}`);
      }
      throw error;
    }
  }

  #rememberReaction(key: string, id: string): void {
    const map = this.#state.reactions;
    map[key] = id;
    const keys = Object.keys(map);
    for (let i = 0; i < keys.length - REMEMBER_REACTIONS; i++) delete map[keys[i]!];
    this.#save();
  }

  /**
   * Any OpenAPI method with the tenant token: "<GET|POST|PUT|PATCH|DELETE> /open-apis/<path>[?query]". params are the
   * query for GET and DELETE, and the JSON body for the others. A "file" or "image" param that is a local path makes
   * it a multipart upload. A message the bot posts or edits this way is stored as its own; a store that fails is
   * logged, and the call still succeeds.
   */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const match = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)$/.exec(method.trim());
    if (!match) throw new Error(`call takes "<GET|POST|PUT|PATCH|DELETE> /open-apis/<path>", for example "POST /open-apis/im/v1/messages?receive_id_type=chat_id"; not ${JSON.stringify(method)}`);
    const verb = match[1]!;
    const url = new URL(match[2]!, "http://x");
    const path = url.pathname.replace(/^\/open-apis(?=\/)/, "");
    const query: Record<string, string> = Object.fromEntries(url.searchParams);
    let result: unknown;
    if (verb === "GET" || verb === "DELETE") {
      for (const [key, value] of Object.entries(params)) query[key] = typeof value === "string" ? value : JSON.stringify(value);
      result = await this.#api(verb, path, query, { whole: true });
    } else {
      const upload = await uploadForm(params);
      const messagePath = /^\/im\/v1\/messages(?:\/([\w-]+)(\/reply)?)?$/.exec(path);
      // A message the bot posts: tell the gateway first.
      if (verb === "POST" && messagePath && !messagePath[1] && query.receive_id_type === "chat_id" && typeof params.receive_id === "string") {
        await this.#sink?.sending(this.place(params.receive_id));
      } else if (verb === "POST" && messagePath?.[2]) {
        const chat = this.#state.messages[messagePath[1]!];
        if (chat) await this.#sink?.sending(this.place(chat));
      }
      result = await this.#api(verb, path, query, upload ? { form: upload, whole: true } : { body: params, whole: true });
      if (messagePath && (verb === "POST" ? !messagePath[1] || messagePath[2] : messagePath[1] && !messagePath[2])) {
        // A reply is a new message; PUT and PATCH edit the message in the path.
        await this.#storeOwn(verb, verb === "POST" ? undefined : messagePath[1], params, (result as { data?: unknown }).data);
      }
    }
    return result;
  }

  /** Store a message the bot posted (create, reply) or edited (PUT text or post, PATCH card) with call. */
  async #storeOwn(verb: string, edited: string | undefined, params: Record<string, unknown>, data: unknown): Promise<void> {
    let message = data as ApiMessage | undefined;
    if (!message?.message_id && edited) {
      // PATCH answers with no message: what the bot sent is the card.
      const chat = this.#state.messages[edited];
      if (!chat) return;
      const now = String(Date.now());
      message = { message_id: edited, chat_id: chat, msg_type: "interactive", body: { content: String(params.content ?? "") }, update_time: now, create_time: now, updated: true, sender: { id: this.#appId!, id_type: "app_id", sender_type: "app" } };
    }
    if (!message?.message_id || !message.chat_id) return;
    if (edited) message = { ...message, updated: true };
    // Feishu answers a card with a short form of it, without its buttons: the card the bot sent says more.
    if (message.msg_type === "interactive" && typeof params.content === "string") message = { ...message, body: { content: params.content } };
    const chat: string = message.chat_id!;
    this.#rememberMessage(message.message_id, chat);
    // The event IDs the history gives the same message or edit, so a backfill does not log it again. A card changed with
    // PATCH has no time from Feishu: by what it holds.
    const eventId =
      verb === "PATCH"
        ? `call:${message.message_id}:${message.update_time}:${createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 12)}`
        : edited
          ? editId(message)
          : `message:${message.message_id}`;
    await this.#sink?.receive(eventId, { source: "sent", message } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { event: eventId, error: String(error) }));
  }

  /** The content of a file of a message: its resource, streamed. */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const match = /^feishu-file:(om_[\w-]+)\/([^?]+)\?type=(image|file)$/.exec(file.url ?? "");
    if (!match) throw new Error(`not a Feishu file URL: ${file.url}`);
    const response = await this.#request("GET", `/im/v1/messages/${match[1]}/resources/${encodeURIComponent(match[2]!)}`, { type: match[3]! }, { signal, download: true }, async (answer) => answer);
    if (!response.body) throw new Error("Feishu gave no content for the file");
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  // ---- REST ----

  /** A tenant_access_token, kept until 5 minutes before it expires. Getting one does not count against the quota. */
  async #tenantToken(): Promise<string> {
    if (this.#token && Date.now() < this.#token.until) return this.#token.value;
    this.#tokenWork ??= (async () => {
      try {
        const response = await fetch(`${this.#base}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: this.#appId, app_secret: this.#appSecret }),
          signal: AbortSignal.timeout(15_000),
        });
        const data = (await response.json().catch(() => ({}))) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
        if (data.code !== 0 || !data.tenant_access_token) throw new FeishuError("tenant_access_token", response.status, data.code, data.msg ?? response.statusText, "");
        this.#token = { value: data.tenant_access_token, until: Date.now() + Math.max((data.expire ?? 7200) - 300, 60) * 1000 };
        return data.tenant_access_token;
      } catch (error) {
        if (error instanceof FeishuError) throw error;
        throw new Error(`Feishu tenant_access_token: ${String((error as { cause?: unknown }).cause ?? error)}`);
      } finally {
        this.#tokenWork = undefined;
      }
    })();
    return this.#tokenWork;
  }

  /**
   * One request with the tenant token. A token Feishu no longer takes is got again once, and the request tried once
   * more. A rate limit with a short wait (5 seconds at most) is waited for once; a quota error is never tried again.
   * The request, its tries included, has REQUEST_MS in all, more by the size of a file it sends, and stop ends it. read
   * takes the answer within that time: a JSON answer is read whole; a download's content is read after, for as long as
   * it takes. A POST that went out and got no whole answer fails with an error that says it may have gone through, and
   * is not sent again.
   */
  async #request<T>(
    method: string,
    path: string,
    query: Record<string, string | number>,
    options: { body?: unknown; form?: FormData; signal?: AbortSignal; download?: boolean },
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const search = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
    const url = `${this.#base}/open-apis${path}${search.size ? `?${search}` : ""}`;
    const what = `${method} ${path}`;
    const ms = this.#requestMs + (options.form ? Math.ceil(formSize(options.form) * UPLOAD_MS_PER_BYTE) : 0);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error(`no answer within ${Math.ceil(ms / 1000)} s`)), ms);
    timer.unref();
    const stopping = this.#stopping.signal;
    const signal = AbortSignal.any([timeout.signal, stopping, ...(options.signal ? [options.signal] : [])]);
    // A try is out, and no answer refused it.
    let sent = false;
    try {
      return await read(await this.#tries(method, url, what, options, signal, (out) => (sent = out)));
    } catch (error) {
      if (error instanceof FeishuError || options.signal?.aborted || !(timeout.signal.aborted || stopping.aborted)) throw error;
      const why = timeout.signal.aborted ? `Feishu ${what}: no answer within ${Math.ceil(ms / 1000)} s` : `channel ${this.id} stopped`;
      throw new Error(method === "POST" && sent ? `${why}; it may have gone through (a message may have been sent), so it was not sent again` : why, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async #tries(
    method: string,
    url: string,
    what: string,
    options: { body?: unknown; form?: FormData; download?: boolean },
    signal: AbortSignal,
    sending: (out: boolean) => void,
  ): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const token = await abortable(this.#tenantToken(), signal);
      let response: Response;
      try {
        sending(true);
        response = await fetch(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(options.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}) },
          ...(options.form ? { body: options.form } : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error(`Feishu ${what}: ${String((error as { cause?: unknown }).cause ?? error)}`);
      }
      const type = response.headers.get("content-type") ?? "";
      // A file is the answer as it is, also a JSON file: only a failed download has Feishu's error in it.
      if (response.ok && (options.download || !type.includes("application/json"))) return response;
      // Read whole here, within the request's time: an answer that stops halfway is no answer.
      const text = await response.text().catch((error: unknown) => {
        if (signal.aborted || response.ok) throw error;
        return "";
      });
      let data: {
        code?: number;
        msg?: string;
        error?: { troubleshooter?: string; field_violations?: { field?: string; description?: string }[]; helps?: { url?: string }[]; log_id?: string };
      } = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        if (response.ok) throw new Error(`Feishu ${what}: the answer is not whole JSON (${text.length} bytes)`);
      }
      if (response.ok && (data.code === 0 || data.code === undefined)) return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
      // Feishu answered and refused it: this try did not go through.
      sending(false);
      const hints = [
        ...(data.error?.field_violations ?? []).map((each) => `${each.field ?? "?"}: ${each.description ?? ""}`),
        // A missing scope comes with a link to the console's page that adds it.
        ...(data.error?.helps ?? []).flatMap((each) => (each.url ? [`help: ${each.url}`] : [])),
        ...(data.error?.troubleshooter ? [`troubleshooter: ${data.error.troubleshooter}`] : []),
      ];
      const reset = Number(response.headers.get("x-ogw-ratelimit-reset") ?? response.headers.get("retry-after"));
      const error = new FeishuError(what, response.status, data.code, data.msg ?? response.statusText, hints.length ? ` (${hints.join("; ")})` : "", Number.isFinite(reset) ? reset : undefined);
      if (attempt === 1 && data.code !== undefined && TOKEN_CODES.has(data.code)) {
        this.#token = undefined;
        continue;
      }
      const limited = data.code === RATE_CODE || data.code === SEND_RATE_CODE || (response.status === 429 && data.code !== QUOTA_CODE);
      if (attempt === 1 && limited && error.retryAfter !== undefined && error.retryAfter <= 5) {
        await sleep(Math.max(error.retryAfter, 0.2) * 1000, undefined, { signal });
        continue;
      }
      throw error;
    }
  }

  /** A JSON request: its data, or with whole, the whole answer (code, msg, data, and fields outside data). */
  async #api(method: string, path: string, query: Record<string, string | number> = {}, options: { body?: unknown; form?: FormData; signal?: AbortSignal; whole?: boolean } = {}): Promise<unknown> {
    // An answer cut off on its way is no answer: it fails, and nothing reads it as an empty one.
    const data = await this.#request(method, path, query, options, async (response) => {
      const text = await response.text();
      try {
        return (text ? JSON.parse(text) : {}) as { data?: unknown };
      } catch {
        throw new Error(`Feishu ${method} ${path}: the answer is not whole JSON (${text.length} bytes)`);
      }
    });
    return options.whole ? data : (data.data ?? {});
  }
}

/** The SDK's dispatcher, with invoke replaced: the SDK gives it the event as Feishu pushed it, and acks after. */
class Dispatcher extends EventDispatcher {
  readonly #take: (data: unknown) => Promise<unknown>;

  constructor(take: (data: unknown) => Promise<unknown>, logger: ReturnType<typeof quietLogger>) {
    super({ logger, loggerLevel: LoggerLevel.warn });
    this.#take = take;
  }

  override invoke(data: unknown): Promise<any> {
    return this.#take(data);
  }
}

/**
 * The SDK's HTTP client for the long connection's endpoint, with fetch, as the rest of the channel uses: the same
 * proxy, and errors that never hold the URL (its answer has a ticket).
 */
function fetchInstance(): HttpInstance {
  const request = async (options: HttpRequestOptions<unknown>) => {
    const response = await fetch(options.url!, {
      method: (options.method ?? "GET").toUpperCase(),
      headers: { "content-type": "application/json", ...(options.headers ?? {}) },
      ...(options.data !== undefined ? { body: JSON.stringify(options.data) } : {}),
      signal: AbortSignal.timeout(options.timeout ?? 15_000),
    }).catch((error: unknown) => {
      throw new Error(`Feishu's long connection endpoint: ${String((error as { cause?: unknown }).cause ?? error)}`);
    });
    const data = await response.json().catch(() => undefined);
    if (data === undefined) throw new Error(`Feishu's long connection endpoint answered HTTP ${response.status}`);
    return data;
  };
  const unsupported = () => Promise.reject(new Error("not used"));
  return { request, get: unsupported, delete: unsupported, head: unsupported, options: unsupported, post: unsupported, put: unsupported, patch: unsupported } as HttpInstance;
}

/** The SDK's warnings and errors go to the gateway's log; anything that looks like a URL with a ticket is cut. */
function quietLogger(log: ChannelSink["log"]) {
  const text = (parts: unknown) => (Array.isArray(parts) ? parts : [parts]).map((part) => (part instanceof Error ? part.message : String(part))).join(" ").replace(/wss?:\/\/\S+/g, "<url>");
  return {
    error: (parts: unknown) => log(`feishu sdk: ${text(parts)}`),
    warn: (parts: unknown) => log(`feishu sdk: ${text(parts)}`),
    info: () => {},
    debug: () => {},
    trace: () => {},
  };
}

// ---- Messages ----

/** received: the time of a message without one of its own. */
function fromEvent(e: { message: EventMessage; sender?: { sender_id?: UserId; sender_type?: string } }, received = Date.now()): Message {
  const m = e.message;
  const sender = e.sender?.sender_id?.open_id;
  return {
    id: m.message_id,
    chat: m.chat_id,
    ...(m.chat_type ? { chatType: m.chat_type } : {}),
    ...(m.root_id ? { rootId: m.root_id } : {}),
    ...(m.parent_id ? { parentId: m.parent_id } : {}),
    ...(m.thread_id ? { threadId: m.thread_id } : {}),
    type: m.message_type ?? "unknown",
    content: m.content ?? "",
    at: Number(m.create_time) || received,
    ...(m.update_time ? { updatedAt: Number(m.update_time) } : {}),
    updated: false,
    deleted: false,
    ...(sender ? { sender } : {}),
    ...(e.sender?.sender_type ? { senderType: e.sender.sender_type } : {}),
    mentions: (m.mentions ?? []).map((each) => ({
      key: each.key ?? "",
      ...(each.id?.open_id ? { id: each.id.open_id } : {}),
      ...(each.name ? { name: each.name } : {}),
      bot: each.mentioned_type === "bot",
    })),
  };
}

function fromApi(m: ApiMessage, received = Date.now()): Message {
  return {
    id: m.message_id,
    chat: m.chat_id ?? "",
    ...(m.root_id ? { rootId: m.root_id } : {}),
    ...(m.parent_id ? { parentId: m.parent_id } : {}),
    ...(m.thread_id ? { threadId: m.thread_id } : {}),
    type: m.msg_type ?? "unknown",
    content: m.body?.content ?? "",
    at: Number(m.create_time) || received,
    ...(m.update_time ? { updatedAt: Number(m.update_time) } : {}),
    updated: m.updated === true,
    deleted: m.deleted === true,
    ...(m.sender?.id ? { sender: m.sender.id } : {}),
    ...(m.sender?.sender_type ? { senderType: m.sender.sender_type } : {}),
    mentions: (m.mentions ?? []).map((each) => ({ key: each.key ?? "", ...(each.id ? { id: each.id } : {}), ...(each.name ? { name: each.name } : {}), bot: each.id_type === "app_id" })),
  };
}

/**
 * The message that a logged raw is, for the backfill's start and thread IDs: the log keeps a happening's raw, which
 * is the receive event's body ({sender, message}) for a live message, and the REST message for the others.
 */
/** The line Feishu shows where a recalled message was, after its sender's name. */
function recallLine(type: unknown): string {
  if (type === "group_owner") return "message recalled by the group owner";
  if (type === "group_manager") return "message recalled by a group admin";
  if (type === "enterprise_manager") return "message recalled by an enterprise admin";
  return "recalled a message";
}

function messageOfRaw(value: unknown): { message_id: string; thread_id?: string; create_time?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { message_id?: unknown; message?: { message_id?: unknown } };
  const m = (typeof raw.message_id === "string" ? raw : raw.message) as { message_id?: unknown; thread_id?: unknown; create_time?: unknown } | undefined;
  if (typeof m?.message_id !== "string") return undefined;
  return { message_id: m.message_id, ...(typeof m.thread_id === "string" ? { thread_id: m.thread_id } : {}), ...(typeof m.create_time === "string" ? { create_time: m.create_time } : {}) };
}

/** A message's text, by its type, from its parsed content. people: a known name by open ID. */
function messageText(type: string, c: any, people: (id: string) => string | undefined): string {
  switch (type) {
    case "text":
      return plainText(String(c.text ?? ""));
    case "post":
      return postText(c, people);
    case "image":
      return "";
    case "file":
      return "";
    case "audio":
      return c.duration ? `(voice message, ${Math.round(Number(c.duration) / 1000)} s)` : "(voice message)";
    case "media":
      return "";
    case "sticker":
      return "(sticker)";
    case "interactive":
      return cardText(c);
    case "share_chat":
      return `(shared a group: ${c.chat_id ?? "?"})`;
    case "share_user":
      return `(shared a contact: ${c.user_id ?? "?"})`;
    case "merge_forward":
      return "(forwarded messages: GET /open-apis/im/v1/messages/<its ID> gives them)";
    case "folder":
      return `(folder${c.file_name ? `: ${c.file_name}` : ""})`;
    case "hongbao":
      return String(c.text ?? "(red packet)");
    case "share_calendar_event":
    case "calendar":
    case "general_calendar":
      return `(calendar event${c.summary ? `: ${c.summary}` : ""}${c.start_time ? `, ${new Date(Number(c.start_time)).toISOString()}` : ""})`;
    case "video_chat":
      return `(video meeting${c.topic ? `: ${c.topic}` : ""})`;
    case "vote":
      return `(vote${c.topic ? `: ${c.topic}` : ""}${Array.isArray(c.options) ? ` (${c.options.join(" / ")})` : ""})`;
    case "location":
      return `(location: ${[c.name, c.latitude && c.longitude ? `${c.latitude}, ${c.longitude}` : undefined].filter(Boolean).join(", ")})`;
    case "todo": {
      const summary = c.summary ? postText(c.summary, people) : "";
      return `(task${summary ? `: ${summary}` : ""})`;
    }
    default:
      return "";
  }
}

/**
 * A text message's text. A message someone edited comes back from Feishu as HTML paragraphs (<p>…</p>): those become
 * lines of plain text. Other text is as written.
 */
function plainText(text: string): string {
  if (!/^\s*<p>[\s\S]*<\/p>\s*$/.test(text)) return text;
  return text
    .trim()
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<\/p>\s*<p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (_whole, name: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " ", amp: "&" })[name]!);
}

/** A post (rich text) as Markdown-like text: its title, then its paragraphs. */
function postText(c: any, people: (id: string) => string | undefined): string {
  const post = postOf(c);
  const lines: string[] = [];
  if (post.title) lines.push(`**${post.title}**`);
  // content_v2 keeps the md elements as Markdown; content has them turned into other elements.
  for (const paragraph of (post.content_v2 ?? post.content ?? []) as any[][]) {
    lines.push(
      (paragraph ?? [])
        .map((element) => {
          switch (element?.tag) {
            case "text":
              return element.text ?? "";
            case "a":
              return `[${element.text ?? element.href}](${element.href ?? ""})`;
            case "at": {
              // user_id is the mention's key (@_user_1), which the text's mentions name; a sent post has the open ID.
              if (element.user_id === "all" || element.user_id === "@_all") return "@all";
              const name = element.user_name || people(element.user_id ?? "");
              return name ? `@${name}` : (element.user_id ?? "@?");
            }
            case "img":
              return "(image)";
            case "media":
              return "(video)";
            case "emotion":
              return `:${element.emoji_type ?? "?"}:`;
            case "code_block":
              return `\n\`\`\`${element.language ?? ""}\n${element.text ?? ""}\n\`\`\`\n`;
            case "hr":
              return "\n---\n";
            case "md":
              // The bot's own md keeps its line breaks as hard breaks (two spaces at the end of a line).
              return (element.text ?? "").replace(/ {2}(?=\r?\n)/g, "");
            default:
              return element?.text ?? "";
          }
        })
        .join(""),
    );
  }
  return lines.join("\n").trim();
}

/** A post's title and paragraphs: as received, or under a language key, as the bot sends it. */
function postOf(c: any): { title?: string; content?: any[][]; content_v2?: any[][] } {
  if (!c || typeof c !== "object") return {};
  if (c.content !== undefined || c.content_v2 !== undefined || c.title !== undefined) return c;
  return c.zh_cn ?? c.en_us ?? c.ja_jp ?? (Object.values(c)[0] as any) ?? {};
}

/** A card's text, short: its title and the plain text and Markdown of its elements. The card itself is in raw. */
function cardText(c: any): string {
  const parts: string[] = [];
  const title = c?.header?.title?.content ?? c?.title;
  if (typeof title === "string" && title) parts.push(`**${title}**`);
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const item = node as Record<string, unknown>;
    if ((item.tag === "plain_text" || item.tag === "lark_md" || item.tag === "markdown" || item.tag === "text") && typeof item.content === "string") {
      parts.push(item.content);
      return;
    }
    // The shape Feishu gives a received card: text, a, button, at… with their text.
    if (item.tag === "button" && typeof item.text === "string") {
      parts.push(`[button: ${item.text}]`);
      return;
    }
    if (item.tag === "at" && typeof item.user_name === "string") {
      parts.push(`@${item.user_name}`);
      return;
    }
    if (typeof item.text === "string" && typeof item.tag === "string") {
      parts.push(item.text);
      return;
    }
    for (const [key, value] of Object.entries(item)) if (key !== "header" && key !== "title") walk(value);
  };
  walk(c?.body?.elements ?? c?.elements);
  if (!parts.length) return "(card)";
  return parts.join("\n");
}

/** A system message's text, from its template with the names filled in. */
function systemText(content: string): string {
  let c: any;
  try {
    c = JSON.parse(content || "{}");
  } catch {
    return content;
  }
  const template = typeof c.template === "string" ? c.template : "";
  if (!template) return "Feishu system message";
  return template.replace(/\{(\w+)\}/g, (whole: string, key: string) => {
    const value = c[key];
    if (Array.isArray(value)) return value.join(", ");
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && typeof value.text === "string") return value.text;
    return whole;
  });
}

/** What changed in a chat, in words, from the event's before and after. Only what the event says changed. */
function chatChanges(before: Record<string, unknown>, after: Record<string, unknown>, person: (id: string) => string): string {
  const changes: string[] = [];
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(before[key]) === JSON.stringify(value)) continue;
    if (key === "name") changes.push(`changed the name to "${String(value)}"`);
    else if (key === "description") changes.push(value ? `changed the description to "${String(value)}"` : "removed the description");
    else if (key === "owner_id") {
      const id = (value as UserId | undefined)?.open_id;
      changes.push(`made ${id ? person(id) : "someone"} the owner`);
    } else if (key === "avatar") changes.push("changed the avatar");
    else changes.push(`changed ${key} to ${JSON.stringify(value)}`);
  }
  return changes.length ? changes.join("; ") : "changed the group's settings";
}

/** The files of a message, with URLs that fetchFile understands: the message's ID and the file's key. */
function files(m: Message): { files?: FileInfo[] } {
  let c: any;
  try {
    c = JSON.parse(m.content || "{}");
  } catch {
    return {};
  }
  const url = (key: string, type: "image" | "file") => `feishu-file:${m.id}/${key}?type=${type}`;
  // Feishu does not say an image's format, only that it is an image.
  const image = (key: string): FileInfo => ({ name: "image.png", type: "image/*", url: url(key, "image") });
  const list: FileInfo[] = [];
  if (m.type === "image" && c.image_key) list.push(image(c.image_key));
  if ((m.type === "file" || m.type === "audio" || m.type === "media") && c.file_key) {
    const name = c.file_name ?? (m.type === "audio" ? "audio.opus" : m.type === "media" ? "video.mp4" : undefined);
    list.push({ ...(name ? { name } : {}), url: url(c.file_key, "file") });
  }
  if (m.type === "post") {
    const post = postOf(c);
    for (const element of ((post.content_v2 ?? post.content ?? []) as any[][]).flat()) {
      if (element?.tag === "img" && element.image_key) list.push(image(element.image_key));
      if (element?.tag === "media" && element.file_key) list.push({ name: "video.mp4", url: url(element.file_key, "file") });
    }
  }
  return list.length ? { files: list } : {};
}

/** The work's result, or the signal's reason as soon as it aborts. The work goes on for whoever else waits for it. */
/** The bytes a multipart form sends, about. */
function formSize(form: FormData): number {
  let size = 0;
  for (const [, value] of form) size += typeof value === "string" ? Buffer.byteLength(value) : value.size;
  return size;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** The event ID of a message's edit: the message and the time of the edit. The same from history and from call. */
function editId(message: ApiMessage): string {
  return `edit:${message.message_id}:${message.update_time ?? message.create_time ?? ""}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function tooLarge(body: { msg_type: string; content: string }): string | undefined {
  const bytes = Buffer.byteLength(JSON.stringify({ receive_id: "oc_00000000000000000000000000000000", ...body, uuid: "0".repeat(40) }));
  return bytes > MAX_POST_BYTES ? `Feishu allows at most 30 KB in the request body of one message; this one is ${Math.ceil(bytes / 1024)} KB. Send it in parts.` : undefined;
}

/** Feishu's emoji types, as its list gives them: https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce */
const EMOJI_TYPES = (
  "OK THUMBSUP THANKS MUSCLE FINGERHEART APPLAUSE FISTBUMP JIAYI DONE SMILE BLUSH LAUGH SMIRK LOL FACEPALM LOVE WINK PROUD WITTY SMART SCOWL " +
  "THINKING SOB CRY ERROR NOSEPICK HAUGHTY SLAP SPITBLOOD TOASTED GLANCE DULL INNOCENTSMILE JOYFUL WOW TRICK YEAH ENOUGH TEARS EMBARRASSED KISS " +
  "SMOOCH DROOL OBSESSED MONEY TEASE SHOWOFF COMFORT CLAP PRAISE STRIVE XBLUSH SILENT WAVE WHAT FROWN SHY DIZZY LOOKDOWN CHUCKLE WAIL CRAZY " +
  "WHIMPER HUG BLUBBER WRONGED HUSKY SHHH SMUG ANGRY HAMMER SHOCKED TERROR PETRIFIED SKULL SWEAT SPEECHLESS SLEEP DROWSY YAWN SICK PUKE BETRAYED " +
  "HEADSET EatingFood MeMeMe Sigh Typing Lemon Get LGTM OnIt OneSecond VRHeadset YouAreTheBest SALUTE SHAKE HIGHFIVE UPPERLEFT ThumbsDown SLIGHT " +
  "TONGUE EYESCLOSED RoarForYou CALF BEAR BULL RAINBOWPUKE ROSE HEART PARTY LIPS BEER CAKE GIFT CUCUMBER Drumstick Pepper CANDIEDHAWS BubbleTea " +
  "Coffee Yes No OKR CheckMark CrossMark MinusOne Hundred AWESOMEN Pin Alarm Loudspeaker Trophy Fire BOMB Music XmasTree Snowman XmasHat " +
  "FIREWORKS 2022 REDPACKET FORTUNE LUCK FIRECRACKER StickyRiceBalls HEARTBROKEN POOP StatusFlashOfInspiration 18X CLEAVER Soccer Basketball " +
  "GeneralDoNotDisturb Status_PrivateMessage GeneralInMeetingBusy StatusReading StatusInFlight GeneralBusinessTrip GeneralWorkFromHome " +
  "StatusEnjoyLife GeneralTravellingCar StatusBus GeneralSun GeneralMoonRest MoonRabbit Mooncake JubilantRabbit TV Movie Pumpkin BeamingFace " +
  "Delighted ColdSweat FullMoonFace Partying GoGoGo ThanksFace SaluteFace Shrug ClownFace HappyDragon"
).split(" ");
const BY_UPPER = new Map(EMOJI_TYPES.map((type) => [type.toUpperCase(), type]));

/** Names other chat apps use, and emoji, whose Feishu type is plain from its name in the list. */
const ALIASES: Record<string, string> = {
  "+1": "THUMBSUP",
  "-1": "ThumbsDown",
  "👍": "THUMBSUP",
  "👎": "ThumbsDown",
  "❤": "HEART",
  "🔥": "Fire",
  "🎉": "PARTY",
  "✅": "CheckMark",
  "❌": "CrossMark",
  "💯": "Hundred",
  "🤔": "THINKING",
  "🌹": "ROSE",
  "☕": "Coffee",
  "🍺": "BEER",
  "🎂": "CAKE",
  "🎁": "GIFT",
  "💪": "MUSCLE",
  "👏": "APPLAUSE",
  "👋": "WAVE",
  "🤝": "SHAKE",
  "💔": "HEARTBROKEN",
  "💩": "POOP",
  "🏆": "Trophy",
  "📌": "Pin",
  "⏰": "Alarm",
  "📢": "Loudspeaker",
  "💣": "BOMB",
  "🎵": "Music",
  "⚽": "Soccer",
  "🏀": "Basketball",
  "🤷": "Shrug",
  "🤡": "ClownFace",
  "💀": "SKULL",
  "🤗": "HUG",
  HEART: "HEART",
  TADA: "PARTY",
  WHITE_CHECK_MARK: "CheckMark",
  HEAVY_CHECK_MARK: "CheckMark",
  X: "CrossMark",
  "100": "Hundred",
  THINKING_FACE: "THINKING",
  THUMBS_UP: "THUMBSUP",
  THUMBS_DOWN: "ThumbsDown",
};

/**
 * Feishu's emoji_type for a reaction: a type from its list, in any case and with or without colons, a common name, or
 * an emoji whose type is plain from the list. Anything else goes as it is, and Feishu's error says it is unknown.
 */
function emojiType(emoji: string): string {
  const given = emoji.trim().replace(/\uFE0F/g, "");
  const name = /^:?([\w+-]+):?$/.exec(given)?.[1] ?? given;
  return ALIASES[name] ?? ALIASES[name.toUpperCase()] ?? BY_UPPER.get(name.toUpperCase()) ?? name;
}

/**
 * The params of a call as multipart form data, when its "file" or "image" is a local path (absolute or ~/): for an
 * upload (im/v1/files, im/v1/images). Undefined for a JSON body.
 */
async function uploadForm(params: Record<string, unknown>): Promise<FormData | undefined> {
  const isPath = (value: unknown): value is string => typeof value === "string" && (isAbsolute(value) || value.startsWith("~/"));
  const field = ["file", "image"].find((key) => isPath(params[key]));
  if (!field) return undefined;
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) {
    if (key === field || value === undefined) continue;
    form.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  const path = expandHome(params[field] as string);
  form.append(field, await openAsBlob(path), basename(path));
  return form;
}

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    return {
      chats: value.chats ?? {},
      people: value.people ?? {},
      dms: value.dms ?? {},
      messages: value.messages ?? {},
      reactions: value.reactions ?? {},
      recovering: value.recovering ?? {},
      ...(typeof value.fallback === "number" ? { fallback: value.fallback } : {}),
      ...(value.ended ? { ended: value.ended } : {}),
    };
  } catch {
    return { chats: {}, people: {}, dms: {}, messages: {}, reactions: {}, recovering: {} };
  }
}

