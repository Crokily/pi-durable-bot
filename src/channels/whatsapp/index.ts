import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type {
  Address,
  ChannelAdapter,
  ChannelConfig,
  ChannelEnv,
  ChannelRequest,
  ChannelResponse,
  ChannelSink,
  FileInfo,
  Happening,
  PersonInfo,
  PlaceInfo,
  SentMessage,
} from "../../core/channel.ts";
import { expandHome, readSecrets } from "../../core/env-file.ts";

// The WhatsApp channel, through Meta's WhatsApp Business Cloud API.
//
// Addresses (only this file parses them):
//   place    <id>:#<phone number ID>/<wa_id>              whatsapp:#1234567890/5511999999999
//   message  <id>:#<phone number ID>/<wa_id>/<wamid>      whatsapp:#1234567890/5511999999999/wamid.HBgM…
//   person   <id>:@<wa_id>                                whatsapp:@5511999999999
//
// WhatsApp has no channels or groups here: every conversation is one person's DM with the business number, so a place
// is the DM of one person and a "thread" does not exist. A reply quotes a message (replyTo), and the bot's answers go to
// the same place.
//
// The platform pushes events to a webhook on the page server, so the computer needs a public address (settings.json's
// publicUrl). Each event is stored before it is acknowledged; Meta sends an event again when the answer is not 200, for
// up to 7 days. There is no history to read: backfill does nothing, and a message the bot misses while nobody reaches
// the page server comes when Meta retries it.
//
// WhatsApp accepts a text of at most 4096 characters, and only within 24 hours of the person's last message unless the
// message is a template. checkText refuses a longer text before the outbox records the send. A send outside the window
// fails with WhatsApp's error and a sentence saying what to do, either at once or later, as a delivery that failed: the
// webhook brings that as a system event in the person's DM.

/** WhatsApp's limit for the body of a text message, in characters. */
const MAX_TEXT = 4096;
/** How long WhatsApp shows the typing indicator, in ms. */
const TYPING_MS = 25_000;
/** The hosts WhatsApp gives media URLs on; the token goes to these, over HTTPS, and the Graph API's own host, nowhere else. */
const MEDIA_HOSTS = [/^([a-z0-9-]+\.)*fbcdn\.net$/i, /^([a-z0-9-]+\.)*fbsbx\.com$/i];

/** The raw payload of a webhook delivery, as much of it as this channel reads. */
interface WaMessage {
  id: string;
  from: string;
  timestamp: string;
  type: string;
  context?: { id?: string };
  text?: { body?: string };
  reaction?: { message_id?: string; emoji?: string };
  image?: WaMedia & { caption?: string };
  video?: WaMedia & { caption?: string };
  audio?: WaMedia;
  document?: WaMedia & { caption?: string; filename?: string };
  sticker?: WaMedia;
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  button?: { text?: string; payload?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string };
  };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
  system?: { body?: string };
}

/** A delivery status of a message the bot sent; only a failed one is stored. */
interface WaStatus {
  id: string;
  status: string;
  timestamp: string;
  recipient_id: string;
  errors?: WaError[];
}

interface WaError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}

interface WaMedia {
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
  sha256?: string;
}

interface WaContact {
  wa_id?: string;
  profile?: { name?: string };
}

interface WaWebhook {
  entry?: {
    changes?: {
      field?: string;
      value?: {
        messages?: WaMessage[];
        statuses?: WaStatus[];
        contacts?: WaContact[];
        metadata?: { phone_number_id?: string; display_phone_number?: string };
      };
    }[];
  }[];
}

/** What this channel stores for an event: a message from the platform, a send that failed, or a message the bot sent. */
type Raw =
  | { message: WaMessage; contact?: WaContact; phoneNumberId: string }
  | { status: WaStatus; phoneNumberId: string }
  | { sent: { id: string; to: string; text: string; at: number }; sendId?: string };

/** The parts of an address this file made. */
type Parsed = { kind: "place"; phone: string; wa: string } | { kind: "message"; phone: string; wa: string; message: string } | { kind: "person"; wa: string };

/**
 * apiUrl and apiVersion: the Graph API. Only tests give another URL, a fake server; the shapes of the calls are Meta's.
 */
export function createChannel(config: ChannelConfig, env: ChannelEnv, apiUrl = "https://graph.facebook.com", apiVersion = "v25.0"): ChannelAdapter {
  if (typeof config.secrets !== "string") {
    throw new Error(`channel ${config.id}: "secrets" must name the env file with WHATSAPP_ACCESS_TOKEN, WHATSAPP_APP_SECRET, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_VERIFY_TOKEN`);
  }
  return new WhatsAppChannel(config.id, expandHome(config.secrets), apiUrl, apiVersion, env.http);
}

class WhatsAppChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #apiUrl: string;
  readonly #apiVersion: string;
  readonly #http?: ChannelEnv["http"];
  #token?: string;
  #appSecret?: string;
  #phoneNumberId?: string;
  #verifyToken?: string;
  #me?: PersonInfo;
  #route?: { path: string; close(): void };
  #sink?: ChannelSink;
  /** The other numbers of the same Meta app whose deliveries this channel has seen and left to their own channel. */
  readonly #foreign = new Set<string>();

  constructor(id: string, secrets: string, apiUrl: string, apiVersion: string, http: ChannelEnv["http"]) {
    this.id = id;
    this.#secrets = secrets;
    this.#apiUrl = apiUrl.replace(/\/+$/, "");
    this.#apiVersion = apiVersion;
    this.#http = http;
  }

  get me(): PersonInfo | undefined {
    return this.#me;
  }

  async start(sink: ChannelSink): Promise<void> {
    const secrets = readSecrets(this.#secrets, ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_VERIFY_TOKEN"]);
    this.#token = secrets.WHATSAPP_ACCESS_TOKEN!;
    this.#appSecret = secrets.WHATSAPP_APP_SECRET!;
    this.#phoneNumberId = secrets.WHATSAPP_PHONE_NUMBER_ID!;
    this.#verifyToken = secrets.WHATSAPP_VERIFY_TOKEN!;
    if (!/^\d+$/.test(this.#phoneNumberId)) throw new Error(`channel ${this.id}: WHATSAPP_PHONE_NUMBER_ID in ${this.#secrets} is the number's ID from WhatsApp > API Setup, only digits`);
    const http = this.#http;
    if (!http) throw new Error(`channel ${this.id}: the WhatsApp webhook needs Pots' page server`);
    this.#sink = sink;
    // The number's own profile: it also proves the token, before a webhook is served with a phone ID that may be wrong.
    const profile = await this.#graph<{ id?: string; display_phone_number?: string; verified_name?: string }>(`/${this.#phoneNumberId}?fields=display_phone_number,verified_name`, undefined, "GET").catch((error: unknown) => {
      // Meta's code for a token it does not accept: unknown, expired or revoked.
      if (error instanceof WhatsAppError && error.code === 190) {
        throw new Error(`WhatsApp does not accept the access token in ${this.#secrets}; make a new one in the Meta app, under WhatsApp > API Setup`, { cause: error });
      }
      throw error;
    });
    const display = profile.display_phone_number;
    const name = profile.verified_name;
    this.#me = { address: display ? this.person(digits(display)) : this.person(this.#phoneNumberId!), ...(name ? { name, realName: name } : {}), bot: true };
    this.#route?.close();
    this.#route = http.serve((request) => this.#webhook(request));
    const base = http.publicUrl();
    sink.log("whatsapp webhook", {
      path: this.#route.path,
      ...(base ? { endpoint: `${base.replace(/\/+$/, "")}${this.#route.path}` } : { problem: "settings.json has no publicUrl, so WhatsApp cannot reach this computer" }),
    });
  }

  async stop(): Promise<void> {
    this.#route?.close();
    this.#route = undefined;
  }

  /** WhatsApp keeps no history the bot can read; a delivery that found nobody waiting is sent again by Meta. */
  async backfill(_sink: ChannelSink): Promise<void> {}

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    if (parsed.kind === "person") return undefined;
    return this.place(parsed.phone, parsed.wa);
  }

  place(phone: string, wa: string): Address {
    return `${this.id}:#${phone}/${wa}`;
  }

  message(phone: string, wa: string, message: string): Address {
    return `${this.id}:#${phone}/${wa}/${message}`;
  }

  person(wa: string): Address {
    return `${this.id}:@${wa}`;
  }

  #parse(address: Address): Parsed {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    if (/^@[^/]+$/.test(rest)) return { kind: "person", wa: rest.slice(1) };
    if (rest.startsWith("#")) {
      // A wamid is base64 and may hold a "/": everything after the second one is the message. A person is a wa_id,
      // which is not always a phone number once WhatsApp gives people usernames.
      const [, phone, wa, message] = /^#(\d+)\/([^/]+)(?:\/(.+))?$/.exec(rest) ?? [];
      if (!phone || !wa) throw new Error(`not a ${this.id} address: ${address}`);
      return message === undefined ? { kind: "place", phone, wa } : { kind: "message", phone, wa, message };
    }
    throw new Error(`not a ${this.id} address: ${address}`);
  }

  async translate(raw: unknown): Promise<Happening[]> {
    if (!raw || typeof raw !== "object") return [];
    if ("sent" in raw) {
      const { sent, sendId } = raw as Extract<Raw, { sent: unknown }>;
      const parsed = this.#parse(sent.to);
      if (parsed.kind === "person") return [];
      return [
        {
          kind: "message",
          at: sent.at,
          place: { address: this.place(parsed.phone, parsed.wa), kind: "dm" },
          message: sent.to,
          fromMe: true,
          text: sent.text,
          ...(sendId ? { sendId } : {}),
        },
      ];
    }
    if ("status" in raw) {
      const { status, phoneNumberId } = raw as Extract<Raw, { status: WaStatus }>;
      const at = Number(status.timestamp) * 1000;
      if (!Number.isFinite(at)) return [];
      const reasons = (status.errors ?? []).map(describe).join("; ");
      return [
        {
          kind: "system",
          at,
          place: { address: this.place(phoneNumberId, status.recipient_id), kind: "dm" },
          message: this.message(phoneNumberId, status.recipient_id, status.id),
          fromMe: false,
          text: `WhatsApp did not deliver this message${reasons ? `: ${reasons}` : ""}`,
        },
      ];
    }
    const { message, contact, phoneNumberId } = raw as Extract<Raw, { message: WaMessage }>;
    const wa = message.from;
    const at = Number(message.timestamp) * 1000;
    if (!Number.isFinite(at)) return [];
    const place: PlaceInfo = { address: this.place(phoneNumberId, wa), kind: "dm", ...(contact?.profile?.name ? { name: contact.profile.name } : {}) };
    const person: PersonInfo = { address: this.person(wa), ...(contact?.profile?.name ? { name: contact.profile.name } : {}) };
    const replyTo = message.context?.id ? this.message(phoneNumberId, wa, message.context.id) : undefined;
    const base = { at, place, fromMe: false, person, ...(replyTo ? { replyTo } : {}) };

    if (message.type === "reaction" && message.reaction) {
      const emoji = message.reaction.emoji ?? "";
      const reacted = message.reaction.message_id;
      if (!reacted) return [];
      const address = this.message(phoneNumberId, wa, reacted);
      const previous = await this.#previousReaction(address, message, wa);
      const happenings: Happening[] = [];
      // WhatsApp keeps one reaction per person and message: a new emoji replaces the old one and the webhook sends no
      // removal for it, and an empty emoji takes it away. The log keeps one reaction per emoji, so the old one is taken
      // away here, as a removal its reducer can match.
      if (previous !== undefined && previous !== emoji) happenings.push({ ...base, kind: "reaction_removed", message: address, text: previous });
      if (emoji) happenings.push({ ...base, kind: "reaction_added", message: address, text: emoji });
      else if (previous === undefined) happenings.push({ ...base, kind: "reaction_removed", message: address, text: "" });
      return happenings;
    }
    if (message.type === "system") return [{ ...base, kind: "system", message: this.message(phoneNumberId, wa, message.id), text: message.system?.body ?? "[system message]" }];
    if (message.type === "location" && message.location) {
      const { latitude, longitude, name, address } = message.location;
      const lines = [name, address].filter(Boolean).join(", ");
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, wa, message.id), text: `${latitude},${longitude}${lines ? ` — ${lines}` : ""}` }];
    }
    const reply = message.interactive?.button_reply ?? message.interactive?.list_reply;
    if (message.type === "interactive" && reply) {
      return [{ ...base, kind: "interaction", message: this.message(phoneNumberId, wa, message.id), text: reply.title ?? reply.id ?? "" }];
    }
    if (message.type === "button" && message.button) {
      return [{ ...base, kind: "interaction", message: this.message(phoneNumberId, wa, message.id), text: message.button.text ?? message.button.payload ?? "" }];
    }
    if (message.type === "contacts" && message.contacts) {
      const text = message.contacts.map((entry) => [entry.name?.formatted_name, ...(entry.phones ?? []).map((phone) => phone.phone)].filter(Boolean).join(" ")).join("\n");
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, wa, message.id), text }];
    }
    const media = message.image ?? message.video ?? message.audio ?? message.document ?? message.sticker;
    if (media?.id) {
      const type = media.mime_type ?? (message.type === "sticker" ? "image/webp" : undefined);
      const file: FileInfo = { url: `${this.id}-file:${media.id}`, ...(type ? { type } : {}), ...(media.filename ? { name: media.filename } : {}) };
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, wa, message.id), ...(media.caption ? { text: media.caption } : {}), files: [file] }];
    }
    return [{ ...base, kind: "message", message: this.message(phoneNumberId, wa, message.id), text: message.text?.body || `[${message.type} message]` }];
  }

  /**
   * The emoji this person last kept on a message, from the raws the log has (newest first); undefined when they had
   * none, or had already taken it away. A reaction the log has not kept yet is the one being translated, and is skipped.
   */
  async #previousReaction(message: Address, current: WaMessage, wa: string): Promise<string | undefined> {
    for (const raw of (await this.#sink?.logged(message)) ?? []) {
      if (!raw || typeof raw !== "object" || !("message" in raw)) continue;
      const prior = (raw as { message: WaMessage }).message;
      if (prior.type !== "reaction" || prior.reaction?.message_id !== current.reaction?.message_id) continue;
      if (prior.from !== wa || prior.id === current.id) continue;
      return prior.reaction?.emoji || undefined;
    }
    return undefined;
  }

  /** Why WhatsApp would refuse this text, before the outbox records the send: over 4096 characters it is refused, never cut. */
  checkText(_to: Address, text: string): string | undefined {
    const length = this.#outgoing(text).length;
    if (length > MAX_TEXT) return `WhatsApp takes at most ${MAX_TEXT} characters in one message, and this text has ${length}; send less, or put the rest in a page`;
    return undefined;
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const parsed = this.#parse(to);
    const phone = parsed.kind === "person" ? this.#phoneNumberId! : parsed.phone;
    await this.#sink?.sending(this.place(phone, parsed.wa));
    const reply = parsed.kind === "message" ? parsed.message : undefined;
    const answer = await this.#graph<{ messages?: { id?: string }[] }>(`/${phone}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: parsed.wa,
      ...(reply ? { context: { message_id: reply } } : {}),
      type: "text",
      text: { preview_url: false, body: this.#outgoing(text) },
    });
    const id = answer.messages?.[0]?.id;
    if (!id) throw new Error("WhatsApp did not give the sent message an ID");
    const address = this.message(phone, parsed.wa, id);
    // The outbox stores this raw as the bot's own message, under the send ID it gave.
    return { message: address, place: this.place(phone, parsed.wa), raw: { sent: { id, to: address, text, at: Date.now() }, sendId } satisfies Raw };
  }

  /** WhatsApp cannot look a message up by an ID of the bot's own: the Cloud API has no such search. */
  async findSent(_to: Address, _sendId: string, _since: number): Promise<SentMessage | undefined> {
    return undefined;
  }

  /** WhatsApp has one reaction per person per message: a new one replaces the old, and an empty emoji takes it away. */
  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (parsed.kind !== "message") throw new Error(`not a message address: ${message}`);
    await this.#graph(`/${parsed.phone}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: parsed.wa,
      type: "reaction",
      reaction: { message_id: parsed.message, emoji: remove ? "" : emoji },
    });
  }

  /**
   * Any Graph API call for this number: the method is a path under the number ("messages", "media"), or a path from the
   * API's version ("/123/message_templates?fields=name"), and the params are its JSON body. A method written as
   * "GET <path>" asks with a GET, which some endpoints need, and its params go in the query. A message the bot sends this
   * way is stored as its own, as a send is.
   */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const get = /^GET\s+/.exec(method);
    const name = method.slice(get?.[0].length ?? 0).trim();
    const path = name.startsWith("/") ? name : `/${this.#phoneNumberId}/${name}`;
    if (get) {
      const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])).toString();
      return this.#graph(query ? `${path}${path.includes("?") ? "&" : "?"}${query}` : path, undefined, "GET");
    }
    const phone = /^\/(\d+)\/messages$/.exec(path)?.[1];
    const to = typeof params.to === "string" && /^[^/]+$/.test(params.to) ? params.to : undefined;
    if (phone && to) await this.#sink?.sending(this.place(phone, to));
    const answer = await this.#graph<{ messages?: { id?: string }[] } | undefined>(path, params);
    const id = answer?.messages?.[0]?.id;
    // A reaction and a read mark answer with a message ID too, but they post nothing: only a message is stored.
    const kind = typeof params.type === "string" ? params.type : undefined;
    if (phone && to && id && kind !== "reaction" && params.status === undefined) {
      const sent = { id, to: this.message(phone, to, id), text: sentText(params), at: Date.now() };
      await this.#sink?.receive(`call:${id}`, { sent } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { method, error: String(error) }));
    }
    return answer;
  }

  /** The content of a message's media: the media's metadata gives a URL, and the token goes to WhatsApp's hosts only. */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<Readable> {
    const prefix = `${this.id}-file:`;
    const id = file.url?.startsWith(prefix) ? file.url.slice(prefix.length) : undefined;
    if (!id || !/^[\w.-]+$/.test(id)) throw new Error(`not a WhatsApp file URL: ${file.url}`);
    const media = await this.#graph<{ url?: string }>(`/${id}`, undefined, "GET", signal);
    if (!media.url) throw new Error("WhatsApp gave no URL for the file");
    const url = new URL(media.url);
    const api = new URL(this.#apiUrl);
    const trusted = (url.protocol === "https:" && MEDIA_HOSTS.some((host) => host.test(url.hostname))) || (url.protocol === api.protocol && url.host === api.host);
    if (!trusted) throw new Error(`WhatsApp gave a file URL on ${url.protocol}//${url.host}, which is not one of its hosts; the token goes nowhere else`);
    const response = await fetch(url, { headers: { authorization: `Bearer ${this.#token}` }, signal, redirect: "error" });
    if (!response.ok || !response.body) throw new Error(`WhatsApp's file host answered ${response.status} ${response.statusText}`);
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  /** The typing indicator: WhatsApp marks the person's message read and shows the sign for 25 seconds. */
  readonly working = {
    every: TYPING_MS - 5_000,
    show: async (at: Address, signal?: AbortSignal): Promise<void> => {
      const parsed = this.#parse(at);
      if (parsed.kind !== "message") return;
      await this.#graph(`/${parsed.phone}/messages`, { messaging_product: "whatsapp", status: "read", message_id: parsed.message, typing_indicator: { type: "text" } }, "POST", signal);
    },
  };

  /** Meta's webhook: a GET verifies the address with the verify token, a POST carries the events, signed with the app secret. */
  async #webhook(request: ChannelRequest): Promise<ChannelResponse> {
    if (request.method === "GET") {
      const query = new URL(request.url, "http://localhost").searchParams;
      if (query.get("hub.mode") === "subscribe" && this.#sameToken(query.get("hub.verify_token") ?? "")) return { status: 200, text: query.get("hub.challenge") ?? "" };
      return { status: 403 };
    }
    if (request.method !== "POST") return { status: 405 };
    const header = request.headers["x-hub-signature-256"];
    const signature = Array.isArray(header) ? header[0] : header;
    if (!this.#signed(request.body, signature)) return { status: 401 };
    let payload: WaWebhook;
    try {
      payload = JSON.parse(request.body.toString("utf8")) as WaWebhook;
    } catch {
      return { status: 400 };
    }
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== "messages") continue;
        const phoneNumberId = change.value?.metadata?.phone_number_id ?? this.#phoneNumberId!;
        // A Meta app may serve several numbers, and every one of its webhooks carries all of them. A delivery for another
        // number belongs to that number's own channel; this one would answer from the wrong number.
        if (phoneNumberId !== this.#phoneNumberId) {
          if (!this.#foreign.has(phoneNumberId)) {
            this.#foreign.add(phoneNumberId);
            this.#sink?.log("whatsapp delivery for another number, left to its channel", { phoneNumberId });
          }
          continue;
        }
        // Stored before the answer: Meta sends the event again when it does not get a 200, for up to 7 days.
        for (const message of change.value?.messages ?? []) {
          const contact = change.value?.contacts?.find((item) => item.wa_id === message.from) ?? change.value?.contacts?.[0];
          await this.#sink?.receive(`wa:${message.id}`, { message, contact, phoneNumberId } satisfies Raw);
        }
        // A send WhatsApp took and then could not deliver, such as one outside the 24-hour window. Sent, delivered and
        // read say nothing the bot needs.
        for (const status of change.value?.statuses ?? []) {
          if (status.status === "failed") await this.#sink?.receive(`wa-failed:${status.id}`, { status, phoneNumberId } satisfies Raw);
        }
      }
    }
    return { status: 200 };
  }

  /** X-Hub-Signature-256: sha256=<hex> of the raw body, keyed with the app secret. */
  #signed(body: Buffer, signature: string | undefined): boolean {
    if (!signature || !this.#appSecret) return false;
    const hex = /^sha256=([0-9a-fA-F]{64})$/.exec(signature)?.[1];
    if (!hex) return false;
    const expected = Buffer.from(hex, "hex");
    const actual = createHmac("sha256", this.#appSecret).update(body).digest();
    return timingSafeEqual(expected, actual);
  }

  /** The verify token, compared in the same time whatever the strings, so its bytes do not leak through timings. */
  #sameToken(given: string): boolean {
    if (!this.#verifyToken) return false;
    return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(this.#verifyToken).digest());
  }

  /**
   * Markdown for WhatsApp: *bold*, _italic_, ~strike~ and ```mono```, a link as its text and address, a heading as a
   * bold line. WhatsApp shows no tables, headings or lists as such.
   */
  #outgoing(markdown: string): string {
    // A fenced block is code: what is inside it is written to the person as it is, never read as Markdown.
    return markdown
      .split(/(```[\s\S]*?```)/g)
      .map((part, index) =>
        index % 2 === 1
          ? part
          : part
              .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
              .replace(/\*\*(.+?)\*\*/g, "*$1*")
              .replace(/__(.+?)__/g, "*$1*")
              .replace(/~~(.+?)~~/g, "~$1~")
              .replace(/`([^`\n]+)`/g, "```$1```")
              .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, text: string, url: string) => (text === url ? url : `${text} (${url})`)),
      )
      .join("");
  }

  /** A Graph API call: JSON in, JSON out, with Meta's error as the message, code and details, never the token. */
  async #graph<T>(path: string, body: Record<string, unknown> | undefined, method: "GET" | "POST" = "POST", signal?: AbortSignal): Promise<T> {
    if (!this.#token) throw new Error(`channel ${this.id} is not started`);
    const response = await fetch(`${this.#apiUrl}/${this.#apiVersion}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new Error(`WhatsApp answered ${response.status} with something that is not JSON`);
    }
    const error = (json as { error?: WaError } | undefined)?.error;
    if (error) throw new WhatsAppError(describe(error), error.code);
    if (!response.ok) throw new Error(`WhatsApp answered ${response.status} ${response.statusText}`);
    return json as T;
  }
}

class WhatsAppError extends Error {
  readonly code: number | undefined;
  constructor(message: string, code: number | undefined) {
    super(message);
    this.code = code;
  }
}

/** Meta's error in words, with what to do for the ones a bot meets; never the token, which Meta does not echo. */
function describe(error: WaError): string {
  const details = error.error_data?.details;
  const hint =
    error.code === 131047
      ? "; WhatsApp takes a message only within 24 hours of the person's last one, and after that only a template"
      : error.code === 190
        ? "; WhatsApp does not accept the access token: make a new one in the Meta app and write it to the secrets file"
        : "";
  return `${error.message ?? error.title ?? "WhatsApp refused the request"}${error.code !== undefined ? ` (code ${error.code})` : ""}${details ? ` (${details})` : ""}${hint}`;
}

/** What the log keeps as the text of a message the bot sent with call: its text, its caption, or its type. */
function sentText(params: Record<string, unknown>): string {
  const type = typeof params.type === "string" ? params.type : "text";
  const part = params[type] as { body?: unknown; caption?: unknown } | undefined;
  const interactive = params.interactive as { body?: { text?: unknown } } | undefined;
  const text = [part?.body, part?.caption, interactive?.body?.text].find((value) => typeof value === "string" && value);
  return typeof text === "string" ? text : `[${type} message]`;
}

/** The digits of a phone number, as a person address uses them. */
function digits(phone: string): string {
  return phone.replace(/\D/g, "");
}
