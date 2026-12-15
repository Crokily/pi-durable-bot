import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { pipeline, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import type { Address, ChannelAdapter, ChannelConfig, ChannelEnv, ChannelSink, FileInfo, Happening, PersonInfo, PlaceInfo, SentMessage, WorkingSign } from "../../core/channel.ts";
import { expandHome, writeState } from "../../core/env-file.ts";
import { VERSION } from "../../core/version.ts";

// Personal WeChat (微信), through Tencent's WeChat ClawBot (微信ClawBot) plugin: the iLink bot API at
// ilinkai.weixin.qq.com, the protocol of Tencent's MIT-licensed openclaw-weixin
// (https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md). A person binds their WeChat to the bot by
// scanning a QR code; the bot then talks with that person in one chat, "微信ClawBot", and nowhere else.
// Addresses (only this file parses them):
//   place    <id>:#<user ID>                  wechat:#o9cq80-7lmQHb4n6WdZ2fDjR_cR0@im.wechat  (the chat with that person)
//   message  <id>:#<user ID>/<message ID>     wechat:#o9cq80…@im.wechat/7532662779407740040
//   person   <id>:@<user ID>                  wechat:@o9cq80…@im.wechat; the bot itself: wechat:@6e6f4418983b@im.bot
// There are no threads. A message that quotes another answers it (replyTo).

/**
 * What the inbox stores for this channel. update: a message as getupdates gave it. sent: a message this bot sent, by
 * send (with its send ID) or by call, as it was sent, with the message ID WeChat gave it and the time.
 */
type Raw = { source: "update"; message: WxMessage } | { source: "sent"; sendId?: string; message: WxMessage } | { source: "metadata"; event: Happening };

/** A message as the iLink API gives it and takes it (WeixinMessage). Its uint64 IDs are kept as strings. */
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
  /** 1 a person, 2 a bot. */
  message_type?: number;
  /** 0 new, 1 generating, 2 finished. */
  message_state?: number;
  item_list?: WxItem[];
  context_token?: string;
  run_id?: string;
}

/** A CDN reference. aes_key: base64 of 16 bytes, or of 32 hex characters. */
interface WxMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

/** One part of a message: 1 text, 2 image, 3 voice, 4 file, 5 video (11 and 12 are a bot's tool progress). */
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

/** What the channel keeps in channels/<id>.json in the bot's folder. */
interface State {
  /** The bot these belong to; another bot (a new QR binding) starts afresh. */
  bot?: string;
  /** getupdates' cursor (get_updates_buf): where the next poll starts. Written only once the messages before it are stored. */
  cursor: string;
  /** The newest context_token of each person, by user ID, and when it came: WeChat needs it to take the bot's messages. */
  tokens: Record<string, { token: string; at: number }>;
}

const DEFAULT_CDN = "https://novac2c.cdn.weixin.qq.com/c2c";
/**
 * The openclaw-weixin version whose protocol this follows. Its protocol document asks a program with its own version to
 * send that version first and its own after it, as in 3.0.0/pots-0.8.18.
 */
const PROTOCOL_VERSION = [3, 0, 0] as const;
const CHANNEL_VERSION = `${PROTOCOL_VERSION.join(".")}/pots-${VERSION}`;
/** iLink-App-ClientVersion: the version as 0x00MMNNPP, in decimal. */
const CLIENT_VERSION = String((PROTOCOL_VERSION[0] << 16) | (PROTOCOL_VERSION[1] << 8) | PROTOCOL_VERSION[2]);
/** bot_agent: who the bot is, for Tencent's logs, as an HTTP User-Agent says it. */
const BOT_AGENT = `Pots/${VERSION.replace(/[^\w.+-]/g, "-").slice(0, 32)}`;
const POLL_MS = 35_000;
const API_MS = 15_000;
const LIGHT_MS = 10_000;
/** The answer to a poll or a request when the bot's login ended (session timeout). */
const LOGIN_ENDED = -14;
/** The answer when WeChat does not take a message from the bot now. */
const NOT_TAKEN = -2;
/** How long the channel waits after WeChat ended its login before it asks again, as Tencent's own client does. */
const LOGIN_PAUSE_MS = 60 * 60_000;
/** A typing ticket is asked for again after this long. */
const TICKET_MS = 10 * 60_000;
/**
 * The longest text one message takes, in bytes of UTF-8: WeChat refused 16,408 bytes and took 16,318 (2026-12-04),
 * with ret -2, as it refuses a message after the reply window.
 */
const MAX_BYTES = 16_000;
const ITEM = { text: 1, image: 2, voice: 3, file: 4, video: 5 } as const;
/** Where WeChat's media are: its CDN, and the hosts of pictures that Hermes' client allows too. */
const MEDIA_HOSTS = new Set(["novac2c.cdn.weixin.qq.com", "res.wx.qq.com", "mmbiz.qpic.cn", "mmbiz.qlogo.cn", "wx.qlogo.cn", "thirdwx.qlogo.cn"]);
/** getuploadurl's media_type of an item type. */
const UPLOAD_TYPE: Record<number, number> = { [ITEM.image]: 1, [ITEM.video]: 2, [ITEM.file]: 3 };
/** The file name of a voice message, by encode_type. */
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

/** waitScale: the poll's own waits (after a failure, between empty polls, for a new login) are this much of their length; less in tests. */
export function createChannel(config: ChannelConfig, env: ChannelEnv, cdn = DEFAULT_CDN, waitScale = 1): ChannelAdapter {
  return new WeChatChannel(config.id, secretsFile(config), cdn, env, waitScale);
}

/** An answer of the iLink API that is not a success: its ret or errcode, and errmsg. Never the token. */
class WeChatError extends Error {
  readonly code: number | undefined;

  constructor(what: string, code: number | undefined, errmsg: string | undefined, extra = "") {
    super(`WeChat ${what}: ${code !== undefined ? `ret ${code}` : "failed"}${errmsg ? ` (${errmsg})` : ""}${extra}`);
    this.code = code;
  }
}

class WeChatChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #cdn: string;
  readonly #waitScale: number;
  readonly #env: ChannelEnv;
  readonly #stateFile: string;
  #state: State;
  #token?: string;
  #base?: string;
  #botId?: string;
  /** When the env file with the login last changed, as read: a new login there is taken up while the channel runs. */
  #loginStamp = 0;
  /** A new login was read, and WeChat is yet to be told that the bot starts with it. */
  #announce = false;
  #sink?: ChannelSink;
  #stopping = new AbortController();
  #polling?: Promise<void>;
  /** Until when WeChat's end of the login holds the channel, in Unix ms. */
  #pausedUntil = 0;
  /** Typing tickets by user ID, from getconfig. */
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

  // ---- Connect ----

  /**
   * Read the login, tell WeChat the bot starts (notifystart, as Tencent's client does), and poll. A login WeChat ended
   * fails the start, with what to do; notifystart failing otherwise is only logged, as in Tencent's client. A stop
   * during the start leaves no poll behind.
   */
  async start(sink: ChannelSink): Promise<void> {
    const stopping = new AbortController();
    this.#stopping = stopping;
    this.#readLogin();
    this.#sink = sink;
    try {
      const started = (await this.#post("msg/notifystart", {}, { timeoutMs: LIGHT_MS, signal: stopping.signal })) as Answer;
      if (loginEnded(started)) throw new Error(loginEndedText(this.#secrets));
      const code = failure(started);
      if (code !== undefined) sink.log("WeChat did not take notifystart", { ret: code, errmsg: started.errmsg ?? "" });
    } catch (error) {
      if (stopping.signal.aborted || (error instanceof Error && error.message.startsWith("WeChat ended"))) throw error;
      sink.log("WeChat did not answer notifystart", { error: error instanceof Error ? error.message : String(error) });
    }
    if (stopping.signal.aborted) throw new Error(`channel ${this.id} stopped while it started`);
    this.#polling = this.#poll(sink, stopping.signal);
  }

  /**
   * Read the login from the env file, all of it from one read, and use it only when all of it is right. Another bot
   * (a new QR binding) starts with no cursor and no context tokens.
   */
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

  /** Take up a new login written to the env file meanwhile, such as after WeChat ended the last one. */
  #newLogin(sink: ChannelSink): boolean {
    if (modified(this.#secrets) === this.#loginStamp) return false;
    try {
      this.#readLogin();
    } catch (error) {
      // Half written, or wrong: the next look reads it again.
      sink.log("the WeChat login in the env file cannot be read", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
    this.#pausedUntil = 0;
    this.#announce = true;
    sink.log("a new WeChat login in the env file; using it", { bot: this.#botId });
    return true;
  }

  /** Stop polling, keep the cursor, and tell WeChat the bot stops (notifystop), waiting for that a few seconds at most. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    const polling = this.#polling;
    if (!polling) return;
    this.#polling = undefined;
    await polling;
    await this.#post("msg/notifystop", {}, { timeoutMs: 3_000 }).catch(() => {});
  }

  /**
   * Long polling with getupdates' cursor. The messages of a poll are stored before the cursor after them is written, so
   * messages that were not stored, because of a crash or a failed store, come again with the next poll from the old
   * cursor. A login WeChat ended holds the channel an hour, then it asks again.
   */
  async #poll(sink: ChannelSink, signal: AbortSignal): Promise<void> {
    let failures = 0;
    let timeout = POLL_MS;
    /** Wait, and end the wait early for a stop or a new login. */
    const pause = async (ms: number) => {
      for (const until = Date.now() + ms * this.#waitScale; Date.now() < until && !signal.aborted; ) {
        await sleep(Math.min(5_000 * this.#waitScale, until - Date.now()), undefined, { signal }).catch(() => {});
        if (this.#newLogin(sink)) return;
      }
    };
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
        sink.log("getting WeChat messages failed", { error: error instanceof Error ? error.message : String(error) });
        await pause(failures >= 3 ? 30_000 : 2_000);
        continue;
      }
      if (typeof answer.longpolling_timeout_ms === "number" && answer.longpolling_timeout_ms > 0) timeout = Math.min(answer.longpolling_timeout_ms, 120_000);
      if (loginEnded(answer)) {
        this.#pausedUntil = Date.now() + LOGIN_PAUSE_MS;
        sink.log(loginEndedText(this.#secrets), { retryInMinutes: LOGIN_PAUSE_MS / 60_000 });
        await pause(LOGIN_PAUSE_MS);
        continue;
      }
      const code = failure(answer);
      if (code !== undefined) {
        failures++;
        sink.log("WeChat did not give messages", { ret: code, errmsg: answer.errmsg ?? "" });
        await pause(failures >= 3 ? 30_000 : 2_000);
        continue;
      }
      this.#pausedUntil = 0;
      try {
        // The messages are stored first, then the cursor after them and the context tokens they carry are written, and
        // only then used: a write that fails leaves the next poll at the old cursor.
        const next: State = { ...this.#state, tokens: { ...this.#state.tokens } };
        for (const message of answer.msgs ?? []) {
          const { context_token: token, ...kept } = message;
          const other = this.#other(kept, Date.now());
          await sink.receive(eventId(message), other ? { source: "metadata", event: other } satisfies Raw : { source: "update", message: kept } satisfies Raw);
          const user = message.from_user_id;
          if (token && user && message.message_type !== 2) next.tokens[user] = { token, at: Date.now() };
        }
        if (answer.get_updates_buf) next.cursor = answer.get_updates_buf;
        const moved = JSON.stringify(next) !== JSON.stringify(this.#state);
        if (moved) writeState(this.#stateFile, next);
        this.#state = next;
        failures = 0;
        // A long poll that comes back at once with nothing new: a second before the next, so it cannot spin.
        if (!moved && Date.now() - asked < 1_000) await pause(1_000);
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        sink.log("WeChat message not stored; it comes again with the next poll", { error: String(error) });
        await pause(2_000);
      }
    }
  }

  /** getupdates gives what came while the bot was down, with the first polls, from where the cursor stopped. */
  async backfill(): Promise<void> {}

  // ---- Addresses ----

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

  // ---- Translate ----

  /** receivedAt: the time of a message that has none of its own, also when it is translated again after a restart. */
  /** Unknown iLink message types and messages without a peer still leave a metadata-only record. */
  #other(message: WxMessage, receivedAt: number): Happening | undefined {
    const fromMe = message.message_type === 2 || (this.#botId !== undefined && message.from_user_id === this.#botId);
    const peer = fromMe ? message.to_user_id : message.from_user_id;
    const known = message.message_type == null || message.message_type === 1 || message.message_type === 2;
    if (peer && known) return undefined;
    const time = message.create_time_ms;
    return {
      kind: "other",
      at: typeof time === "number" && Number.isFinite(time) && time >= 0 && time <= 8.64e15 ? time : receivedAt,
      platformEvent: !known && Number.isSafeInteger(message.message_type) ? `message_type_${message.message_type}` : "message",
      ...(peer ? { place: { address: this.place(peer), kind: "dm" } } : {}),
      ...(message.from_user_id ? { person: { address: this.person(message.from_user_id) } } : {}),
      fromMe,
    };
  }

  async translate(value: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    const raw = value as Raw;
    if (raw.source === "metadata") return [raw.event];
    const m = raw.message;
    const other = raw.source === "update" ? this.#other(m, receivedAt) : undefined;
    if (other) return [other];
    const fromMe = raw.source === "sent" || m.message_type === 2 || (this.#botId !== undefined && m.from_user_id === this.#botId);
    // The person of the chat: the sender of a person's message, the receiver of the bot's.
    const user = (fromMe ? m.to_user_id : m.from_user_id) ?? "";
    if (!user) return [];
    const place: PlaceInfo = { address: this.place(user), kind: "dm" };
    const at = m.create_time_ms ?? receivedAt;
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
    // A quote that names no message, only what it quotes, as older WeChat apps send it: what it quotes, before the text.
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

  /**
   * The file of an image, voice, file or video item. Its URL is the CDN's, with the AES-128-ECB key it is encrypted with
   * after "#key=" (hex); fetchFile downloads and decrypts it. An image without a key is not encrypted.
   */
  #file(item: WxItem): FileInfo[] {
    const of = (media: WxMedia | undefined, hexKey: string | undefined, name: string | undefined, type: string | undefined, size: number | undefined): FileInfo[] => {
      const url = media?.full_url || (media?.encrypt_query_param ? `${this.#cdn}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}` : undefined);
      if (!url) return [];
      const key = hexKey ?? keyOf(media?.aes_key);
      return [{ ...(name ? { name } : {}), ...(type ? { type } : {}), url: key ? `${url}#key=${key}` : url, ...(size !== undefined && Number.isFinite(size) ? { size } : {}) }];
    };
    if (item.type === ITEM.image && item.image_item) {
      const image = item.image_item;
      // WeChat keeps a picture's own format (PNG, JPEG…), and does not say which.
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

  // ---- Send ----

  checkText(_to: Address, text: string): string | undefined {
    const bytes = Buffer.byteLength(text, "utf8");
    return bytes > MAX_BYTES
      ? `WeChat takes about 16 KB of text in one message (${MAX_BYTES} bytes in UTF-8, about 5,300 Chinese characters); this one has ${bytes} bytes. Send it in parts.`
      : undefined;
  }

  /**
   * The text as one message in the chat with the person. A send to a message goes to its chat: the bot cannot quote. It
   * carries the person's newest context_token, which WeChat asks for. A client_id made from the send ID names it.
   */
  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const refused = this.checkText(to, text);
    if (refused) throw new Error(refused);
    const user = this.#userOf(to);
    const client = `pots-${createHash("sha256").update(sendId).digest("hex").slice(0, 32)}`;
    const message = await this.#sendMessage({ to_user_id: user, client_id: client, item_list: [{ type: ITEM.text, text_item: { text } }] });
    return { message: this.message(user, message.message_id!), place: this.place(user), raw: { source: "sent", sendId, message } satisfies Raw };
  }

  /** The user ID of the person of a place, message or person address. */
  #userOf(to: Address): string {
    const parsed = this.#parse(to);
    return "user" in parsed ? parsed.user : parsed.chat;
  }

  /**
   * Send one message with sendmessage: what WeChat asks of a bot's message, around what the caller gives, then the
   * message as sent, with WeChat's message ID and the time. When WeChat does not take it with the person's context_token
   * (ret -2, or -14 for a token it no longer takes), it goes once more without one, which WeChat sometimes takes, as
   * Tencent's client sends without one when it has none. A message WeChat answers without a message ID is not known to
   * have gone, and fails.
   */
  async #sendMessage(msg: WxMessage): Promise<WxMessage> {
    const user = msg.to_user_id;
    if (!user) throw new Error("a WeChat message needs to_user_id: the person's user ID");
    await this.#sink?.sending(this.place(user));
    // The person's newest context token, taken right before the post: one that came while the typing stopped counts.
    const given = msg.context_token;
    const full: WxMessage = { from_user_id: "", client_id: `pots-${randomBytes(16).toString("hex")}`, message_type: 2, message_state: 2, ...msg };
    const post = async (token: string | undefined) => {
      const { context_token: _none, ...rest } = full;
      return (await this.#post("sendmessage", { msg: token ? { ...rest, context_token: token } : rest })) as Answer & { message_id?: string };
    };
    let token: string | undefined = given ?? this.#state.tokens[user]?.token;
    let answer = await post(token);
    let code = failure(answer);
    let tokenless = false;
    if ((code === NOT_TAKEN || loginEnded(answer)) && token) {
      // A newer token came meanwhile: that one first. Else once without one, which WeChat sometimes takes, as Tencent's
      // client sends without one when it has none.
      const newer = given === undefined ? this.#state.tokens[user]?.token : undefined;
      token = newer && newer !== token ? newer : undefined;
      tokenless = token === undefined;
      answer = await post(token);
      code = failure(answer);
    }
    // -14 also without a context token: the bot's login ended, not the person's context.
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
    // Kept without the context token, which is WeChat's and stays in the channel's state.
    const { context_token: _kept, ...sent } = full;
    return { ...sent, message_id: String(answer.message_id), create_time_ms: Date.now() };
  }

  /**
   * No message can be looked up again: WeChat has no history. A message a crash cut off from its record goes again with
   * the same client_id, which WeChat for Windows showed once (2026-12-04).
   */
  async findSent(): Promise<SentMessage | undefined> {
    return undefined;
  }

  async react(): Promise<void> {
    throw new Error("WeChat's ClawBot chat has no reactions");
  }

  /**
   * WeChat's "typing…" in the chat with the person, with a typing ticket from getconfig, asked for again after 10
   * minutes. stop cancels it.
   */
  readonly working: WorkingSign = {
    every: 5_000,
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

  /**
   * Any iLink bot API method, by its path under /ilink/bot/ (sendmessage, getuploadurl, getconfig, sendtyping…), with
   * params as its JSON body; the login, base_info and the headers are added here, and the answer is WeChat's JSON.
   * sendmessage: { msg } as in the protocol, where what a bot's message must have is filled in, and the media of an
   * image, video or file item may be a local path instead of a CDN reference: the file is encrypted and uploaded to
   * WeChat's CDN first. A message sent this way is stored as the bot's own. getupdates is the channel's own.
   */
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
    await this.#sink?.receive(`message:${sent.message_id}`, { source: "sent", message: sent } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { error: String(error) }));
    return { ret: 0, message_id: sent.message_id, msg: sent };
  }

  /** An item whose media is a local path, with the file uploaded to the CDN and its reference in its place. */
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
      const response = await fetch(target, { method: "POST", headers: { "content-type": "application/octet-stream" }, body, signal: AbortSignal.timeout(120_000) });
      param = response.ok ? response.headers.get("x-encrypted-param") : null;
      if (param) break;
      const why = response.headers.get("x-error-message") ?? `HTTP ${response.status}`;
      // A refusal (4xx) does not change by trying again; another failure is tried 3 times, as Tencent's client does.
      if ((response.status >= 400 && response.status < 500) || attempt === 3) throw new Error(`WeChat's CDN did not take the file: ${why}`);
    }
    const media: WxMedia = { encrypt_query_param: param, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 };
    if (field === "image_item") return { ...item, image_item: { ...item.image_item, media, mid_size: size } };
    if (field === "video_item") return { ...item, video_item: { ...item.video_item, media, video_size: size } };
    return { ...item, file_item: { ...item.file_item, media, file_name: item.file_item?.file_name || basename(path), len: String(plain.length) } };
  }

  /**
   * The content of a file of a message: from WeChat's CDN, decrypted with the key after "#key=", as it comes. Only from
   * WeChat's own hosts, also after a redirect.
   */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const [first, fragment] = (file.url ?? "").split("#", 2);
    const key = /^key=([0-9a-f]{32})$/.exec(fragment ?? "")?.[1];
    let url = first ?? "";
    let response: Response;
    for (let hops = 0; ; hops++) {
      if (!this.#trusted(url)) throw new Error(`not a file on WeChat's CDN: ${url}`);
      response = await fetch(url, { signal, redirect: "manual" });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) break;
      if (hops === 3) throw new Error("WeChat's CDN redirected too often");
      url = new URL(location, url).href;
    }
    if (!response.ok || !response.body) throw new Error(`WeChat's CDN answered ${response.status} ${response.statusText}`);
    const body = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
    if (!key) return body;
    // pipeline passes an error of the download on to what the gateway reads, and a stop of that read back to it.
    return pipeline(body, createDecipheriv("aes-128-ecb", Buffer.from(key, "hex"), null), () => {});
  }

  /** WeChat's media hosts, or the CDN the channel was given. */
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

  // ---- HTTP ----

  /**
   * POST an iLink bot API method with the bot's login, as Tencent's client does: its headers and base_info. The answer
   * is JSON whose uint64 IDs (message_id, msg_id, svr_id) are read as strings, so no digit is lost. An HTTP error fails;
   * WeChat's own ret and errcode are the caller's to read.
   */
  async #post(path: string, body: Record<string, unknown>, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (!this.#token || !this.#base) throw new Error(`channel ${this.id} is not started`);
    // While WeChat holds the login ended, only the poll asks, now and then, as Tencent's client does.
    if (Date.now() < this.#pausedUntil && path !== "getupdates" && !path.startsWith("msg/")) throw new Error(loginEndedText(this.#secrets));
    const signals = [AbortSignal.timeout(options.timeoutMs ?? API_MS), ...(options.signal ? [options.signal] : [])];
    let response: Response;
    try {
      response = await fetch(`${this.#base}/ilink/bot/${path}`, {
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
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // fetch names the host in its cause, never the token.
      throw new Error(`WeChat ${path}: ${String((error as { cause?: unknown }).cause ?? error)}`);
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`WeChat ${path}: HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
    if (!text.trim()) throw new Error(`WeChat ${path}: an empty answer`);
    return JSON.parse(text.replace(/"(message_id|msg_id|svr_id)"(\s*:\s*)(-?\d+)/g, '"$1"$2"$3"'));
  }
}

/** An answer of the iLink API: ret and errcode are 0 or absent on success. */
type Answer = { ret?: number; errcode?: number; errmsg?: string };

/** WeChat's ret or errcode when it is not 0, else undefined. */
function failure(answer: Answer | undefined): number | undefined {
  if (answer?.ret !== undefined && answer.ret !== 0) return answer.ret;
  if (answer?.errcode !== undefined && answer.errcode !== 0) return answer.errcode;
  return undefined;
}

/** WeChat says the login ended (-14), in ret or in errcode. */
function loginEnded(answer: Answer | undefined): boolean {
  return answer?.ret === LOGIN_ENDED || answer?.errcode === LOGIN_ENDED;
}

function loginEndedText(secrets: string): string {
  return `WeChat ended this bot's login (ret -14, session timeout): the person's WeChat was bound again, to this bot or another one, or the login expired. They bind it again by scanning a new QR code from the wechat-channel skill's login.mjs, which writes a new login to ${secrets}.`;
}

/** The API's base: the env file's WECHAT_BASE_URL (the host the QR login named), else ilinkai.weixin.qq.com. */
function baseUrl(value: string | undefined, secrets: string): string {
  if (!value) return "https://ilinkai.weixin.qq.com";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`WECHAT_BASE_URL in ${secrets} is not a URL`);
  }
  // http only on this computer, for tests.
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Error(`WECHAT_BASE_URL in ${secrets} must be an https URL`);
  return url.origin;
}

/** When a file last changed, in ms; 0 when it is not there. */
function modified(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The login in the env file: all of it, or an error that names what is missing. */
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

/** The KEY=value lines of an env file, read once. */
function readEnv(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

/**
 * A message's ID, for its address and its inbox event alike: its message_id, else the msg_id of an item, as in
 * Tencent's client, else its client_id or seq, else one made from what it holds.
 */
function messageId(m: WxMessage): string {
  const given = [m.message_id, ...(m.item_list ?? []).map((item) => item.msg_id), m.client_id, m.seq === undefined || m.seq === null ? undefined : `seq-${m.seq}`]
    .map((id) => (id === undefined || id === null ? "" : String(id).trim()))
    .find(Boolean);
  if (given) return given;
  const { context_token: _token, ...rest } = m;
  return `h-${createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 24)}`;
}

/** The inbox's ID of a message from getupdates: by its ID; a deleted one has an ID of its own. */
function eventId(m: WxMessage): string {
  return `${m.delete_time_ms ? "deleted" : "message"}:${messageId(m)}`;
}

/** A CDN reference's aes_key as hex: base64 of 16 bytes, or of 32 hex characters. */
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

