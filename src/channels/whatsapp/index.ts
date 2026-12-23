import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
import { NotSent, Unclear } from "../../core/channel.ts";
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";
import { notConnected } from "../../core/not-connected.ts";

const MAX_TEXT = 4096;
const REQUEST_MS = 30_000;
const TYPING_MS = 25_000;
const MEDIA_HOSTS = [/^([a-z0-9-]+\.)*fbcdn\.net$/i, /^([a-z0-9-]+\.)*fbsbx\.com$/i];
const BSUID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;
const KEPT_REACTIONS = 1000;
const KEPT_PHONES = 5000;
const KEPT_SENT = 1000;
const TOKEN_REJECTED = 190;
/** https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status */
const RECEIPTS = new Set(["sent", "delivered", "read", "played"]);

interface WaMessage {
  id: string;
  from?: string;
  from_user_id?: string;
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
    list_reply?: { id?: string; title?: string; description?: string };
    nfm_reply?: { name?: string; body?: string; response_json?: string };
  };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
  system?: { body?: string; type?: string; wa_id?: string; user_id?: string; previous_user_id?: string };
}

interface WaStatus {
  id: string;
  status: string;
  timestamp: string;
  type?: string;
  recipient_id?: string;
  recipient_user_id?: string;
  recipient_participant_id?: string;
  recipient_participant_user_id?: string;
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
  user_id?: string;
  profile?: { name?: string; username?: string };
}

interface WaAnswer {
  messages?: { id?: string }[];
}

interface WaChange {
  field?: string;
  value?: {
    messages?: WaMessage[];
    statuses?: WaStatus[];
    contacts?: WaContact[];
    errors?: WaError[];
    metadata?: { phone_number_id?: string; display_phone_number?: string };
  };
}

interface WaWebhook {
  entry?: { id?: string; time?: number; changes?: WaChange[] }[];
}

type Raw =
  | { message: WaMessage; contact?: WaContact; phoneNumberId: string }
  | { status: WaStatus; contact?: WaContact; phoneNumberId: string }
  | { change: WaChange; time?: number; phoneNumberId: string }
  | { sent: { id: string; to: string; text: string; at: number; replyTo?: string }; sendId?: string };

type Parsed = { kind: "place"; phone: string; user: string } | { kind: "message"; phone: string; user: string; message: string } | { kind: "person"; user: string };

interface State {
  reactions: Record<Address, { id: string; emoji: string; replaced: string; at: number }>;
  phones: Record<string, string>;
}

const SECRET_KEYS = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_VERIFY_TOKEN"] as const;

function secretsFile(config: ChannelConfig): string {
  if (typeof config.secrets !== "string") {
    throw new Error(`channel ${config.id}: "secrets" must name the env file with WHATSAPP_ACCESS_TOKEN, WHATSAPP_APP_SECRET, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_VERIFY_TOKEN`);
  }
  return expandHome(config.secrets);
}

export function validateChannel(config: ChannelConfig): void {
  readSecrets(secretsFile(config), SECRET_KEYS);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, apiUrl = "https://graph.facebook.com", apiVersion = "v25.0", requestMs = REQUEST_MS): ChannelAdapter {
  return new WhatsAppChannel(config.id, secretsFile(config), apiUrl, apiVersion, env, requestMs);
}

class WhatsAppChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #apiUrl: string;
  readonly #apiVersion: string;
  readonly #http?: ChannelEnv["http"];
  readonly #requestMs: number;
  #stopping = new AbortController();
  #token?: string;
  #appSecret?: string;
  #phoneNumberId?: string;
  #verifyToken?: string;
  #me?: PersonInfo;
  #route?: { path: string; close(): void };
  #sink?: ChannelSink;
  readonly #stateFile: string;
  #state: State;
  readonly #others = new Set<string>();
  readonly #sent = new Map<string, Address>();
  readonly #posting = new Set<Promise<unknown>>();

  constructor(id: string, secrets: string, apiUrl: string, apiVersion: string, env: ChannelEnv, requestMs = REQUEST_MS) {
    this.id = id;
    this.#requestMs = requestMs;
    this.#secrets = secrets;
    this.#apiUrl = apiUrl.replace(/\/+$/, "");
    this.#apiVersion = apiVersion;
    this.#http = env.http;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
    this.#state = readState(this.#stateFile);
  }

  get me(): PersonInfo | undefined {
    return this.#me;
  }

  async start(sink: ChannelSink): Promise<void> {
    const secrets = readSecrets(this.#secrets, SECRET_KEYS);
    this.#token = secrets.WHATSAPP_ACCESS_TOKEN!;
    this.#appSecret = secrets.WHATSAPP_APP_SECRET!;
    this.#phoneNumberId = secrets.WHATSAPP_PHONE_NUMBER_ID!;
    this.#verifyToken = secrets.WHATSAPP_VERIFY_TOKEN!;
    if (!/^\d+$/.test(this.#phoneNumberId)) throw new Error(`channel ${this.id}: WHATSAPP_PHONE_NUMBER_ID in ${this.#secrets} is the number's ID from WhatsApp > API Setup, only digits`);
    const http = this.#http;
    if (!http) throw new Error(`channel ${this.id}: the WhatsApp webhook needs Pots' page server`);
    this.#sink = sink;
    this.#stopping = new AbortController();
    const profile = await this.#graph<{ id?: string; display_phone_number?: string; verified_name?: string }>(`/${this.#phoneNumberId}?fields=display_phone_number,verified_name`, undefined, "GET").catch((error: unknown) => {
      if (error instanceof WhatsAppError && error.code === TOKEN_REJECTED) {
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
    this.#stopping.abort();
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    if (parsed.kind === "person") return undefined;
    return this.place(parsed.phone, parsed.user);
  }

  place(phone: string, user: string): Address {
    return `${this.id}:#${phone}/${user}`;
  }

  message(phone: string, user: string, message: string): Address {
    return `${this.id}:#${phone}/${user}/${message}`;
  }

  person(user: string): Address {
    return `${this.id}:@${user}`;
  }

  #parse(address: Address): Parsed {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    if (/^@[^/]+$/.test(rest)) return { kind: "person", user: rest.slice(1) };
    if (rest.startsWith("#")) {
      const [, phone, user, message] = /^#(\d+)\/([^/]+)(?:\/(.+))?$/.exec(rest) ?? [];
      if (!phone || !user) throw new Error(`not a ${this.id} address: ${address}`);
      return message === undefined ? { kind: "place", phone, user } : { kind: "message", phone, user, message };
    }
    throw new Error(`not a ${this.id} address: ${address}`);
  }

  async translate(raw: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    if (!raw || typeof raw !== "object") return [];
    if ("sent" in raw) {
      const { sent, sendId } = raw as Extract<Raw, { sent: unknown }>;
      const parsed = this.#parse(sent.to);
      if (parsed.kind === "person") return [];
      return [
        {
          kind: "message",
          at: sent.at,
          place: { address: this.place(parsed.phone, parsed.user), kind: "dm" },
          message: sent.to,
          ...(sent.replyTo ? { replyTo: sent.replyTo } : {}),
          fromMe: true,
          text: sent.text,
          ...(sendId ? { sendId } : {}),
          raw,
        },
      ];
    }
    if ("status" in raw) {
      const { status, contact, phoneNumberId } = raw as Extract<Raw, { status: WaStatus }>;
      const at = msOf(status.timestamp) ?? receivedAt;
      const user = status.recipient_user_id || this.#userOf(status.recipient_id) || status.recipient_id;
      const dm = user && this.place(phoneNumberId, user);
      const where = dm ? { place: { address: dm, kind: "dm" as const }, message: await this.#addressOf(status.id, dm) } : {};
      if (user && status.status === "failed") {
        const reasons = (status.errors ?? []).map(describe).join("; ");
        return [{ kind: "system", at, ...where, fromMe: false, text: `WhatsApp did not deliver this message${reasons ? `: ${reasons}` : ""}`, raw: status }];
      }
      const reader = participantOf(status) ?? user;
      const receipt = RECEIPTS.has(status.status);
      return [
        {
          kind: receipt ? "receipt" : "other",
          at,
          ...where,
          ...(reader ? { person: this.#personOf(reader, contact) } : {}),
          fromMe: false,
          text: receipt ? status.status : `${status.type ?? "status"} ${status.status}`,
          raw: status,
        },
      ];
    }
    if ("change" in raw) {
      const { change, time, phoneNumberId } = raw as Extract<Raw, { change: WaChange }>;
      const contacts = change.value?.contacts ?? [];
      const contact = contacts.length === 1 ? contacts[0] : undefined;
      const user = contact?.user_id || contact?.wa_id;
      return [
        {
          kind: "other",
          at: msOf(time) ?? receivedAt,
          ...(user ? { place: this.#dmOf(phoneNumberId, user, contact), person: this.#personOf(user, contact) } : {}),
          fromMe: false,
          text: change.value?.errors ? "errors" : (change.field ?? "change"),
          raw: change,
        },
      ];
    }
    const { message, contact, phoneNumberId } = raw as Extract<Raw, { message: WaMessage }>;
    const system = message.type === "system" ? message.system : undefined;
    const user = system?.previous_user_id || message.from_user_id || contact?.user_id || system?.user_id || message.from || contact?.wa_id;
    const at = msOf(message.timestamp) ?? receivedAt;
    if (!user) return [{ kind: "other", at, fromMe: false, text: `message ${message.type}`, raw }];
    if (!system) this.#learnPhone(message.from_user_id || contact?.user_id, message.from || contact?.wa_id);
    const place = this.#dmOf(phoneNumberId, user, contact);
    const person = this.#personOf(user, contact);
    const replyTo = message.context?.id ? await this.#addressOf(message.context.id, place.address) : undefined;
    const base = { at, place, fromMe: false, person, ...(replyTo ? { replyTo } : {}), raw };

    if (message.type === "reaction" && message.reaction) {
      const emoji = message.reaction.emoji ?? "";
      const reacted = message.reaction.message_id;
      if (!reacted) return [{ ...base, kind: "other", text: "message reaction" }];
      const address = await this.#addressOf(reacted, place.address);
      const { previous, next } = this.#reacted(address, message.id, emoji, at);
      const change = { ...base, message: address, ...(next ? { past: true } : {}) };
      const happenings: Happening[] = [];
      // When the person takes a reaction away, the webhook leaves out emoji: https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/reaction
      if (previous && previous !== emoji) happenings.push({ ...change, kind: "reaction_removed", text: previous });
      if (emoji) happenings.push({ ...change, kind: "reaction_added", text: emoji });
      else if (!previous) happenings.push({ ...change, kind: "reaction_removed", text: "" });
      if (emoji && next && next.emoji !== emoji) happenings.push({ ...change, kind: "reaction_removed", at: next.at, text: emoji });
      return happenings;
    }
    if (message.type === "system") {
      const now = system?.user_id || system?.wa_id;
      const moved = now && now !== user ? `; their messages come in ${this.place(phoneNumberId, now)} from now on` : "";
      return [{ ...base, kind: "system", message: this.message(phoneNumberId, user, message.id), text: `${system?.body ?? "[system message]"}${moved}` }];
    }
    if (message.type === "location" && message.location) {
      const { latitude, longitude, name, address } = message.location;
      const lines = [name, address].filter(Boolean).join(", ");
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, user, message.id), text: `${latitude},${longitude}${lines ? ` — ${lines}` : ""}` }];
    }
    const pressed = replyTo ?? this.message(phoneNumberId, user, message.id);
    const reply = message.interactive?.button_reply ?? message.interactive?.list_reply;
    if (message.type === "interactive" && reply) {
      const what = message.interactive?.list_reply ? "list item" : "button";
      return [{ ...base, kind: "interaction", message: pressed, text: `clicked ${what} "${reply.title ?? ""}" (id ${reply.id ?? "none"})` }];
    }
    if (message.type === "button" && message.button) {
      return [{ ...base, kind: "interaction", message: pressed, text: `clicked button "${message.button.text ?? ""}" (payload ${message.button.payload ?? "none"})` }];
    }
    const flow = message.interactive?.nfm_reply;
    if (message.type === "interactive" && flow) {
      return [{ ...base, kind: "form", message: pressed, text: `submitted ${flow.name ?? "a form"}: ${flow.response_json ?? flow.body ?? ""}` }];
    }
    if (message.type === "contacts" && message.contacts) {
      const text = message.contacts.map((entry) => [entry.name?.formatted_name, ...(entry.phones ?? []).map((phone) => phone.phone)].filter(Boolean).join(" ")).join("\n");
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, user, message.id), text }];
    }
    const media = message.image ?? message.video ?? message.audio ?? message.document ?? message.sticker;
    if (media?.id) {
      const type = media.mime_type ?? (message.type === "sticker" ? "image/webp" : undefined);
      const file: FileInfo = { url: `${this.id}-file:${media.id}`, ...(type ? { type } : {}), ...(media.filename ? { name: media.filename } : {}) };
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, user, message.id), ...(media.caption ? { text: media.caption } : {}), files: [file] }];
    }
    return [{ ...base, kind: "message", message: this.message(phoneNumberId, user, message.id), text: message.text?.body || `[${message.type} message]` }];
  }

  #dmOf(phone: string, user: string, contact: WaContact | undefined): PlaceInfo {
    const name = contact?.profile?.name ?? contact?.profile?.username;
    return { address: this.place(phone, user), kind: "dm", ...(name ? { name } : {}) };
  }

  #personOf(user: string, contact: WaContact | undefined): PersonInfo {
    const shown = contact?.profile?.name;
    const name = contact?.profile?.username ?? shown;
    return { address: this.person(user), ...(name ? { name } : {}), ...(shown && shown !== name ? { realName: shown } : {}) };
  }

  #reacted(message: Address, id: string, emoji: string, at: number): { previous: string; next?: { emoji: string; at: number } } {
    const known = this.#state.reactions[message];
    if (known?.id === id) return { previous: known.replaced };
    if (known && known.at > at) return { previous: "", next: known };
    const replaced = known?.emoji ?? "";
    const reactions = { ...this.#state.reactions };
    delete reactions[message];
    reactions[message] = { id, emoji, replaced, at };
    const keys = Object.keys(reactions);
    for (const key of keys.slice(0, Math.max(0, keys.length - KEPT_REACTIONS))) delete reactions[key];
    this.#save({ ...this.#state, reactions });
    return { previous: replaced };
  }

  async #addressOf(id: string, dm: Address): Promise<Address> {
    const sent = this.#sent.get(id);
    if (sent) return sent;
    for (const place of new Set([dm, ...((await this.#sink?.places()) ?? [])])) {
      const address = `${place}/${id}`;
      if ((await this.#sink?.logged(address))?.length) return address;
    }
    return `${dm}/${id}`;
  }

  #learnPhone(user: string | undefined, phone: string | undefined): void {
    if (!user || !phone || !BSUID.test(user) || this.#state.phones[user] === phone) return;
    const phones = { ...this.#state.phones };
    delete phones[user];
    phones[user] = phone;
    const keys = Object.keys(phones);
    for (const key of keys.slice(0, Math.max(0, keys.length - KEPT_PHONES))) delete phones[key];
    this.#save({ ...this.#state, phones });
  }

  #userOf(phone: string | undefined): string | undefined {
    if (!phone) return undefined;
    const number = digits(phone);
    return Object.entries(this.#state.phones).findLast(([, known]) => known === number)?.[0];
  }

  #recipient(user: string): { to?: string; recipient?: string } {
    if (!BSUID.test(user)) return { to: user };
    const phone = this.#state.phones[user];
    return { ...(phone ? { to: phone } : {}), recipient: user };
  }

  #save(state: State): void {
    this.#state = state;
    try {
      writeState(this.#stateFile, state);
    } catch (error) {
      this.#sink?.log("whatsapp state not written", { file: this.#stateFile, error: String(error) });
    }
  }

  checkText(_to: Address, text: string): string | undefined {
    const length = this.#outgoing(text).length;
    if (length > MAX_TEXT) return `WhatsApp takes at most ${MAX_TEXT} characters in one message, and this text has ${length}; send less, or put the rest in a page`;
    return undefined;
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const parsed = this.#parse(to);
    const phone = parsed.kind === "person" ? await this.#numberOf(parsed.user) : parsed.phone;
    await this.#sink?.sending(this.place(phone, parsed.user));
    const reply = parsed.kind === "message" ? parsed.message : undefined;
    const answer = await this.#post(this.place(phone, parsed.user), `/${phone}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      ...this.#recipient(parsed.user),
      ...(reply ? { context: { message_id: reply } } : {}),
      type: "text",
      text: { preview_url: false, body: this.#outgoing(text) },
    });
    const id = answer?.messages?.[0]?.id;
    if (!id) throw new Error("WhatsApp did not give the sent message an ID");
    const address = this.message(phone, parsed.user, id);
    const sent = { id, to: address, text, at: Date.now(), ...(reply ? { replyTo: to } : {}) };
    return { message: address, place: this.place(phone, parsed.user), raw: { sent, sendId } satisfies Raw };
  }

  async #numberOf(user: string): Promise<string> {
    const numbers = new Set<string>();
    for (const address of (await this.#sink?.places().catch(() => [])) ?? []) {
      const parsed = this.owns(address) ? this.#parse(address) : undefined;
      if (parsed?.kind === "place" && parsed.user === user) numbers.add(parsed.phone);
    }
    const [only] = numbers;
    return numbers.size === 1 && only ? only : this.#phoneNumberId!;
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (parsed.kind !== "message") throw new Error(`not a message address: ${message}`);
    await this.#graph(`/${parsed.phone}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      ...this.#recipient(parsed.user),
      type: "reaction",
      reaction: { message_id: parsed.message, emoji: remove ? "" : emoji },
    });
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const get = /^GET\s+/.exec(method);
    const name = method.slice(get?.[0].length ?? 0).trim();
    const path = name.startsWith("/") ? name : `/${this.#phoneNumberId}/${name}`;
    if (get) {
      const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])).toString();
      return this.#graph(query ? `${path}${path.includes("?") ? "&" : "?"}${query}` : path, undefined, "GET");
    }
    const phone = /^\/(\d+)\/messages$/.exec(path.split("?")[0]!)?.[1];
    // WhatsApp takes "to" over "recipient" when both are given: https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids#send-message-requests
    const named = [params.to, params.recipient].find((value): value is string => typeof value === "string" && /^[^/]+$/.test(value));
    const phoneLike = named && !BSUID.test(named) && /^\+?[\d\s().-]+$/.test(named) ? digits(named) : undefined;
    const to = phoneLike ? (this.#userOf(phoneLike) ?? phoneLike) : named;
    if (phone && to) await this.#sink?.sending(this.place(phone, to));
    const answer = phone && to ? await this.#post(this.place(phone, to), path, params) : await this.#graph<WaAnswer | undefined>(path, params);
    const id = answer?.messages?.[0]?.id;
    const kind = typeof params.type === "string" ? params.type : undefined;
    if (phone && to && id && kind !== "reaction" && params.status === undefined) {
      const sent = { id, to: this.message(phone, to, id), text: sentText(params), at: Date.now() };
      await this.#sink?.store(`call:${id}`, { sent } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { method, error: String(error) }));
    }
    return answer;
  }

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
    const begun = new AbortController();
    const timer = setTimeout(() => begun.abort(new Error(`WhatsApp's file host did not answer within ${Math.ceil(this.#requestMs / 1000)} s`)), this.#requestMs);
    timer.unref();
    let response: Response;
    try {
      response = await fetch(url, { headers: { authorization: `Bearer ${this.#token}` }, signal: AbortSignal.any([signal, this.#stopping.signal, begun.signal]), redirect: "error" });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok || !response.body) throw new Error(`WhatsApp's file host answered ${response.status} ${response.statusText}`);
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  /** One request marks the person's message read and shows typing, until the reply or for 25 seconds: https://developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators */
  readonly working = {
    every: TYPING_MS - 5_000,
    show: async (at: Address, signal?: AbortSignal): Promise<void> => {
      const parsed = this.#parse(at);
      if (parsed.kind !== "message") return;
      await this.#graph(`/${parsed.phone}/messages`, { messaging_product: "whatsapp", status: "read", message_id: parsed.message, typing_indicator: { type: "text" } }, "POST", signal);
    },
  };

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
        const phoneNumberId = change.value?.metadata?.phone_number_id ?? this.#phoneNumberId!;
        const messages = change.field === "messages" ? (change.value?.messages ?? []) : [];
        const statuses = change.field === "messages" ? (change.value?.statuses ?? []) : [];
        if (messages.length + statuses.length === 0) {
          const id = hashOf([entry.id, entry.time ?? Date.now(), change]);
          await this.#sink?.receive(`wa-change:${id}`, { change, ...(entry.time !== undefined ? { time: entry.time } : {}), phoneNumberId } satisfies Raw);
          continue;
        }
        // A number with no callback of its own, and none on its account, sends its webhooks to the app's callback: https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/override
        if (phoneNumberId !== this.#phoneNumberId && !this.#others.has(phoneNumberId)) {
          this.#others.add(phoneNumberId);
          this.#sink?.log("whatsapp messages for another number of the Meta app come here too; give that number a callback of its own for another bot", { phoneNumberId });
        }
        // Meta sends the event again when it does not get a 200, for up to 7 days: https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview#webhook-delivery-failure
        const contacts = change.value?.contacts ?? [];
        for (const message of messages) {
          const contact =
            contacts.find((item) => (message.from_user_id && item.user_id === message.from_user_id) || (message.from && item.wa_id === message.from)) ??
            (contacts.length === 1 && messages.length === 1 ? contacts[0] : undefined);
          await this.#sink?.receive(`wa:${message.id}`, { message, ...(contact ? { contact } : {}), phoneNumberId } satisfies Raw);
        }
        for (const status of statuses) {
          if (!this.#sent.has(status.id)) await Promise.allSettled(this.#posting);
          const participant = participantOf(status);
          const reader = [participant, status.recipient_user_id, status.recipient_id].filter(Boolean);
          const contact = contacts.find((item) => (item.user_id && reader.includes(item.user_id)) || (item.wa_id && reader.includes(item.wa_id)));
          const id = status.status === "failed" || RECEIPTS.has(status.status) ? `wa-${status.status}:${status.id}${participant ? `:${participant}` : ""}` : `wa-status:${hashOf(status)}`;
          await this.#sink?.receive(id, { status, ...(contact ? { contact } : {}), phoneNumberId } satisfies Raw);
        }
      }
    }
    return { status: 200 };
  }

  #signed(body: Buffer, signature: string | undefined): boolean {
    if (!signature || !this.#appSecret) return false;
    const hex = /^sha256=([0-9a-fA-F]{64})$/.exec(signature)?.[1];
    if (!hex) return false;
    const expected = Buffer.from(hex, "hex");
    const actual = createHmac("sha256", this.#appSecret).update(body).digest();
    return timingSafeEqual(expected, actual);
  }

  #sameToken(given: string): boolean {
    if (!this.#verifyToken) return false;
    return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(this.#verifyToken).digest());
  }

  #outgoing(markdown: string): string {
    return markdown
      .split(/(```[\s\S]*?```)/g)
      .map((part, index) =>
        index % 2 === 1
          ? part
          : part
              // WhatsApp shows *text* bold and _text_ italic: https://faq.whatsapp.com/539178204879377/?cms_platform=web
              .replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?![*\w])/gm, "$1_$2_")
              .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
              .replace(/\*\*(.+?)\*\*/g, "*$1*")
              .replace(/__(.+?)__/g, "*$1*")
              .replace(/~~(.+?)~~/g, "~$1~")
              .replace(/`([^`\n]+)`/g, "```$1```")
              .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, text: string, url: string) => (text === url ? url : `${text} (${url})`)),
      )
      .join("");
  }

  #post(place: Address, path: string, body: Record<string, unknown>): Promise<WaAnswer | undefined> {
    const posting = this.#graph<WaAnswer | undefined>(path, body).then((answer) => {
      const id = answer?.messages?.[0]?.id;
      if (id) this.#sent.set(id, `${place}/${id}`);
      const [oldest] = this.#sent.keys();
      if (this.#sent.size > KEPT_SENT) this.#sent.delete(oldest!);
      return answer;
    });
    this.#posting.add(posting);
    return posting.finally(() => this.#posting.delete(posting));
  }

  async #graph<T>(path: string, body: Record<string, unknown> | undefined, method: "GET" | "POST" = "POST", signal?: AbortSignal): Promise<T> {
    if (!this.#token) throw new NotSent(`channel ${this.id} is not started`);
    const failed = (why: string, reached: boolean, cause?: unknown) => (method === "POST" && reached ? new Unclear(why, { cause }) : new NotSent(why, { cause }));
    const timeout = AbortSignal.timeout(this.#requestMs);
    const stopping = this.#stopping.signal;
    if (stopping.aborted) throw new NotSent(`channel ${this.id} stopped`);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.#apiUrl}/${this.#apiVersion}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([timeout, stopping, ...(signal ? [signal] : [])]),
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw error;
      const why = timeout.aborted
        ? `WhatsApp did not answer within ${Math.ceil(this.#requestMs / 1000)} s`
        : stopping.aborted
          ? `channel ${this.id} stopped`
          : `WhatsApp did not answer: ${String((error as { cause?: unknown }).cause ?? error)}`;
      throw failed(why, !notConnected(error), error);
    }
    const refused = response.status >= 400 && response.status < 500;
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw failed(`WhatsApp answered ${response.status} with something that is not JSON`, !refused);
    }
    const error = (json as { error?: WaError } | undefined)?.error;
    if (error) throw method === "POST" && response.status >= 500 ? new Unclear(describe(error)) : new WhatsAppError(describe(error), error.code);
    if (!response.ok) throw failed(`WhatsApp answered ${response.status} ${response.statusText}`, !refused);
    return json as T;
  }
}

class WhatsAppError extends NotSent {
  readonly code: number | undefined;
  constructor(message: string, code: number | undefined) {
    super(message);
    this.code = code;
  }
}

function describe(error: WaError): string {
  const details = error.error_data?.details;
  const hint =
    error.code === 131047
      ? "; WhatsApp takes a message only within 24 hours of the person's last one, and after that only a template"
      : error.code === TOKEN_REJECTED
        ? "; WhatsApp does not accept the access token: make a new one in the Meta app and write it to the secrets file"
        : "";
  return `${error.message ?? error.title ?? "WhatsApp refused the request"}${error.code !== undefined ? ` (code ${error.code})` : ""}${details ? ` (${details})` : ""}${hint}`;
}

function sentText(params: Record<string, unknown>): string {
  const type = typeof params.type === "string" ? params.type : "text";
  const part = params[type] as { body?: unknown; caption?: unknown } | undefined;
  const interactive = params.interactive as { body?: { text?: unknown } } | undefined;
  const text = [part?.body, part?.caption, interactive?.body?.text].find((value) => typeof value === "string" && value);
  return typeof text === "string" ? text : `[${type} message]`;
}

const participantOf = (status: WaStatus) => status.recipient_participant_user_id || status.recipient_participant_id || undefined;

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

function msOf(seconds: string | number | undefined): number | undefined {
  const ms = Number(seconds || NaN) * 1000;
  return Number.isFinite(ms) ? ms : undefined;
}

function digits(phone: string): string {
  return phone.replace(/\D/g, "");
}

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    const record = <T>(field: T | undefined): T | Record<string, never> => (field && typeof field === "object" ? field : {});
    return { reactions: record(value.reactions), phones: record(value.phones) } as State;
  } catch {
    return { reactions: {}, phones: {} };
  }
}

