import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { pipeline, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { type Address, type ChannelAdapter, type ChannelConfig, type ChannelEnv, type ChannelSink, type FileInfo, type Happening, NotSent, type PersonInfo, type PlaceInfo, type SentMessage, type WorkingSign } from "../../core/channel.ts";
import { expandHome, writeState } from "../../core/env-file.ts";
import { download, either, request, within } from "../../core/request.ts";
import { VERSION } from "../../core/version.ts";

/*
 * Personal WeChat (微信), through Tencent's WeChat ClawBot (微信ClawBot) plugin: the iLink bot API at
 * ilinkai.weixin.qq.com, the protocol of Tencent's MIT-licensed openclaw-weixin
 * (https://github.com/Tencent/openclaw-weixin/blob/v3.0.0-beta-1/docs/protocol.md). A person binds their WeChat to the bot by
 * scanning a QR code; the bot then talks with that person in one chat, "微信ClawBot", and nowhere else.
 */

type Raw = { source: "update"; message: WxMessage } | { source: "sent"; sendId?: string; message: WxMessage };

interface WxMessage {
  seq?: number;
  message_id?: string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  delete_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: WxItem[];
  context_token?: string;
  run_id?: string;
}

/** A CDN media reference. aes_key: base64 of 16 bytes, or of 32 hex characters: https://github.com/Tencent/openclaw-weixin/blob/v3.0.0-beta-1/docs/protocol.md?plain=1#L651 */
interface WxMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

interface WxItem {
  type?: number;
  msg_id?: string;
  ref_msg?: { message_item?: WxItem; title?: string; svr_id?: string };
  text_item?: { text?: string };
  image_item?: { media?: WxMedia; aeskey?: string; mid_size?: number; hd_size?: number };
  voice_item?: { media?: WxMedia; encode_type?: number; playtime?: number; text?: string };
  file_item?: { media?: WxMedia; file_name?: string; len?: string; md5?: string };
  video_item?: { media?: WxMedia; video_size?: number; play_length?: number };
}

interface State {
  bot?: string;
  cursor: string;
  /** A reply passes back the inbound context_token of that conversation: https://github.com/Tencent/openclaw-weixin/blob/v3.0.0-beta-1/docs/protocol.md?plain=1#L447 */
  tokens: Record<string, { token: string; at: number }>;
}

const DEFAULT_CDN = "https://novac2c.cdn.weixin.qq.com/c2c";
/**
 * A host with its own version sends the openclaw-weixin version first and its own after it, as in 3.0.0/pots-0.8.18:
 * https://github.com/Tencent/openclaw-weixin/blob/v3.0.0-beta-1/docs/protocol.md?plain=1#L83
 */
const PROTOCOL_VERSION = [3, 0, 0] as const;
const CHANNEL_VERSION = `${PROTOCOL_VERSION.join(".")}/pots-${VERSION}`;
const CLIENT_VERSION = String((PROTOCOL_VERSION[0] << 16) | (PROTOCOL_VERSION[1] << 8) | PROTOCOL_VERSION[2]);
const BOT_AGENT = `Pots/${VERSION.replace(/[^\w.+-]/g, "-").slice(0, 32)}`;
const POLL_MS = 35_000;
const API_MS = 15_000;
const LIGHT_MS = 10_000;
const LOGIN_ENDED = -14;
const NOT_TAKEN = -2;
const LOGIN_PAUSE_MS = 60 * 60_000;
const TICKET_MS = 10 * 60_000;
const MAX_BYTES = 16_000;
const ITEM = { text: 1, image: 2, voice: 3, file: 4, video: 5 } as const;
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;
const MEDIA_HOSTS = new Set(["novac2c.cdn.weixin.qq.com", "res.wx.qq.com", "mmbiz.qpic.cn", "mmbiz.qlogo.cn", "wx.qlogo.cn", "thirdwx.qlogo.cn"]);
const UPLOAD_TYPE: Record<number, number> = { [ITEM.image]: 1, [ITEM.video]: 2, [ITEM.file]: 3 };
const VOICE_FILE: Record<number, [string, string]> = {
  1: ["voice.pcm", "audio/pcm"],
  5: ["voice.amr", "audio/amr"],
  6: ["voice.silk", "audio/silk"],
  7: ["voice.mp3", "audio/mpeg"],
  8: ["voice.ogg", "audio/ogg"],
};

function secretsFile(config: ChannelConfig): string {
  if (typeof config.secrets !== "string") throw new Error(`channel ${config.id}: "secrets" must name the env file that the wechat-channel skill's login.mjs wrote`);
  return expandHome(config.secrets);
}

export function validateChannel(config: ChannelConfig): void {
  readLogin(secretsFile(config));
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, cdn = DEFAULT_CDN, waitScale = 1): ChannelAdapter {
  return new WeChatChannel(config.id, secretsFile(config), cdn, env, waitScale);
}

class WeChatError extends NotSent {
  readonly code: number | undefined;

  constructor(what: string, code: number | undefined, errmsg: string | undefined, extra = "") {
    super(`WeChat ${what}: ${code !== undefined ? `ret ${code}` : "failed"}${errmsg ? ` (${errmsg})` : ""}${extra}`);
    this.code = code;
  }
}

class WeChatChannel implements ChannelAdapter {
  readonly id: string;
  readonly retriesItself = true;
  readonly #secrets: string;
  readonly #cdn: string;
  readonly #waitScale: number;
  readonly #env: ChannelEnv;
  readonly #stateFile: string;
  #state: State;
  #token?: string;
  #base?: string;
  #botId?: string;
  #loginStamp = 0;
  #announce = false;
  #sink?: ChannelSink;
  #stopping = new AbortController();
  #polling?: Promise<void>;
  #pausedUntil = 0;
  readonly #tickets = new Map<string, { ticket: string; at: number }>();

  constructor(id: string, secrets: string, cdn: string, env: ChannelEnv, waitScale = 1) {
    this.id = id;
    this.#secrets = secrets;
    this.#cdn = cdn.replace(/\/+$/, "");
    this.#waitScale = waitScale;
    this.#env = env;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
    this.#state = readState(this.#stateFile);
  }

  get me(): PersonInfo | undefined {
    return this.#botId ? { address: this.person(this.#botId), name: this.#env.botName, bot: true } : undefined;
  }

  async start(sink: ChannelSink): Promise<void> {
    const stopping = new AbortController();
    this.#stopping = stopping;
    this.#readLogin();
    this.#sink = sink;
    let lost: string | undefined;
    try {
      const started = (await this.#post("msg/notifystart", {}, { timeoutMs: LIGHT_MS, signal: stopping.signal })) as Answer;
      const code = failure(started);
      if (loginEnded(started)) {
        lost = loginEndedText(this.#secrets);
        this.#pausedUntil = Date.now() + LOGIN_PAUSE_MS;
      } else if (code !== undefined) sink.log("WeChat did not take notifystart", { ret: code, errmsg: started.errmsg ?? "" });
    } catch (error) {
      if (stopping.signal.aborted) throw error;
      sink.log("WeChat did not answer notifystart", { error: error instanceof Error ? error.message : String(error) });
    }
    if (stopping.signal.aborted) throw new Error(`channel ${this.id} stopped while it started`);
    if (lost !== undefined) sink.connection({ state: "dropped", reason: lost });
    this.#polling = this.#poll(sink, stopping.signal, lost);
  }

  #readLogin(): void {
    const stamp = modified(this.#secrets);
    const { token, bot, base } = readLogin(this.#secrets);
    this.#token = token;
    this.#botId = bot;
    this.#base = base;
    this.#loginStamp = stamp;
    this.#tickets.clear();
    if (this.#state.bot !== bot) this.#state = { bot, cursor: "", tokens: {} };
  }

  #newLogin(sink: ChannelSink): boolean {
    if (modified(this.#secrets) === this.#loginStamp) return false;
    try {
      this.#readLogin();
    } catch (error) {
      sink.log("the WeChat login in the env file cannot be read", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
    this.#pausedUntil = 0;
    this.#announce = true;
    sink.log("a new WeChat login in the env file; using it", { bot: this.#botId });
    return true;
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    const polling = this.#polling;
    if (!polling) return;
    this.#polling = undefined;
    await polling;
    await this.#post("msg/notifystop", {}, { timeoutMs: 3_000 }).catch(() => {});
  }

  async #poll(sink: ChannelSink, signal: AbortSignal, lost: string | undefined): Promise<void> {
    let failures = 0;
    const dropped = (reason: string) => {
      if (reason !== lost) sink.connection({ state: "dropped", reason });
      lost = reason;
    };
    let timeout = POLL_MS;
    const pause = async (ms: number) => {
      for (const until = Date.now() + ms * this.#waitScale; Date.now() < until && !signal.aborted; ) {
        await sleep(Math.min(5_000 * this.#waitScale, until - Date.now()), undefined, { signal }).catch(() => {});
        if (this.#newLogin(sink)) return;
      }
    };
    await pause(this.#pausedUntil - Date.now());
    while (!signal.aborted) {
      this.#newLogin(sink);
      if (this.#announce) {
        this.#announce = false;
        await this.#post("msg/notifystart", {}, { timeoutMs: LIGHT_MS, signal }).catch(() => {});
      }
      let answer: Answer & { msgs?: WxMessage[]; get_updates_buf?: string; longpolling_timeout_ms?: number };
      const asked = Date.now();
      try {
        answer = (await this.#post("getupdates", { get_updates_buf: this.#state.cursor }, { timeoutMs: timeout + 10_000, signal })) as typeof answer;
        if (!answer || typeof answer !== "object" || Array.isArray(answer) || (answer.msgs !== undefined && !Array.isArray(answer.msgs))) {
          throw new Error(`WeChat getupdates: an answer that is not one (${JSON.stringify(answer).slice(0, 100)})`);
        }
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        dropped(error instanceof Error ? error.message : String(error));
        sink.log("getting WeChat messages failed", { error: lost });
        await pause(failures >= 3 ? 30_000 : 2_000);
        continue;
      }
      if (typeof answer.longpolling_timeout_ms === "number" && answer.longpolling_timeout_ms > 0) timeout = Math.min(answer.longpolling_timeout_ms, 120_000);
      if (loginEnded(answer)) {
        this.#pausedUntil = Date.now() + LOGIN_PAUSE_MS;
        dropped(loginEndedText(this.#secrets));
        sink.log(loginEndedText(this.#secrets), { retryInMinutes: LOGIN_PAUSE_MS / 60_000 });
        await pause(LOGIN_PAUSE_MS);
        continue;
      }
      const code = failure(answer);
      if (code !== undefined) {
        failures++;
        dropped(new WeChatError("getupdates", code, answer.errmsg).message);
        sink.log("WeChat did not give messages", { ret: code, errmsg: answer.errmsg ?? "" });
        await pause(failures >= 3 ? 30_000 : 2_000);
        continue;
      }
      this.#pausedUntil = 0;
      try {
        const next: State = { ...this.#state, tokens: { ...this.#state.tokens } };
        for (const message of answer.msgs ?? []) {
          const { context_token: token, ...kept } = message;
          await sink.receive(eventId(message), { source: "update", message: kept } satisfies Raw);
          const user = message.from_user_id;
          if (token && user && message.message_type !== MESSAGE_TYPE_BOT) next.tokens[user] = { token, at: Date.now() };
        }
        if (answer.get_updates_buf) next.cursor = answer.get_updates_buf;
        const moved = JSON.stringify(next) !== JSON.stringify(this.#state);
        if (moved) writeState(this.#stateFile, next);
        this.#state = next;
        failures = 0;
        if (lost !== undefined) sink.connection({ state: "back", replayed: true });
        lost = undefined;
        if (!moved && Date.now() - asked < 1_000) await pause(1_000);
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        sink.log("WeChat message not stored; it comes again with the next poll", { error: String(error) });
        await pause(2_000);
      }
    }
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "chat" in parsed ? this.place(parsed.chat) : undefined;
  }

  place(user: string): Address {
    return `${this.id}:#${user}`;
  }

  message(user: string, message: string): Address {
    return `${this.id}:#${user}/${message}`;
  }

  person(user: string): Address {
    return `${this.id}:@${user}`;
  }

  #parse(address: Address): { chat: string; message?: string } | { user: string } {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#([^/\s]+)(?:\/([^/\s]+))?$/.exec(rest);
    if (place) return { chat: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    const person = /^@([^/\s]+)$/.exec(rest);
    if (person) return { user: person[1]! };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  async translate(value: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    const raw = value as Raw;
    const m = raw.message;
    const fromMe = raw.source === "sent" || m.message_type === MESSAGE_TYPE_BOT || (this.#botId !== undefined && m.from_user_id === this.#botId);
    const user = (fromMe ? m.to_user_id : m.from_user_id) ?? "";
    const at = m.create_time_ms ?? receivedAt;
    if (!user) return [{ kind: "other", at, fromMe, text: "message", raw: m }];
    const place: PlaceInfo = { address: this.place(user), kind: "dm" };
    const id = messageId(m);
    const author = fromMe ? (this.me ?? { address: this.person(m.from_user_id || "bot"), bot: true }) : { address: this.person(user), bot: false };
    if (m.delete_time_ms) {
      return [{ kind: "delete", at: m.delete_time_ms, place, message: this.message(user, id), person: author, fromMe, raw: m }];
    }
    const items = m.item_list ?? [];
    const text = items
      .map((item) => (item.type === ITEM.text ? (item.text_item?.text ?? "") : item.type === ITEM.voice ? (item.voice_item?.text ?? "") : ""))
      .filter(Boolean)
      .join("\n");
    const quoted = items.find((item) => item.ref_msg)?.ref_msg;
    const answered = quoted?.svr_id || quoted?.message_item?.msg_id;
    const inline = answered ? "" : [quoted?.title, quoted?.message_item?.text_item?.text].filter(Boolean).join(" | ");
    const list = items.flatMap((item) => this.#file(item));
    return [
      {
        kind: "message",
        at,
        place,
        message: this.message(user, id),
        ...(answered ? { replyTo: this.message(user, answered) } : {}),
        person: author,
        fromMe,
        text: inline ? `> ${inline.replace(/\n/g, "\n> ")}\n\n${text}` : text,
        ...(list.length ? { files: list } : {}),
        ...(raw.source === "sent" && raw.sendId ? { sendId: raw.sendId } : {}),
        raw: m,
      },
    ];
  }

  #file(item: WxItem): FileInfo[] {
    const of = (media: WxMedia | undefined, hexKey: string | undefined, name: string | undefined, type: string | undefined, size: number | undefined): FileInfo[] => {
      const url = media?.full_url || (media?.encrypt_query_param ? `${this.#cdn}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}` : undefined);
      if (!url) return [];
      const key = hexKey ?? keyOf(media?.aes_key);
      return [{ ...(name ? { name } : {}), ...(type ? { type } : {}), url: key ? `${url}#key=${key}` : url, ...(size !== undefined && Number.isFinite(size) ? { size } : {}) }];
    };
    if (item.type === ITEM.image && item.image_item) {
      const image = item.image_item;
      return of(image.media, /^[0-9a-f]{32}$/i.test(image.aeskey ?? "") ? image.aeskey!.toLowerCase() : undefined, "image", undefined, image.mid_size);
    }
    if (item.type === ITEM.file && item.file_item) {
      const file = item.file_item;
      return of(file.media, undefined, file.file_name || "file", undefined, file.len !== undefined ? Number(file.len) : undefined);
    }
    if (item.type === ITEM.video && item.video_item) return of(item.video_item.media, undefined, "video.mp4", "video/mp4", item.video_item.video_size);
    if (item.type === ITEM.voice && item.voice_item) {
      const [name, type] = VOICE_FILE[item.voice_item.encode_type ?? 0] ?? ["voice", "audio/*"];
      return of(item.voice_item.media, undefined, name, type, undefined);
    }
    return [];
  }

  checkText(_to: Address, text: string): string | undefined {
    const bytes = Buffer.byteLength(text, "utf8");
    return bytes > MAX_BYTES
      ? `WeChat takes about 16 KB of text in one message (${MAX_BYTES} bytes in UTF-8, about 5,300 Chinese characters); this one has ${bytes} bytes. Send it in parts.`
      : undefined;
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const refused = this.checkText(to, text);
    if (refused) throw new NotSent(refused);
    const user = this.#userOf(to);
    const client = `pots-${createHash("sha256").update(sendId).digest("hex").slice(0, 32)}`;
    const message = await this.#sendMessage({ to_user_id: user, client_id: client, item_list: [{ type: ITEM.text, text_item: { text } }] });
    return { message: this.message(user, message.message_id!), place: this.place(user), raw: { source: "sent", sendId, message } satisfies Raw };
  }

  #userOf(to: Address): string {
    const parsed = this.#parse(to);
    return "user" in parsed ? parsed.user : parsed.chat;
  }

  async #sendMessage(msg: WxMessage): Promise<WxMessage> {
    const user = msg.to_user_id;
    if (!user) throw new Error("a WeChat message needs to_user_id: the person's user ID");
    await this.#sink?.sending(this.place(user));
    const given = msg.context_token;
    const full: WxMessage = { from_user_id: "", client_id: `pots-${randomBytes(16).toString("hex")}`, message_type: MESSAGE_TYPE_BOT, message_state: MESSAGE_STATE_FINISH, ...msg };
    const post = async (token: string | undefined) => {
      const { context_token: _none, ...rest } = full;
      return (await this.#post("sendmessage", { msg: token ? { ...rest, context_token: token } : rest })) as Answer & { message_id?: string };
    };
    let token: string | undefined = given ?? this.#state.tokens[user]?.token;
    let answer = await post(token);
    let code = failure(answer);
    let tokenless = false;
    if ((code === NOT_TAKEN || loginEnded(answer)) && token) {
      // Tencent's client still sends when it has no context token: https://github.com/Tencent/openclaw-weixin/blob/v3.0.0-beta-1/docs/protocol.md?plain=1#L447
      const newer = given === undefined ? this.#state.tokens[user]?.token : undefined;
      token = newer && newer !== token ? newer : undefined;
      tokenless = token === undefined;
      answer = await post(token);
      code = failure(answer);
    }
    // -14: the bot's token is stale or expired: https://github.com/Tencent/openclaw-weixin/blob/v3.0.0-beta-1/src/api/session-guard.ts#L5-L6
    if (loginEnded(answer) && !token) this.#pausedUntil = Date.now() + LOGIN_PAUSE_MS;
    if (code !== undefined) {
      const since = this.#state.tokens[user]?.at;
      const last = since ? ` The person's last message came ${ago(since)} ago.` : " No message from this person has come since the channel began.";
      const why =
        code === NOT_TAKEN
          ? `. WeChat takes the bot's messages to a person only for a while after their last message (reports say from minutes to 24 hours), and only a few after each (8 in a test); a message from them opens it again.${last}`
          : loginEnded(answer)
            ? `. ${loginEndedText(this.#secrets)}`
            : "";
      throw new WeChatError(`sendmessage${tokenless ? " (also without the context token)" : ""}`, code, answer.errmsg, why);
    }
    if (!answer.message_id) {
      throw new Error(
        "WeChat answered the send with no message ID (only ret 0). People report that such messages do not reach the person: WeChat holds this person's or this bot's messages for now, sometimes for hours.",
      );
    }
    const { context_token: _kept, ...sent } = full;
    return { ...sent, message_id: String(answer.message_id), create_time_ms: Date.now() };
  }

  async react(): Promise<void> {
    throw new Error("WeChat's ClawBot chat has no reactions");
  }

  readonly working: WorkingSign = {
    every: 5_000,
    where: (at) => this.place(this.#userOf(at)),
    show: async (at, signal) => {
      const user = this.#userOf(at);
      const ticket = await this.#ticket(user, signal);
      if (!ticket || signal?.aborted) return;
      const answer = (await this.#post("sendtyping", { ilink_user_id: user, typing_ticket: ticket, status: 1 }, { timeoutMs: LIGHT_MS, ...(signal ? { signal } : {}) })) as Answer;
      const code = failure(answer);
      if (code !== undefined) throw new WeChatError("sendtyping", code, answer.errmsg);
    },
    stop: async (at) => {
      const user = this.#userOf(at);
      const ticket = this.#tickets.get(user)?.ticket;
      if (ticket) await this.#post("sendtyping", { ilink_user_id: user, typing_ticket: ticket, status: 2 }, { timeoutMs: LIGHT_MS });
    },
  };

  async #ticket(user: string, signal?: AbortSignal): Promise<string | undefined> {
    const known = this.#tickets.get(user);
    if (known && Date.now() - known.at < TICKET_MS) return known.ticket;
    const token = this.#state.tokens[user]?.token;
    const answer = (await this.#post("getconfig", { ilink_user_id: user, ...(token ? { context_token: token } : {}) }, { timeoutMs: LIGHT_MS, ...(signal ? { signal } : {}) })) as Answer & {
      typing_ticket?: string;
    };
    const code = failure(answer);
    if (code !== undefined) throw new WeChatError("getconfig", code, answer.errmsg);
    if (!answer.typing_ticket) return undefined;
    this.#tickets.set(user, { ticket: answer.typing_ticket, at: Date.now() });
    return answer.typing_ticket;
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const path = method.trim().replace(/^\/?(?:ilink\/bot\/)?/, "");
    if (!/^[a-z_/]+$/.test(path)) throw new Error(`call takes an iLink bot API method, such as sendmessage or getuploadurl; not ${JSON.stringify(method)}`);
    if (path === "getupdates") throw new Error("getupdates is the channel's own: messages it gave a call would not reach the bot");
    if (path !== "sendmessage") return this.#post(path, params);
    const msg = (params.msg ?? params) as WxMessage;
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.item_list)) throw new Error('sendmessage takes { "msg": { "to_user_id": "…", "item_list": [ … ] } }');
    const user = msg.to_user_id;
    if (!user) throw new Error("a WeChat message needs to_user_id: the person's user ID");
    const items: WxItem[] = [];
    for (const item of msg.item_list) items.push(await this.#withUpload(item, user));
    const sent = await this.#sendMessage({ ...msg, item_list: items });
    await this.#sink?.store(`message:${sent.message_id}`, { source: "sent", message: sent } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { error: String(error) }));
    return { ret: 0, message_id: sent.message_id, msg: sent };
  }

  async #withUpload(item: WxItem, user: string): Promise<WxItem> {
    const field = item.type === ITEM.image ? "image_item" : item.type === ITEM.video ? "video_item" : item.type === ITEM.file ? "file_item" : undefined;
    const part = field ? (item[field] as { media?: unknown } | undefined) : undefined;
    if (!field || typeof part?.media !== "string") return item;
    const path = expandHome(part.media);
    if (!isAbsolute(path)) throw new Error(`the media of a ${field} must be a CDN reference or a full local path, not ${JSON.stringify(part.media)}`);
    const plain = await readFile(path);
    const key = randomBytes(16);
    const fileKey = randomBytes(16).toString("hex");
    const size = (Math.floor(plain.length / 16) + 1) * 16;
    const upload = (await this.#post("getuploadurl", {
      filekey: fileKey,
      media_type: UPLOAD_TYPE[item.type!],
      to_user_id: user,
      rawsize: plain.length,
      rawfilemd5: createHash("md5").update(plain).digest("hex"),
      filesize: size,
      no_need_thumb: true,
      aeskey: key.toString("hex"),
    })) as Answer & { upload_param?: string; upload_full_url?: string };
    const code = failure(upload);
    if (code !== undefined) throw new WeChatError("getuploadurl", code, upload.errmsg);
    const target = upload.upload_full_url?.trim() || (upload.upload_param ? `${this.#cdn}/upload?encrypted_query_param=${encodeURIComponent(upload.upload_param)}&filekey=${fileKey}` : undefined);
    if (!target) throw new Error("WeChat gave no address to upload the file to");
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    let param: string | null = null;
    for (let attempt = 1; !param; attempt++) {
      const response = await request(target, { method: "POST", headers: { "content-type": "application/octet-stream" }, body, signal: within(120_000) });
      param = response.ok ? response.headers.get("x-encrypted-param") : null;
      if (param) break;
      const why = response.headers.get("x-error-message") ?? `HTTP ${response.status}`;
      if ((response.status >= 400 && response.status < 500) || attempt === 3) throw new Error(`WeChat's CDN did not take the file: ${why}`);
    }
    const media: WxMedia = { encrypt_query_param: param, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 };
    if (field === "image_item") return { ...item, image_item: { ...item.image_item, media, mid_size: size } };
    if (field === "video_item") return { ...item, video_item: { ...item.video_item, media, video_size: size } };
    return { ...item, file_item: { ...item.file_item, media, file_name: item.file_item?.file_name || basename(path), len: String(plain.length) } };
  }

  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const [first, fragment] = (file.url ?? "").split("#", 2);
    const key = /^key=([0-9a-f]{32})$/.exec(fragment ?? "")?.[1];
    let url = first ?? "";
    let response: Response;
    for (let hops = 0; ; hops++) {
      if (!this.#trusted(url)) throw new Error(`not a file on WeChat's CDN: ${url}`);
      response = await download("WeChat's CDN", url, API_MS, { signal, redirect: "manual" });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) break;
      if (hops === 3) throw new Error("WeChat's CDN redirected too often");
      url = new URL(location, url).href;
    }
    if (!response.ok || !response.body) throw new Error(`WeChat's CDN answered ${response.status} ${response.statusText}`);
    const body = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
    if (!key) return body;
    return pipeline(body, createDecipheriv("aes-128-ecb", Buffer.from(key, "hex"), null), () => {});
  }

  #trusted(url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.origin === new URL(this.#cdn).origin) return true;
    return parsed.protocol === "https:" && parsed.port === "" && MEDIA_HOSTS.has(parsed.hostname);
  }

  async #post(path: string, body: Record<string, unknown>, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (!this.#token || !this.#base) throw new NotSent(`channel ${this.id} is not started`);
    if (Date.now() < this.#pausedUntil && path !== "getupdates" && !path.startsWith("msg/")) throw new NotSent(loginEndedText(this.#secrets));
    let response: Response;
    try {
      response = await request(`${this.#base}/ilink/bot/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          AuthorizationType: "ilink_bot_token",
          Authorization: `Bearer ${this.#token}`,
          "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64"),
          "iLink-App-Id": "bot",
          "iLink-App-ClientVersion": CLIENT_VERSION,
        },
        body: JSON.stringify({ ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT } }),
        signal: either(within(options.timeoutMs ?? API_MS), options.signal),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Error(`WeChat ${path}: ${String((error as { cause?: unknown }).cause ?? error)}`, { cause: error });
    }
    const text = await response.text();
    if (!response.ok) throw new (response.status >= 400 && response.status < 500 ? NotSent : Error)(`WeChat ${path}: HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
    if (!text.trim()) throw new Error(`WeChat ${path}: an empty answer`);
    return JSON.parse(text.replace(/"(message_id|msg_id|svr_id)"(\s*:\s*)(-?\d+)/g, '"$1"$2"$3"'));
  }
}

type Answer = { ret?: number; errcode?: number; errmsg?: string };

function failure(answer: Answer | undefined): number | undefined {
  if (answer?.ret !== undefined && answer.ret !== 0) return answer.ret;
  if (answer?.errcode !== undefined && answer.errcode !== 0) return answer.errcode;
  return undefined;
}

function loginEnded(answer: Answer | undefined): boolean {
  return answer?.ret === LOGIN_ENDED || answer?.errcode === LOGIN_ENDED;
}

function loginEndedText(secrets: string): string {
  return `WeChat ended this bot's login (ret -14, session timeout): the person's WeChat was bound again, to this bot or another one, or the login expired. They bind it again by scanning a new QR code from the wechat-channel skill's login.mjs, which writes a new login to ${secrets}.`;
}

function baseUrl(value: string | undefined, secrets: string): string {
  if (!value) return "https://ilinkai.weixin.qq.com";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`WECHAT_BASE_URL in ${secrets} is not a URL`);
  }
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Error(`WECHAT_BASE_URL in ${secrets} must be an https URL`);
  return url.origin;
}

function modified(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function readLogin(file: string): { token: string; bot: string; base: string } {
  const values = readEnv(file);
  const token = values.WECHAT_TOKEN?.trim();
  const bot = values.WECHAT_BOT_ID?.trim();
  if (!token || !bot) {
    const missing = [...(token ? [] : ["WECHAT_TOKEN"]), ...(bot ? [] : ["WECHAT_BOT_ID"])];
    throw new Error(`${file}: missing ${missing.join(", ")}`);
  }
  return { token, bot, base: baseUrl(values.WECHAT_BASE_URL?.trim(), file) };
}

function readEnv(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

function messageId(m: WxMessage): string {
  const given = [m.message_id, ...(m.item_list ?? []).map((item) => item.msg_id), m.client_id, m.seq === undefined || m.seq === null ? undefined : `seq-${m.seq}`]
    .map((id) => (id === undefined || id === null ? "" : String(id).trim()))
    .find(Boolean);
  if (given) return given;
  const { context_token: _token, ...rest } = m;
  return `h-${createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 24)}`;
}

function eventId(m: WxMessage): string {
  return `${m.delete_time_ms ? "deleted" : "message"}:${messageId(m)}`;
}

function keyOf(aesKey: string | undefined): string | undefined {
  if (!aesKey) return undefined;
  const bytes = Buffer.from(aesKey, "base64");
  if (bytes.length === 16) return bytes.toString("hex");
  const text = bytes.toString("ascii");
  return bytes.length === 32 && /^[0-9a-f]{32}$/i.test(text) ? text.toLowerCase() : undefined;
}

function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 120) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hours` : `${Math.round(hours / 24)} days`;
}

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    return { ...(typeof value.bot === "string" ? { bot: value.bot } : {}), cursor: typeof value.cursor === "string" ? value.cursor : "", tokens: value.tokens ?? {} };
  } catch {
    return { cursor: "", tokens: {} };
  }
}

