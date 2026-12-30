import { createHash } from "node:crypto";
import { openAsBlob, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { EventDispatcher, type HttpInstance, type HttpRequestOptions, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import { type Address, type AutomaticLine, type ChannelAdapter, type ChannelConfig, type ChannelEnv, type ChannelSink, type FileInfo, type Happening, type MissedMessages, NotSent, type PersonInfo, type PlaceInfo, type SavedStarts, type SentMessage, Unclear, type WorkingSign } from "../../core/channel.ts";
import { type Choices, choiceId } from "../../core/choices.ts";
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";
import { onceId } from "../../core/forms.ts";
import { keepLineBreaks } from "../markdown.ts";
import { savedStarts } from "../saved-starts.ts";
import { commentElements, type CommentNotice, commentNotice, type CommentRead, type CommentReply, commentText, commentTooLong, type DocComment, type DocFile, personsIn, sameWords } from "./comments.ts";
import { request, within } from "../../core/request.ts";
import { ask } from "../ask.ts";

type Raw =
  | { source: "event"; event: PushedEvent; chat?: string }
  | { source: "history"; message: ApiMessage }
  | { source: "sent"; sendId?: string; message: ApiMessage }
  | { source: "comment"; sendId: string; file: DocFile; comment: string; reply: CommentReply };

interface PushedEvent {
  schema?: string;
  header: { event_id: string; event_type: string; create_time?: string; app_id?: string; tenant_key?: string; token?: string };
  event: any;
}

/** An event in the old format has no header: https://open.feishu.cn/document/ukTMukTMukTM/uUTNz4SN1MjL1UzM */
interface OldPushedEvent {
  uuid?: string;
  ts?: string;
  token?: string;
  type?: string;
  event?: { type?: string };
}

interface UserId {
  open_id?: string;
  union_id?: string;
  user_id?: string;
}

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
  sender?: string;
  senderType?: string;
  mentions: { key: string; id?: string; name?: string; bot: boolean }[];
}

interface State {
  chats: Record<string, { name?: string; kind?: string; topics?: boolean; description?: string; checked?: number }>;
  docs: Record<string, { title?: string; checked?: number }>;
  people: Record<string, { name?: string; bot?: boolean; checked?: number }>;
  dms: Record<string, string>;
  messages: Record<string, string>;
  reactions: Record<string, string>;
  typing: Record<Address, number>;
  typingQuotaUntil: number;
}

const DOMAINS: Record<string, string> = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" };
/** Feishu's limit for the request body of a post or a card; a text's is 150 KB: https://open.feishu.cn/document/server-docs/im-v1/message/create */
const MAX_POST_BYTES = 30 * 1024;
/**
 * A card holds at most 200 elements and components: https://open.feishu.cn/document/feishu-cards/card-json-v2-structure
 * Its markdown and column set are 2 of them, and each choice's column, button and plain_text 3.
 */
const MAX_BUTTONS = Math.floor((200 - 2) / 3);
/** https://open.feishu.cn/document/feishu-cards/card-json-v2-components/interactive-components/button */
const MAX_BUTTON_TEXT = 100;
const REMEMBER_MESSAGES = 20_000;
/** The bot's sign on a reply it works on. Feishu's own plugin uses the same one: https://www.npmjs.com/package/@larksuite/openclaw-lark */
const TYPING = "Typing";
const TYPING_REQUEST_MS = 5_000;
const TYPING_UNCERTAIN_MS = 30_000;
const TYPING_RETRY_MAX_MS = 24 * 60 * 60_000;
const TYPING_CLEANUP_LIMIT = 4;
const REACTION_SCOPE_DENIED = 99991672;
const REACTION_BUSY = 231015;
const MESSAGE_GONE = new Set([230110, 231003, 231005]);
const COMMENT_READ_MS = 10_000;
const COMMENT_LAG_MS = 6_000;
const SENT_CLOCK_SKEW_MS = 5 * 60_000;
const REMEMBER_REACTIONS = 5_000;
const NAME_RETRY_MS = 24 * 60 * 60_000;
const BACKFILL_THREADS = 20;
const QUIET_THREAD_MS = 7 * 24 * 60 * 60_000;
const PAGE_SIZE = 50;
const TOKEN_CODES = new Set([99991661, 99991663, 99991668]);
const QUOTA_CODE = 99991403;
const RATE_CODE = 99991400;
const SEND_RATE_CODE = 230020;
/** The bot is not in the chat, and the thread is not visible to it: https://open.feishu.cn/document/server-docs/im-v1/message/list */
const NOT_FOR_BOT_CODES = new Set([230002, 230073]);
const UNKNOWN_EMOJI_CODE = 231001;
const NO_REACTION_CODE = 231011;
/** What Feishu says to a reply on a comment on the whole document and on a resolved one: https://github.com/larksuite/cli/blob/main/shortcuts/drive/drive_add_reply.go */
const COMMENT_PARAMETER_CODE = 1069302;
const EMOJI_LIST = "https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce";

const SECRET_KEYS = ["FEISHU_APP_ID", "FEISHU_APP_SECRET"] as const;
const REQUEST_MS = 30_000;
const PONG_TIMEOUT_S = 30;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const UPLOAD_MS_PER_BYTE = 60_000 / 5_000_000;

function secretsFile(config: ChannelConfig): string {
  if (typeof config.secrets !== "string") throw new Error(`channel ${config.id}: "secrets" must name the env file with FEISHU_APP_ID and FEISHU_APP_SECRET`);
  return expandHome(config.secrets);
}

export function validateChannel(config: ChannelConfig): void {
  readSecrets(secretsFile(config), SECRET_KEYS);
  baseUrl(config);
  chatTyping(config);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, requestMs = REQUEST_MS): ChannelAdapter {
  return new FeishuChannel(config.id, secretsFile(config), baseUrl(config), env, requestMs, chatTyping(config));
}

function chatTyping(config: ChannelConfig): boolean {
  if (config.chatTyping !== undefined && typeof config.chatTyping !== "boolean") throw new Error(`channel ${config.id}: "chatTyping" must be true or false`);
  return config.chatTyping !== false;
}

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
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Error(`channel ${config.id}: "domain" must be an https URL`);
  return url.origin;
}

class FeishuError extends NotSent {
  readonly status: number;
  readonly code: number | undefined;
  readonly retryAfter: number | undefined;

  constructor(what: string, status: number, code: number | undefined, msg: string, extra: string, retryAfter?: number) {
    super(`Feishu ${what}: HTTP ${status}${code !== undefined ? `, code ${code}` : ""}: ${msg}${extra}${explain(code)}`);
    this.status = status;
    this.code = code;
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

const notForBot = (error: unknown) => error instanceof FeishuError && error.code !== undefined && NOT_FOR_BOT_CODES.has(error.code);
const isQuota = (error: unknown) => error instanceof FeishuError && error.code === QUOTA_CODE;
const appOperator = (event: { operator_type?: string; app_id?: string; user_id?: UserId }) => event.operator_type === "app" || (event.operator_type === undefined && !!event.app_id && !event.user_id?.open_id);

class FeishuChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #base: string;
  readonly #env: ChannelEnv;
  readonly #requestMs: number;
  readonly #stateFile: string;
  readonly #state: State;
  readonly #chatTyping: boolean;
  readonly #typingOn = new Set<Address>();
  readonly #typingJobs = new Map<Address, Promise<void>>();
  readonly #typingRetry = new Map<Address, { at: number; delay: number }>();
  readonly #typingAgain = new Map<Address, { at: number; wait: number }>();
  #chatTypingDenied = false;
  #typingReady = false;
  #typingTimer?: NodeJS.Timeout;
  #saveTimer?: NodeJS.Timeout;
  #appId?: string;
  #appSecret?: string;
  #token?: { value: string; until: number };
  #tokenWork?: Promise<string>;
  #bot?: { openId: string; name: string };
  #ws?: WSClient;
  #sink?: ChannelSink;
  #storing: Promise<unknown> = Promise.resolve();
  #stopping = new AbortController();
  readonly #lookups = new Map<string, Promise<void>>();

  constructor(id: string, secrets: string, base: string, env: ChannelEnv, requestMs: number, chatTyping: boolean) {
    this.id = id;
    this.#secrets = secrets;
    this.#base = base;
    this.#env = env;
    this.#requestMs = requestMs;
    this.#chatTyping = chatTyping;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
    this.#state = readState(this.#stateFile);
  }

  get me(): PersonInfo | undefined {
    return this.#bot ? { address: this.person(this.#bot.openId), name: this.#bot.name, bot: true } : undefined;
  }

  /**
   * The SDK acks an event only after the dispatcher's invoke returns, and acks 500 when it throws:
   * https://github.com/larksuite/node-sdk/blob/4f69725bfb011a793ea58cd9f2d0af680f9c8f5e/ws-client/index.ts#L729-L745
   * Feishu pushes an event again when the handler throws or takes over 3 seconds:
   * https://open.feishu.cn/document/server-docs/event-subscription-guide/overview
   */
  async start(sink: ChannelSink): Promise<void> {
    const secrets = readSecrets(this.#secrets, SECRET_KEYS);
    this.#appId = secrets.FEISHU_APP_ID!.trim();
    this.#appSecret = secrets.FEISHU_APP_SECRET!;
    if (!/^cli_[0-9a-fA-F]{16}$/.test(this.#appId)) throw new Error(`FEISHU_APP_ID in ${this.#secrets} is not an app ID (cli_ and 16 hex digits)`);
    const stopping = (this.#stopping = new AbortController()).signal;
    this.#token = undefined;
    this.#sink = sink;
    try {
      await this.#tenantToken();
    } catch (error) {
      if (!(error instanceof FeishuError) || error.code === undefined) throw error;
      const host = new URL(this.#base).hostname;
      throw new Error(
        `Feishu at ${host} does not take the app ${this.#appId} (${error.message}); check FEISHU_APP_ID and FEISHU_APP_SECRET in ${this.#secrets}, and "domain": "lark" in bot.json for a Lark app (larksuite.com)`,
        { cause: error },
      );
    }
    const info = (await this.#api("GET", "/bot/v3/info", {}, { whole: true })) as { bot?: { open_id?: string; app_name?: string } };
    if (!info.bot?.open_id) throw new Error("Feishu did not say who the bot is: turn on the bot ability of the app (Features → Bot) and publish a version");
    this.#bot = { openId: info.bot.open_id, name: info.bot.app_name ?? this.#env.botName };
    stopping.throwIfAborted();
    await this.#connect(sink);
    if (!stopping.aborted) {
      this.#typingReady = true;
      this.#chatTypingDenied = false;
      this.#cleanTyping();
    }
  }

  async #connect(sink: ChannelSink): Promise<void> {
    const logger = quietLogger(sink.log);
    const opened = Promise.withResolvers<void>();
    let connected = false;
    const ws = new WSClient({
      appId: this.#appId!,
      appSecret: this.#appSecret!,
      domain: this.#base,
      logger,
      loggerLevel: LoggerLevel.warn,
      httpInstance: fetchInstance(),
      source: "pots",
      wsConfig: { pingTimeout: PONG_TIMEOUT_S },
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      onReady: () => {
        connected = true;
        opened.resolve();
      },
      onError: (error) => {
        opened.reject(new Error(`Feishu's long connection failed: ${error.message}. In the developer console, under Events & Callbacks, the subscription mode must be "long connection".`));
        if (connected) sink.connection({ state: "gave up", reason: error.message });
      },
      onReconnecting: () => sink.connection({ state: "dropped", reason: "the connection closed" }),
      onReconnected: () => sink.connection({ state: "back", replayed: false }),
    });
    this.#ws = ws;
    const dispatcher = new Dispatcher((data) => this.#take(sink, inNewFormat(data as PushedEvent | OldPushedEvent)), logger);
    await ws.start({ eventDispatcher: dispatcher });
    await opened.promise;
  }

  async stop(): Promise<void> {
    const ws = this.#ws;
    this.#ws = undefined;
    ws?.close({ force: true });
    this.#typingReady = false;
    this.#typingOn.clear();
    this.#typingAgain.clear();
    clearTimeout(this.#typingTimer);
    const finalTyping = AbortSignal.timeout(1_000);
    while (!finalTyping.aborted) {
      this.#cleanTyping(finalTyping);
      if (!this.#typingJobs.size) break;
      await abortable(Promise.race(this.#typingJobs.values()), finalTyping).catch(() => {});
    }
    this.#stopping.abort();
    await Promise.allSettled(this.#typingJobs.values());
    await this.#storing.catch(() => {});
    this.#flushState();
  }

  savedStarts(): SavedStarts | undefined {
    return savedStarts<number>(this.#stateFile, (chat) => this.place(chat), (at) => at);
  }

  #take(sink: ChannelSink, pushed: PushedEvent): Promise<unknown> {
    const work = this.#storing.then(async () => {
      const stored = await this.#toStore(pushed);
      const click = pushed.header.event_type === "card.action.trigger" ? pushed.event : undefined;
      const context = click?.context;
      const id = click?.action?.tag === "button" ? onceValue(click.action.value) : undefined;
      const once = id !== undefined && context?.open_chat_id && context.open_message_id ? {
        message: this.message(context.open_chat_id, context.open_message_id), place: this.place(context.open_chat_id),
        person: click.operator?.open_id ? this.person(click.operator.open_id) : undefined,
      } : undefined;
      const press = await sink.receive(stored.id, stored.raw, once);
      if (press === "first" && once && id !== undefined) {
        try {
          // The callback carries the card's message ID, not the card, and must be answered within 3 seconds: https://open.feishu.cn/document/feishu-cards/card-callback-communication
          const [message] = await sink.logged(once.message, "own") as ApiMessage[];
          const card = JSON.parse(message?.body?.content ?? "null");
          const by = click.operator.open_id;
          const data = answeredCard(card, id, this.#state.people[by]?.name ?? by);
          return { card: { type: "raw", data } };
        } catch (error) {
          sink.log("card not changed", { message: once.message, error: String(error) });
        }
      }
      return click ? {} : undefined;
    });
    this.#storing = work.catch((error: unknown) => sink.log("event not stored; Feishu pushes it again", { error: String(error) }));
    return work;
  }

  async #toStore(pushed: PushedEvent): Promise<{ id: string; raw: Raw }> {
    const type = pushed.header.event_type;
    const { token: _token, ...header } = pushed.header;
    const { token: _cardToken, ...body } = (pushed.event ?? {}) as Record<string, unknown>;
    const event = { ...pushed, header, event: type === "card.action.trigger" ? body : pushed.event };
    const e = pushed.event ?? {};
    switch (type) {
      case "im.message.receive_v1": {
        const message = e.message as EventMessage;
        this.#learn(fromEvent(e));
        // Feishu may push one message twice, and says to dedupe by message_id, not event_id: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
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
      case "drive.notice.comment_add_v1": {
        const notice = commentNotice(e);
        return { id: notice ? `comment:${notice.comment}:${notice.reply ?? header.event_id}` : `${type}:${header.event_id}`, raw: { source: "event", event } };
      }
      case "im.chat.member.bot.added_v1":
      case "im.chat.member.bot.deleted_v1":
      case "im.chat.member.user.added_v1":
      case "im.chat.member.user.deleted_v1":
      case "im.chat.member.user.withdrawn_v1":
      case "im.chat.updated_v1":
      case "im.chat.disbanded_v1":
        this.#learnChatEvent(type, e);
        return { id: `${type}:${header.event_id}`, raw: { source: "event", event } };
      case "im.message.message_read_v1": {
        const [first] = (e.message_id_list ?? []) as string[];
        const chat = this.#state.dms[e.reader?.reader_id?.open_id] ?? (first && (await this.#chatOfMessage(first)));
        return { id: `${type}:${header.event_id}`, raw: { source: "event", event, ...(chat ? { chat } : {}) } };
      }
      default:
        return { id: `${type}:${header.event_id}`, raw: { source: "event", event } };
    }
  }

  async #chatOfMessage(messageId: string): Promise<string | undefined> {
    const known = this.#state.messages[messageId];
    if (known) return known;
    try {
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

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    if ("chat" in parsed) return this.place(parsed.chat);
    return "doc" in parsed ? this.#docPlace(parsed.doc) : undefined;
  }

  place(chat: string): Address {
    return `${this.id}:#${chat}`;
  }

  message(chat: string, message: string): Address {
    return `${this.id}:#${chat}/${message}`;
  }

  #docPlace(file: DocFile): Address {
    return `${this.id}:doc/${file.type}/${file.token}`;
  }

  #docReply(file: DocFile, comment: string, reply?: string): Address {
    return `${this.#docPlace(file)}/${comment}${reply ? `/${reply}` : ""}`;
  }

  person(id: string): Address {
    return `${this.id}:@${id}`;
  }

  #parse(address: Address): { chat: string; message?: string } | { user: string } | { doc: DocFile; comment?: string; reply?: string } {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#(oc_[\w-]+)(?:\/(om_[\w-]+))?$/.exec(rest);
    if (place) return { chat: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    const person = /^@((?:ou|cli|on)_[\w-]+)$/.exec(rest);
    if (person) return { user: person[1]! };
    const doc = /^doc\/([a-z]+)\/([\w-]+)(?:\/([\w-]+))?(?:\/([\w-]+))?$/.exec(rest);
    if (doc) return { doc: { type: doc[1]!, token: doc[2]! }, ...(doc[3] ? { comment: doc[3] } : {}), ...(doc[4] ? { reply: doc[4] } : {}) };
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

  async translate(value: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    const raw = value as Raw;
    if (raw.source === "history") {
      const message = fromApi(raw.message, receivedAt);
      if (message.deleted) {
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
    if (raw.source === "comment") return [await this.#commentReply(raw.file, raw.comment, raw.reply, raw, receivedAt, raw.sendId)];
    const { header, event: e = {} } = raw.event;
    const at = msOf(header.create_time) ?? receivedAt;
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
        const added = header.event_type === "im.message.reaction.created_v1";
        const emoji = e.reaction_type?.emoji_type ?? "?";
        const working = emoji === TYPING && appOperator(e);
        return [
          {
            kind: working ? "state" : added ? "reaction_added" : "reaction_removed",
            at: Number(e.action_time) || at,
            ...(chat ? { place: await this.#placeInfo(chat), message: this.message(chat, e.message_id) } : {}),
            ...(by ? { person: by } : {}),
            fromMe: by?.address === this.me?.address,
            text: working ? (added ? "working_started" : "working_stopped") : emoji,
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
        if (users.length === 0) return [await this.#other(header.event_type, e, at)];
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
        return [await this.#interaction(e, at)];
      case "im.message.message_read_v1": {
        const reader = e.reader?.reader_id?.open_id;
        const place = raw.chat ? await this.#placeInfo(raw.chat, undefined, "p2p") : undefined;
        const person = reader ? await this.#personInfo(reader) : undefined;
        const ids: (string | undefined)[] = e.message_id_list?.length ? e.message_id_list : [undefined];
        return ids.map((id) => ({
          kind: "receipt",
          at: msOf(e.reader?.read_time) ?? at,
          ...(place ? { place } : {}),
          ...(raw.chat && id ? { message: this.message(raw.chat, id) } : {}),
          ...(person ? { person } : {}),
          fromMe: false,
          text: "read",
          raw: id ? { ...e, message_id_list: [id] } : e,
        }));
      }
      case "drive.notice.comment_add_v1": {
        const notice = commentNotice(e);
        return notice ? this.#comment(notice, e, at) : [await this.#other(header.event_type, e, at)];
      }
      default:
        return [await this.#other(header.event_type, e, at)];
    }
  }

  async #other(name: string, e: any, at: number): Promise<Happening> {
    const who = doerOf(e);
    const person = who ? await this.#personInfo(who) : undefined;
    const chat: unknown = e.chat_id ?? e.open_chat_id;
    return {
      kind: "other",
      at,
      ...(typeof chat === "string" && chat.startsWith("oc_") ? { place: await this.#placeInfo(chat) } : {}),
      ...(person ? { person } : {}),
      fromMe: person !== undefined && person.address === this.me?.address,
      text: name,
      raw: e,
    };
  }

  async #message(kind: "message" | "edit" | "system", m: Message, raw: unknown, sendId?: string): Promise<Happening> {
    this.#learn(m);
    const root = m.threadId ? (m.rootId ?? m.id) : undefined;
    const thread = root ? this.message(m.chat, root) : undefined;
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

  async #comment(notice: CommentNotice, e: any, at: number): Promise<Happening[]> {
    const { file, comment } = notice;
    const by = doerOf(e) ?? notice.by;
    const { quote, before, reply, unread } = await this.#readComment({ ...notice, ...(by ? { by } : {}) });
    const said: CommentReply = { reply_id: notice.reply, user_id: by, ...reply };
    await Promise.all([...new Set([...before, said].flatMap((each) => [each.user_id ?? [], personsIn(each)].flat()))].map((id) => this.#personInfo(id)));
    const earlier: Happening[] = [];
    for (const each of before) earlier.push({ ...(await this.#commentReply(file, comment, each, each, at)), past: true });
    const now = await this.#commentReply(file, comment, said, e, at);
    return [
      ...earlier,
      {
        ...now,
        mentionsMe: notice.mentioned || now.mentionsMe === true,
        ...(unread === undefined ? {} : { text: `(Pots could not read this comment: ${unread})` }),
        ...(quote ? { quote: { text: quote } } : {}),
      },
    ];
  }

  async #commentReply(file: DocFile, comment: string, reply: CommentReply, raw: unknown, receivedAt: number, sendId?: string): Promise<Happening> {
    const mentioned = personsIn(reply);
    const people = new Map<string, PersonInfo>();
    for (const id of new Set([...(reply.user_id ? [reply.user_id] : []), ...mentioned])) people.set(id, await this.#personInfo(id));
    const person = sendId === undefined ? people.get(reply.user_id ?? "") : this.me;
    return {
      kind: "message",
      at: msOf(reply.create_time) ?? receivedAt,
      place: await this.#docInfo(file),
      message: this.#docReply(file, comment, reply.reply_id),
      thread: this.#docReply(file, comment),
      ...(person ? { person } : {}),
      fromMe: sendId !== undefined || (person !== undefined && person.address === this.me?.address),
      mentionsMe: mentioned.includes(this.#bot?.openId ?? ""),
      text: commentText(reply, (id) => people.get(id)?.name),
      ...(mentioned.length ? { mentions: [...new Set(mentioned.map((id) => people.get(id)!.address))] } : {}),
      ...(sendId === undefined ? {} : { sendId }),
      raw,
    };
  }

  /** The notice names the comment and does not give its text: https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/notice/events/comment_add */
  async #readComment(notice: CommentNotice): Promise<CommentRead & { unread?: string }> {
    const signal = AbortSignal.any([this.#stopping.signal, AbortSignal.timeout(COMMENT_READ_MS)]);
    const until = Date.now() + COMMENT_LAG_MS;
    let read: CommentRead = { before: [] };
    try {
      for (;;) {
        read = await this.#lookUpComment(notice, signal);
        if (read.reply) return read;
        if (Date.now() >= until) return { ...read, unread: "Feishu does not have it" };
        await sleep(1_000, undefined, { signal });
      }
    } catch (error) {
      this.#stopping.signal.throwIfAborted();
      return { ...read, unread: signal.aborted ? `Feishu did not give it within ${COMMENT_READ_MS / 1000} s` : error instanceof Error ? error.message : String(error) };
    }
  }

  async #lookUpComment({ file, comment, reply, by }: CommentNotice, signal: AbortSignal): Promise<CommentRead> {
    const { items } = (await this.#api("POST", `${commentsPath(file)}/batch_query`, { file_type: file.type, user_id_type: "open_id" }, { body: { comment_ids: [comment] }, signal })) as { items?: DocComment[] };
    const item = items?.[0];
    if (!item) return { before: [] };
    const find = (replies: readonly CommentReply[]) => replies.findLastIndex((each) => (reply ? each.reply_id === reply : by === undefined || each.user_id === by));
    let replies = item.reply_list?.replies ?? [];
    if (item.has_more || find(replies) < 0) replies = await this.#commentReplies(file, comment, signal);
    const at = find(replies);
    return { ...(item.quote ? { quote: item.quote } : {}), before: at < 0 ? replies : replies.slice(0, at), ...(at < 0 ? {} : { reply: replies[at]! }) };
  }

  async #commentReplies(file: DocFile, comment: string, signal: AbortSignal): Promise<readonly CommentReply[]> {
    const replies: CommentReply[] = [];
    for (let token: string | undefined; ; ) {
      const page = (await this.#api("GET", `${commentsPath(file)}/${encodeURIComponent(comment)}/replies`, { file_type: file.type, user_id_type: "open_id", page_size: 100, ...(token ? { page_token: token } : {}) }, { signal })) as {
        items?: CommentReply[];
        has_more?: boolean;
        page_token?: string;
      };
      replies.push(...(page.items ?? []));
      if (!page.has_more || !page.page_token) return replies;
      token = page.page_token;
    }
  }

  async #docInfo(file: DocFile): Promise<PlaceInfo> {
    const known = (this.#state.docs[`${file.type}/${file.token}`] ??= {});
    if (!(known.checked && Date.now() - known.checked < NAME_RETRY_MS)) {
      try {
        const body = { request_docs: [{ doc_token: file.token, doc_type: file.type }], with_url: false };
        const { metas } = (await this.#api("POST", "/drive/v1/metas/batch_query", {}, { body, signal: AbortSignal.timeout(5_000) })) as { metas?: { title?: string }[] };
        if (metas?.[0]?.title) known.title = metas[0].title;
      } catch (error) {
        this.#env.log("document's title not found", { file: file.token, error: String(error) });
      }
      known.checked = Date.now();
      this.#save();
    }
    return { address: this.#docPlace(file), kind: "document", ...(known.title ? { name: known.title } : {}) };
  }

  async #interaction(e: any, at: number): Promise<Happening> {
    const chat = e.context?.open_chat_id as string | undefined;
    const messageId = e.context?.open_message_id as string | undefined;
    const by = e.operator?.open_id ? await this.#personInfo(e.operator.open_id) : undefined;
    const action = e.action ?? {};
    const lines: string[] = [];
    const what = action.form_value ? "submitted a form" : `used ${action.tag ?? "a component"}`;
    const id = action.tag === "button" ? onceValue(action.value) : undefined;
    const value = id === undefined ? action.value : typeof action.value === "string" ? id : { ...action.value, id };
    lines.push(`${what}${action.name ? ` ${JSON.stringify(action.name)}` : ""}${value !== undefined ? ` with value ${JSON.stringify(value)}` : ""}`);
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

  async #operator(e: any): Promise<PersonInfo | undefined> {
    if (e.operator_type === "app" || (!e.user_id?.open_id && e.app_id)) return this.#personInfo(e.app_id, "app");
    return e.user_id?.open_id ? this.#personInfo(e.user_id.open_id) : undefined;
  }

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

  #dmName(chat: string): string | undefined {
    const person = Object.entries(this.#state.dms).find(([, each]) => each === chat)?.[0];
    return person ? this.#state.people[person]?.name : undefined;
  }

  #learn(m: Message): void {
    this.#rememberMessage(m.id, m.chat);
    const chat = (this.#state.chats[m.chat] ??= {});
    if (m.chatType && chat.kind !== m.chatType) chat.kind = m.chatType;
    if (m.chatType === "p2p" && m.sender?.startsWith("ou_") && m.sender !== this.#bot?.openId) this.#state.dms[m.sender] = m.chat;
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

  #save(): void {
    if (this.#saveTimer || this.#stopping.signal.aborted) return;
    this.#saveTimer = setTimeout(() => this.#flushState(), 1000);
    this.#saveTimer.unref();
  }

  #flushState(): boolean {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    try {
      writeState(this.#stateFile, this.#state);
      return true;
    } catch (error) {
      this.#env.log("could not keep what the channel learned", { error: String(error) });
      return false;
    }
  }

  async backfill(sink: ChannelSink, missed: MissedMessages): Promise<void> {
    const { signal } = missed;
    const offered = new Set<string>();
    let quota: unknown;
    const read = async (chat: string) => {
      if (offered.has(chat)) return;
      offered.add(chat);
      await missed.read(this.place(chat), async (since) => {
        try {
          await this.#backfillChat(sink, chat, since, missed);
        } catch (error) {
          if (isQuota(error)) quota = error;
          if (!notForBot(error)) throw error;
        }
      });
      if (quota) throw quota;
    };
    const readDms = async () => {
      for (const [chat, { kind }] of Object.entries(this.#state.chats)) if (kind === "p2p") await read(chat);
    };
    await readDms();
    for (const place of await sink.places()) {
      const chat = this.#chatOf(place);
      if (chat && this.#state.chats[chat]?.kind === undefined) await read(chat);
    }
    for (let pageToken: string | undefined; ; ) {
      const page = (await this.#api("GET", "/im/v1/chats", { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) }, { signal })) as {
        items?: { chat_id: string; name?: string; description?: string; chat_mode?: string }[];
        has_more?: boolean;
        page_token?: string;
      };
      for (const chat of page.items ?? []) {
        const known = (this.#state.chats[chat.chat_id] ??= {});
        if (chat.name !== undefined) known.name = chat.name;
        if (chat.description !== undefined) known.description = chat.description;
        // The chat list has no p2p chats: https://open.feishu.cn/document/server-docs/group/chat/list
        known.kind = chat.chat_mode ?? (known.kind === "p2p" ? known.kind : "group");
        if (chat.chat_mode === "topic") known.topics = true;
      }
      this.#save();
      for (const chat of page.items ?? []) await read(chat.chat_id);
      if (page.has_more === true && !page.page_token) throw new Error("Feishu said there are more chats but gave no page token");
      if (!page.has_more) break;
      pageToken = page.page_token;
    }
    await readDms();
  }

  async #backfillChat(sink: ChannelSink, chat: string, since: number, { since: lostAt, signal }: MissedMessages): Promise<void> {
    const found: ApiMessage[] = [];
    let unread: unknown;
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
    const place = this.place(chat);
    for (const thread of (await sink.threads(place)).slice(0, BACKFILL_THREADS)) {
      const logged = (await sink.logged(thread).catch(() => [])).map(messageOfRaw);
      const last = Math.max(0, ...logged.map((message) => Number(message?.create_time) || 0));
      if (last && last < lostAt - QUIET_THREAD_MS) break;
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
        if (!notForBot(error)) unread = error;
      }
    }
    found.sort((a, b) => Number(a.create_time) - Number(b.create_time));
    for (const message of found) {
      signal.throwIfAborted();
      await this.#storeHistory(sink, message, chat);
    }
    if (unread) throw unread;
  }

  async #listMessages(query: Record<string, string | number | undefined>, signal: AbortSignal): Promise<{ items: ApiMessage[]; hasMore: boolean; pageToken?: string }> {
    // card_msg_content_type user_card_content gives a card's JSON as it was sent: https://open.feishu.cn/document/server-docs/im-v1/message/list
    const params = Object.fromEntries(Object.entries({ ...query, page_size: PAGE_SIZE, card_msg_content_type: "user_card_content" }).filter(([, value]) => value !== undefined)) as Record<string, string | number>;
    const page = (await this.#api("GET", "/im/v1/messages", params, { signal })) as { items?: ApiMessage[]; has_more?: boolean; page_token?: string };
    if (page.has_more === true && !page.page_token) throw new Error("Feishu said there are more messages but gave no page token");
    return { items: page.items ?? [], hasMore: page.has_more === true, ...(page.page_token ? { pageToken: page.page_token } : {}) };
  }

  async #storeHistory(sink: ChannelSink, message: ApiMessage, chat: string): Promise<void> {
    const full = { ...message, chat_id: message.chat_id ?? chat };
    this.#rememberMessage(full.message_id, full.chat_id);
    const id = full.deleted ? `recalled:${full.message_id}` : full.updated ? editId(full) : `message:${full.message_id}`;
    await sink.receive(id, { source: "history", message: full } satisfies Raw);
  }

  buttons(to: Address, text: string, choices: Choices): true | string {
    if ("doc" in this.#parse(to)) return "a Feishu document comment has no buttons";
    if (choices.length > MAX_BUTTONS || choices.some((choice) => choice.length > MAX_BUTTON_TEXT)) return `a Feishu card holds at most ${MAX_BUTTONS} buttons, each of at most ${MAX_BUTTON_TEXT} characters`;
    return tooLarge(this.#body(text, choices)) ? "with the buttons, the message would pass Feishu's 30 KB" : true;
  }

  checkText(to: Address, text: string, line?: AutomaticLine, choices?: Choices): string | undefined {
    const parsed = this.#parse(to);
    if (!("doc" in parsed)) return tooLarge(this.#body(text, choices));
    if (!this.#commentOf(to, line)) return `${to} is a document: send to a comment in it, ${to}/<comment ID>`;
    return commentTooLong(commentElements(text, this.#mentionPattern()));
  }

  #commentOf(to: Address, line?: AutomaticLine): { file: DocFile; comment: string } | undefined {
    for (const address of [to, line?.answering]) {
      const parsed = address === undefined ? undefined : this.#parse(address);
      if (parsed && "doc" in parsed && parsed.comment) return { file: parsed.doc, comment: parsed.comment };
    }
    return undefined;
  }

  async #sendComment({ file, comment }: { file: DocFile; comment: string }, text: string, sendId: string): Promise<SentMessage> {
    const content = { elements: commentElements(text, this.#mentionPattern()) };
    await this.#sink?.sending(this.#docPlace(file));
    const reply = (await this.#api("POST", `${commentsPath(file)}/${encodeURIComponent(comment)}/replies`, { file_type: file.type, user_id_type: "open_id" }, { body: { content } }).catch((error: unknown) => {
      if (!(error instanceof FeishuError && error.code === COMMENT_PARAMETER_CODE)) throw error;
      throw new NotSent(`${error.message}. A comment on the whole document and a resolved comment take no reply: add a new comment to the document with call "POST /open-apis${commentsPath(file)}?file_type=${file.type}"`, { cause: error });
    })) as CommentReply;
    if (!reply.reply_id) throw new Unclear("Feishu's answer has no reply ID");
    return this.#sentComment(file, comment, { ...reply, content }, sendId);
  }

  #sentComment(file: DocFile, comment: string, reply: CommentReply, sendId: string): SentMessage {
    return { message: this.#docReply(file, comment, reply.reply_id), place: this.#docPlace(file), raw: { source: "comment", sendId, file, comment, reply } satisfies Raw };
  }

  canFindSent(to: Address): boolean {
    return this.#commentOf(to) !== undefined;
  }

  /** A reply has no idempotency key, so the bot looks for the words it sent: https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment-reply/create */
  async findSent(to: Address, sendId: string, since: number, text: string, ofOtherSends: ReadonlySet<Address>): Promise<SentMessage> {
    const { file, comment } = this.#commentOf(to)!;
    const wanted: CommentReply = { content: { elements: commentElements(text, this.#mentionPattern()) } };
    const until = Date.now() + COMMENT_LAG_MS;
    for (;;) {
      for (const reply of await this.#commentReplies(file, comment, this.#stopping.signal)) {
        if (reply.user_id !== this.#bot?.openId || (msOf(reply.create_time) ?? 0) < since - SENT_CLOCK_SKEW_MS || !sameWords(reply, wanted)) continue;
        if (!ofOtherSends.has(this.#docReply(file, comment, reply.reply_id))) return this.#sentComment(file, comment, reply, sendId);
      }
      if (Date.now() >= until) throw new Unclear("the comment does not show the reply");
      await sleep(1_000, undefined, { signal: this.#stopping.signal });
    }
  }

  /**
   * A post's md element takes CommonMark and GFM, tables too:
   * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json
   * Requests with the same uuid send at most one message within an hour: https://open.feishu.cn/document/server-docs/im-v1/message/create
   * With choices it sends a card, whose markdown names a person as <at id=…></at>: https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/rich-text
   */
  async send(to: Address, text: string, sendId: string, line?: AutomaticLine, choices?: Choices): Promise<SentMessage> {
    const inComment = this.#commentOf(to, line);
    if (inComment) return this.#sendComment(inComment, text, sendId);
    const body = this.#body(text, choices);
    const refused = tooLarge(body);
    if (refused) throw new NotSent(refused);
    const uuid = createHash("sha256").update(sendId).digest("base64url").slice(0, 40);
    const parsed = this.#parse(to);
    let message: ApiMessage;
    if ("doc" in parsed) throw new NotSent(`${to} is a document, not a comment in it`);
    if ("user" in parsed) {
      if (!parsed.user.startsWith("ou_")) throw new NotSent(`${to} is an app: a message goes to a person (an open ID, ou_…) or a chat`);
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
    if (typeof message.message_id !== "string" || !message.message_id) throw new Error("Feishu's answer to the send has no message ID");
    const chat = message.chat_id ?? ("chat" in parsed ? parsed.chat : undefined);
    if (!chat) throw new Error("Feishu did not say which chat the message went to");
    const sent = cardAsSent({ ...message, chat_id: chat }, body.content);
    this.#rememberMessage(sent.message_id, chat);
    if ("user" in parsed) {
      this.#state.dms[parsed.user] = chat;
      (this.#state.chats[chat] ??= {}).kind = "p2p";
    }
    return { message: this.message(chat, sent.message_id), place: this.place(chat), raw: { source: "sent", sendId, message: sent } satisfies Raw };
  }

  #body(text: string, choices?: Choices): { msg_type: "post" | "interactive"; content: string } {
    if (choices) {
      const markdown = keepLineBreaks(text.replace(this.#mentionPattern(), (_whole, id: string) => `<at id=${id}></at>`));
      const buttons = choices.map((choice, index) => ({
        tag: "column",
        elements: [{ tag: "button", text: { tag: "plain_text", content: choice }, behaviors: [{ type: "callback", value: { id: choiceId(index), choice } }] }],
      }));
      const card = { schema: "2.0", config: { update_multi: true }, body: { elements: [{ tag: "markdown", content: markdown }, { tag: "column_set", flex_mode: "flow", columns: buttons }] } };
      return { msg_type: "interactive", content: JSON.stringify(card) };
    }
    const mentioned = text.replace(this.#mentionPattern(), (_whole, id: string) => `<at user_id="${id}">${escapeHtml(this.#state.people[id]?.name ?? "")}</at>`);
    const content = { zh_cn: { content: [[{ tag: "md", text: keepLineBreaks(mentioned) }]] } };
    return { msg_type: "post", content: JSON.stringify(content) };
  }

  /** Feishu drops a repeat of a uuid for an hour (https://open.feishu.cn/document/server-docs/im-v1/message/create), less the time a request may take. */
  readonly repeatsDroppedFor = 55 * 60_000;

  #mentionPattern(): RegExp {
    const prefix = this.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`<@?${prefix}:@((?:ou|on)_[\\w-]+)>`, "g");
  }

  readonly working: WorkingSign = {
    every: 60_000,
    on: "message",
    show: async (at, signal) => {
      if (!this.#typingReady || signal?.aborted) return;
      const target = this.#typingTarget(at);
      if (!target || !this.#canShowTyping(target)) return;
      this.#typingOn.add(at);
      const isOn = this.#state.typing[at] === 0 && !this.#typingRetry.has(at);
      if (isOn || this.#typingJobs.has(at) || Date.now() < Math.max(this.#state.typing[at] ?? 0, this.#typingAgain.get(at)?.at ?? 0)) return;
      this.#addTyping(at, target);
    },
    stop: async (at) => {
      this.#typingOn.delete(at);
      this.#typingAgain.delete(at);
      this.#scheduleTypingCleanup();
    },
  };

  #typingTarget(at: Address): "chat" | "doc" | undefined {
    const parsed = this.#parse(at);
    if ("doc" in parsed && parsed.reply) return "doc";
    if ("chat" in parsed && parsed.message) return "chat";
    return undefined;
  }

  #canShowTyping(target: "chat" | "doc"): boolean {
    return target === "doc" || (this.#chatTyping && !this.#chatTypingDenied && Date.now() >= this.#state.typingQuotaUntil);
  }

  #addTyping(at: Address, target: "chat" | "doc"): void {
    this.#typingJob(at, async () => {
      if (!this.#typingOn.has(at) || !this.#canShowTyping(target)) return;
      const mayBeThere = this.#state.typing[at] !== undefined;
      // Feishu can still be processing an add after the caller lost its result: https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
      this.#state.typing[at] = Date.now() + TYPING_UNCERTAIN_MS;
      if (!this.#flushState()) {
        delete this.#state.typing[at];
        return;
      }
      try {
        if (mayBeThere) await this.#placeTyping(at, true, AbortSignal.timeout(TYPING_REQUEST_MS));
        await this.#placeTyping(at, false, AbortSignal.timeout(TYPING_REQUEST_MS));
        this.#state.typing[at] = 0;
        this.#typingAgain.delete(at);
        this.#typingRetry.delete(at);
      } catch (error) {
        if (error instanceof FeishuError && error.code !== REACTION_BUSY && !mayBeThere) delete this.#state.typing[at];
        const last = this.#typingAgain.get(at);
        const wait = last ? last.wait * 2 : TYPING_UNCERTAIN_MS;
        if (this.#typingOn.has(at)) this.#typingAgain.set(at, { at: Date.now() + wait, wait });
        if (target === "chat") {
          this.#pauseChatTypingOnQuota(error);
          if (error instanceof FeishuError && (error.code === REACTION_SCOPE_DENIED || error.status === 403 && error.code === undefined)) this.#chatTypingDenied = true;
        }
        if (!last && !this.#stopping.signal.aborted) this.#env.log("could not add Typing reaction", { at, error: String(error) });
      }
      this.#flushState();
    });
  }

  #typingJob(at: Address, work: () => Promise<true | void>): void {
    const job = Promise.resolve().then(work).then((removed) => {
      this.#typingJobs.delete(at);
      const target = removed && this.#typingReady && this.#typingOn.has(at) && this.#typingTarget(at);
      if (target) this.#addTyping(at, target);
      this.#scheduleTypingCleanup();
    });
    this.#typingJobs.set(at, job);
  }

  #cleanupDue(at: Address): number {
    const quota = this.#chatOf(at) ? this.#state.typingQuotaUntil : 0;
    return Math.max(quota, this.#state.typing[at]!, this.#typingRetry.get(at)?.at ?? 0);
  }

  #scheduleTypingCleanup(): void {
    clearTimeout(this.#typingTimer);
    if (!this.#typingReady || this.#typingJobs.size >= TYPING_CLEANUP_LIMIT) return;
    let first = Infinity;
    for (const at of Object.keys(this.#state.typing)) {
      if (!this.#typingOn.has(at) && !this.#typingJobs.has(at)) first = Math.min(first, this.#cleanupDue(at));
    }
    if (first === Infinity) return;
    this.#typingTimer = setTimeout(() => this.#cleanTyping(), Math.min(2 ** 31 - 1, Math.max(0, first - Date.now())));
    this.#typingTimer.unref();
  }

  #cleanTyping(stopping?: AbortSignal): void {
    for (const at of Object.keys(this.#state.typing)) {
      if (this.#typingJobs.size >= TYPING_CLEANUP_LIMIT) break;
      if (this.#typingOn.has(at) || this.#typingJobs.has(at) || this.#cleanupDue(at) > Date.now()) continue;
      this.#typingJob(at, async () => {
        if (this.#typingOn.has(at) || this.#cleanupDue(at) > Date.now()) return;
        try {
          const timeout = AbortSignal.timeout(TYPING_REQUEST_MS);
          await this.#placeTyping(at, true, stopping ? AbortSignal.any([stopping, timeout]) : timeout);
        } catch (error) {
          if (!(error instanceof FeishuError && error.code !== undefined && MESSAGE_GONE.has(error.code))) {
            if (!stopping?.aborted && !this.#stopping.signal.aborted) {
              if (this.#chatOf(at)) this.#pauseChatTypingOnQuota(error);
              const last = this.#typingRetry.get(at);
              const delay = Math.min(TYPING_RETRY_MAX_MS, last ? last.delay * 4 : 1_000);
              this.#typingRetry.set(at, { delay, at: Date.now() + delay });
              if (!last) this.#env.log("could not remove Typing reaction; will try again", { at, error: String(error) });
            }
            return;
          }
        }
        this.#typingRetry.delete(at);
        delete this.#state.typing[at];
        this.#flushState();
        return true;
      });
    }
    this.#scheduleTypingCleanup();
  }

  #pauseChatTypingOnQuota(error: unknown): void {
    if (!isQuota(error) || Date.now() < this.#state.typingQuotaUntil) return;
    const now = new Date(Date.now());
    // Feishu resets the quota on the first of the month: https://open.feishu.cn/document/uAjLw4CM/ugTN1YjL4UTN24CO1UjN/platform-updates-/custom-app-api-call-limit
    const firstInEveryTimeZone = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12);
    this.#state.typingQuotaUntil = firstInEveryTimeZone;
    this.#flushState();
    this.#env.log("Chat Typing reactions paused until the monthly quota resets", { until: this.#state.typingQuotaUntil });
  }

  async #placeTyping(address: Address, remove: boolean, signal: AbortSignal): Promise<void> {
    const parsed = this.#parse(address);
    if ("doc" in parsed) return this.#reactToReply(address, TYPING, remove, signal);
    if ("chat" in parsed && parsed.message) {
      const id = await this.#reactInChat(parsed.message, TYPING, remove, signal);
      if (!remove && !id) throw new Unclear("Feishu's answer to adding Typing has no reaction ID");
    }
  }

  #replyAt(address: Address): { file: DocFile; reply: string } | undefined {
    const parsed = this.#parse(address);
    return "doc" in parsed && parsed.reply ? { file: parsed.doc, reply: parsed.reply } : undefined;
  }

  /** To add one that is there, or remove one that is not, succeeds: https://open.feishu.cn/.well-known/skills/lark-drive/references/lark-drive-comment-reaction.md */
  async #reactToReply(address: Address, type: string, remove: boolean, signal?: AbortSignal): Promise<void> {
    const at = this.#replyAt(address);
    if (!at) throw new Error(`not a message address: ${address}`);
    const body = { action: remove ? "delete" : "add", reaction_type: type, reply_id: at.reply };
    await this.#api("POST", `/drive/v2/files/${encodeURIComponent(at.file.token)}/comments/reaction`, { file_type: at.file.type }, { body, ...(signal ? { signal } : {}) });
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    const type = emojiType(emoji);
    if ("doc" in parsed) return this.#reactToReply(message, type, remove);
    if (!("chat" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    await this.#reactInChat(parsed.message, type, remove);
  }

  async #reactInChat(message: string, type: string, remove: boolean, signal?: AbortSignal): Promise<string | undefined> {
    const path = `/im/v1/messages/${encodeURIComponent(message)}/reactions`;
    const key = `${message} ${type}`;
    try {
      if (!remove) {
        const known = this.#state.reactions[key];
        if (known) return known;
        const added = (await this.#api("POST", path, {}, { body: { reaction_type: { emoji_type: type } }, signal })) as { reaction_id?: string };
        if (added.reaction_id) this.#rememberReaction(key, added.reaction_id);
        return added.reaction_id;
      }
      let id: string | undefined = this.#state.reactions[key];
      if (!id) {
        const mine = new Set([this.#appId, this.#bot?.openId]);
        let token: string | undefined;
        for (let page = 0; !id && page < 5; page++) {
          const listed = (await this.#api("GET", path, { reaction_type: type, page_size: 50, ...(token ? { page_token: token } : {}) }, { signal })) as {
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
      await this.#api("DELETE", `${path}/${encodeURIComponent(id)}`, {}, { signal }).catch((error: unknown) => {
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
      if (verb === "POST" && messagePath && !messagePath[1] && query.receive_id_type === "chat_id" && typeof params.receive_id === "string") {
        await this.#sink?.sending(this.place(params.receive_id));
      } else if (verb === "POST" && messagePath?.[2]) {
        const chat = this.#state.messages[messagePath[1]!];
        if (chat) await this.#sink?.sending(this.place(chat));
      }
      result = await this.#api(verb, path, query, upload ? { form: upload, whole: true } : { body: params, whole: true });
      if (messagePath && (verb === "POST" ? !messagePath[1] || messagePath[2] : messagePath[1] && !messagePath[2])) {
        await this.#storeOwn(verb, verb === "POST" ? undefined : messagePath[1], params, (result as { data?: unknown }).data);
      }
    }
    return result;
  }

  async #storeOwn(verb: string, edited: string | undefined, params: Record<string, unknown>, data: unknown): Promise<void> {
    let message = data as ApiMessage | undefined;
    if (!message?.message_id && edited) {
      // PATCH on a card answers with empty data: https://open.feishu.cn/document/server-docs/im-v1/message-card/patch
      const chat = this.#state.messages[edited];
      if (!chat) return;
      const now = String(Date.now());
      message = { message_id: edited, chat_id: chat, msg_type: "interactive", body: { content: String(params.content ?? "") }, update_time: now, create_time: now, updated: true, sender: { id: this.#appId!, id_type: "app_id", sender_type: "app" } };
    }
    if (!message?.message_id || !message.chat_id) return;
    if (edited) message = { ...message, updated: true };
    message = cardAsSent(message, params.content);
    const chat: string = message.chat_id!;
    this.#rememberMessage(message.message_id, chat);
    const eventId =
      verb === "PATCH"
        ? `call:${message.message_id}:${message.update_time}:${createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 12)}`
        : edited
          ? editId(message)
          : `message:${message.message_id}`;
    await this.#sink?.store(eventId, { source: "sent", message } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { event: eventId, error: String(error) }));
  }

  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const match = /^feishu-file:(om_[\w-]+)\/([^?]+)\?type=(image|file)$/.exec(file.url ?? "");
    if (!match) throw new Error(`not a Feishu file URL: ${file.url}`);
    const response = await this.#request("GET", `/im/v1/messages/${match[1]}/resources/${encodeURIComponent(match[2]!)}`, { type: match[3]! }, { signal, download: true }, async (answer) => answer);
    if (!response.body) throw new Error("Feishu gave no content for the file");
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  async #tenantToken(): Promise<string> {
    if (this.#token && Date.now() < this.#token.until) return this.#token.value;
    this.#tokenWork ??= (async () => {
      try {
        const response = await request(`${this.#base}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: this.#appId, app_secret: this.#appSecret }),
          signal: within(15_000),
        });
        const data = (await response.json().catch(() => ({}))) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
        if (data.code !== 0 || !data.tenant_access_token) throw new FeishuError("tenant_access_token", response.status, data.code, data.msg ?? response.statusText, "");
        this.#token = { value: data.tenant_access_token, until: Date.now() + Math.max((data.expire ?? 7200) - 300, 60) * 1000 };
        return data.tenant_access_token;
      } catch (error) {
        if (error instanceof FeishuError) throw error;
        throw new Error(`Feishu tenant_access_token: ${String((error as { cause?: unknown }).cause ?? error)}`, { cause: error });
      } finally {
        this.#tokenWork = undefined;
      }
    })();
    return this.#tokenWork;
  }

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
    return ask({ platform: "Feishu", what, changes: method === "POST", ms, channel: this.id, stopping: this.#stopping.signal, signal: options.signal }, async ({ signal, send, again, unclear }) => {
      for (let attempt = 1; ; attempt++) {
        const token = await abortable(this.#tenantToken(), signal);
        const response = await send(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(options.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}) },
          ...(options.form ? { body: options.form } : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        });
        const type = response.headers.get("content-type") ?? "";
        // A download that answers HTTP 200 is the file, with its type in Content-Type: https://open.feishu.cn/document/server-docs/im-v1/message/get-2
        if (response.ok && (options.download || !type.includes("application/json"))) return read(response);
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
          if (response.ok) throw new Error(`the answer is not whole JSON (${text.length} bytes)`);
        }
        if (response.ok && (data.code === 0 || data.code === undefined)) return read(new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers }));
        const hints = [
          ...(data.error?.field_violations ?? []).map((each) => `${each.field ?? "?"}: ${each.description ?? ""}`),
          ...(data.error?.helps ?? []).flatMap((each) => (each.url ? [`help: ${each.url}`] : [])),
          ...(data.error?.troubleshooter ? [`troubleshooter: ${data.error.troubleshooter}`] : []),
        ];
        const reset = Number(response.headers.get("x-ogw-ratelimit-reset") ?? response.headers.get("retry-after"));
        const error = new FeishuError(what, response.status, data.code, data.msg ?? response.statusText, hints.length ? ` (${hints.join("; ")})` : "", Number.isFinite(reset) ? reset : undefined);
        if (attempt === 1 && data.code !== undefined && TOKEN_CODES.has(data.code)) {
          this.#token = undefined;
          await again(0);
          continue;
        }
        const limited = data.code === RATE_CODE || data.code === SEND_RATE_CODE || (response.status === 429 && data.code !== QUOTA_CODE);
        if (attempt === 1 && limited && error.retryAfter !== undefined && error.retryAfter <= 5) {
          await again(Math.max(error.retryAfter, 0.2) * 1000);
          continue;
        }
        throw response.status >= 500 ? unclear(error) : error;
      }
    });
  }

  async #api(method: string, path: string, query: Record<string, string | number> = {}, options: { body?: unknown; form?: FormData; signal?: AbortSignal; whole?: boolean } = {}): Promise<unknown> {
    const data = await this.#request(method, path, query, options, async (response) => {
      const text = await response.text();
      try {
        return (text ? JSON.parse(text) : {}) as { data?: unknown };
      } catch {
        throw new Error(`the answer is not whole JSON (${text.length} bytes)`);
      }
    });
    return options.whole ? data : (data.data ?? {});
  }
}

function inNewFormat(pushed: PushedEvent | OldPushedEvent): PushedEvent {
  if ("header" in pushed && pushed.header) return pushed;
  const { token: _token, ...rest } = pushed as OldPushedEvent;
  const id = rest.uuid ?? createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 32);
  const at = Math.round(Number(rest.ts) * 1000);
  return { ...rest, header: { event_id: id, event_type: rest.event?.type ?? rest.type ?? "unknown", ...(at ? { create_time: String(at) } : {}) }, event: rest.event };
}

/** Feishu gives a time in milliseconds, in microseconds, as for a card's callback (https://open.feishu.cn/document/feishu-cards/card-callback-communication), or in seconds, as for a comment (https://open.feishu.cn/document/server-docs/docs/CommentAPI/batch_query). */
function msOf(time: string | number | undefined): number | undefined {
  const value = Number(time);
  return (value > 1e14 ? Math.floor(value / 1000) : value < 1e11 ? value * 1000 : value) || undefined;
}

const commentsPath = (file: DocFile) => `/drive/v1/files/${encodeURIComponent(file.token)}/comments`;

const DOER_KEYS = ["operator_id", "operator", "operator_id_list", "from_user_id", "sender_id"];

function doerOf(e: any): string | undefined {
  const openId = (who: any): string | undefined => {
    const one = Array.isArray(who) ? (who.length === 1 ? who[0] : undefined) : who;
    const id = one?.open_id ?? one?.id?.open_id;
    return typeof id === "string" && id ? id : undefined;
  };
  const parts = [e, ...Object.values(e)].filter((part): part is Record<string, unknown> => part !== null && typeof part === "object");
  const doers = DOER_KEYS.flatMap((key) => parts.map((part) => openId(part[key])));
  return doers.find((id) => id !== undefined) ?? openId(e.user_id) ?? openId(e);
}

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

/** The long connection's URL from its endpoint can hold a short-lived ticket: https://github.com/larksuite/node-sdk/blob/4f69725bfb011a793ea58cd9f2d0af680f9c8f5e/ws-client/index.ts#L223-L224 */
function fetchInstance(): HttpInstance {
  const answer = async (options: HttpRequestOptions<unknown>) => {
    const response = await request(options.url!, {
      method: (options.method ?? "GET").toUpperCase(),
      headers: { "content-type": "application/json", ...(options.headers ?? {}) },
      ...(options.data !== undefined ? { body: JSON.stringify(options.data) } : {}),
      signal: within(options.timeout ?? 15_000),
    }).catch((error: unknown) => {
      throw new Error(`Feishu's long connection endpoint: ${String((error as { cause?: unknown }).cause ?? error)}`);
    });
    const data = await response.json().catch(() => undefined);
    if (data === undefined) throw new Error(`Feishu's long connection endpoint answered HTTP ${response.status}`);
    return data;
  };
  const unsupported = () => Promise.reject(new Error("not used"));
  return { request: answer, get: unsupported, delete: unsupported, head: unsupported, options: unsupported, post: unsupported, put: unsupported, patch: unsupported } as HttpInstance;
}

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
      return cardText(c, people);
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

function plainText(text: string): string {
  if (!/^\s*<p>[\s\S]*<\/p>\s*$/.test(text)) return text;
  return text
    .trim()
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<\/p>\s*<p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (_whole, name: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " ", amp: "&" })[name]!);
}

function postText(c: any, people: (id: string) => string | undefined): string {
  const post = postOf(c);
  const lines: string[] = [];
  if (post.title) lines.push(`**${post.title}**`);
  // content_v2 keeps the md elements as Markdown; content has them turned into other elements: https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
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
              /*
               * A received post's at has the mention's key (@_user_1) in user_id, named in mentions:
               * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
               * A sent post's at takes the user's open_id, union_id or user_id:
               * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json
               */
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

function postOf(c: any): { title?: string; content?: any[][]; content_v2?: any[][] } {
  if (!c || typeof c !== "object") return {};
  if (c.content !== undefined || c.content_v2 !== undefined || c.title !== undefined) return c;
  return c.zh_cn ?? c.en_us ?? c.ja_jp ?? (Object.values(c)[0] as any) ?? {};
}

/**
 * A callback behavior's value is an object: https://open.feishu.cn/document/feishu-cards/configuring-card-interactions
 * The callback's action value can be a string or an object: https://open.feishu.cn/document/feishu-cards/card-callback-communication
 */
function onceValue(value: any): string | undefined {
  return onceId(typeof value === "string" ? value : value?.id);
}

/** By default Feishu gives a card in its received shape, not the card JSON that was sent: https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content */
function cardAsSent(message: ApiMessage, content: unknown): ApiMessage {
  return message.msg_type === "interactive" && typeof content === "string" ? { ...message, body: { content } } : message;
}

function answeredCard(card: any, id: string, by: string): unknown {
  let found = false;
  const mark = (node: any): void => {
    if (Array.isArray(node)) return node.forEach(mark);
    if (!node || typeof node !== "object") return;
    if (node.tag === "button") {
      const callback = node.behaviors?.find((behavior: any) => behavior.type === "callback");
      const choice = onceValue(callback?.value ?? node.value);
      if (choice === undefined) return;
      node.disabled = true;
      if (choice === id) {
        node.text = { tag: "plain_text", content: `✓ ${node.text?.content ?? id} — ${by}` };
        found = true;
      }
      return;
    }
    mark(node.elements);
    mark(node.columns);
    mark(node.actions);
  };
  mark(card?.body ?? card);
  if (!found) throw new Error("the log has no such button on this card");
  return card;
}

function cardText(c: any, people: (id: string) => string | undefined): string {
  const parts: string[] = [];
  const title = c?.header?.title?.content ?? c?.title;
  if (typeof title === "string" && title) parts.push(`**${title}**`);
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const item = node as Record<string, unknown>;
    if ((item.tag === "plain_text" || item.tag === "lark_md" || item.tag === "markdown" || item.tag === "text") && typeof item.content === "string") {
      const named = item.content.replace(/<at id=([^>\s]+)><\/at>/g, (_whole, id: string) => (id === "all" ? "@all" : people(id) ? `@${people(id)}` : id));
      parts.push(named.replace(/ {2}(?=\r?\n)/g, ""));
      return;
    }
    /*
     * A received card has text, a, button and at elements with their text: https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
     * A sent card's button has a plain_text: https://open.feishu.cn/document/feishu-cards/card-json-v2-components/interactive-components/button
     */
    const label = item.tag === "button" ? (typeof item.text === "string" ? item.text : (item.text as { content?: unknown } | undefined)?.content) : undefined;
    if (typeof label === "string") {
      parts.push(`[button: ${label}]`);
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

function files(m: Message): { files?: FileInfo[] } {
  let c: any;
  try {
    c = JSON.parse(m.content || "{}");
  } catch {
    return {};
  }
  const url = (key: string, type: "image" | "file") => `feishu-file:${m.id}/${key}?type=${type}`;
  // An image message's content holds only its image_key: https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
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

function emojiType(emoji: string): string {
  const given = emoji.trim().replace(/\uFE0F/g, "");
  const name = /^:?([\w+-]+):?$/.exec(given)?.[1] ?? given;
  return ALIASES[name] ?? ALIASES[name.toUpperCase()] ?? BY_UPPER.get(name.toUpperCase()) ?? name;
}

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
      docs: value.docs ?? {},
      people: value.people ?? {},
      dms: value.dms ?? {},
      messages: value.messages ?? {},
      reactions: value.reactions ?? {},
      typing: value.typing ?? {},
      typingQuotaUntil: value.typingQuotaUntil ?? 0,
    };
  } catch {
    return { chats: {}, docs: {}, people: {}, dms: {}, messages: {}, reactions: {}, typing: {}, typingQuotaUntil: 0 };
  }
}

