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
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";

// The WhatsApp channel, through Meta's WhatsApp Business Cloud API.
//
// Addresses (only this file parses them):
//   place    <id>:#<phone number ID>/<user>              whatsapp:#1234567890/US.13491208655302741918
//   message  <id>:#<phone number ID>/<user>/<wamid>      whatsapp:#1234567890/US.13491208655302741918/wamid.HBgM…
//   person   <id>:@<user>                                whatsapp:@US.13491208655302741918
//
// <user> is the person's business-scoped user ID (BSUID): a country code, a dot and up to 128 letters and digits. Every
// webhook has carried it since April 2026, also for a person who hides their phone number behind a username. Only
// where WhatsApp gives no BSUID is <user> the phone number (wa_id, digits). A person who changes their phone number
// gets a new BSUID, so a new DM. A message goes to the person's phone number in "to" when a webhook showed it with
// their BSUID, and to the BSUID in "recipient" otherwise: WhatsApp takes "to" first, and a test number's list of
// recipients holds phone numbers only.
//
// WhatsApp has no channels or groups here: every conversation is one person's DM with a business number, so a place
// is the DM of one person and a "thread" does not exist. A reply quotes a message (replyTo), and the bot's answers go to
// the same place, from the number the person wrote to: a Meta app can have several numbers, and its webhook brings
// the messages of each one that has no callback of its own.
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
/** How long one Graph API request may take in all. */
const REQUEST_MS = 30_000;
/** How long WhatsApp shows the typing indicator, in ms. */
const TYPING_MS = 25_000;
/** The hosts WhatsApp gives media URLs on; the token goes to these, over HTTPS, and the Graph API's own host, nowhere else. */
const MEDIA_HOSTS = [/^([a-z0-9-]+\.)*fbcdn\.net$/i, /^([a-z0-9-]+\.)*fbsbx\.com$/i];
/** A business-scoped user ID, or a parent one (with ENT): US.13491208655302741918, US.ENT.11815799212886844830. */
const BSUID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;
/** How many messages' reactions the state file keeps, the newest. */
const KEPT_REACTIONS = 1000;
/** How many people's phone numbers the state file keeps, the newest. */
const KEPT_PHONES = 5000;

/** The raw payload of a webhook delivery, as much of it as this channel reads. */
interface WaMessage {
  id: string;
  /** The person's phone number; WhatsApp leaves it out for a person with a username it may not show. */
  from?: string;
  /** The person's BSUID. */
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
    /** A WhatsApp Flow the person completed: its answers, as a JSON text. */
    nfm_reply?: { name?: string; body?: string; response_json?: string };
  };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
  /** A notice, such as a changed number: the person's new phone number and BSUID, and the BSUID they had before. */
  system?: { body?: string; type?: string; wa_id?: string; user_id?: string; previous_user_id?: string };
}

/** Only message kinds whose contents the adapter recognizes are kept as received. */
function knownMessage(message: WaMessage): boolean {
  switch (message.type) {
    case "text":
    case "system":
      return true;
    case "reaction":
      return Boolean(message.reaction?.message_id);
    case "location":
      return Boolean(message.location);
    case "button":
      return Boolean(message.button);
    case "interactive":
      return Boolean(message.interactive?.button_reply ?? message.interactive?.list_reply ?? message.interactive?.nfm_reply);
    case "contacts":
      return Boolean(message.contacts);
    case "image":
    case "video":
    case "audio":
    case "document":
    case "sticker":
      return Boolean(message[message.type]?.id);
    default:
      return false;
  }
}

/** A delivery status of a message the bot sent. */
interface WaStatus {
  id: string;
  status: string;
  timestamp: string;
  /** The phone number the message went to; absent for one sent to a BSUID when WhatsApp may not show the number. */
  recipient_id?: string;
  /** The BSUID; absent in a failed status of a message sent to a phone number. */
  recipient_user_id?: string;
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

interface WaWebhook {
  entry?: {
    id?: string;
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

/** What this channel stores for a message, a status, or another webhook event. */
type Raw =
  | { message: WaMessage; contact?: WaContact; phoneNumberId: string }
  | { status: WaStatus; phoneNumberId: string }
  | { other: string }
  | { sent: { id: string; to: string; text: string; at: number; replyTo?: string }; sendId?: string };

/** The parts of an address this file made: the business number's ID, and the person's BSUID or phone number. */
type Parsed = { kind: "place"; phone: string; user: string } | { kind: "message"; phone: string; user: string; message: string } | { kind: "person"; user: string };

/** What the channel keeps in its state file. */
interface State {
  /**
   * The person's reaction on each message, by the message's address, the newest last: its emoji ("" once taken away),
   * the reaction's wamid and time, and the emoji it replaced. WhatsApp sends no removal when a person replaces an emoji.
   */
  reactions: Record<Address, { id: string; emoji: string; replaced: string; at: number }>;
  /** Each person's phone number by their BSUID, the newest last, as a webhook showed both together. */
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

/**
 * apiUrl and apiVersion: the Graph API. Only tests give another URL, a fake server; the shapes of the calls are Meta's.
 */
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
  /** Aborted by stop: requests under way end. */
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
  /** The other numbers of the same Meta app whose messages came here, told once each in the gateway's output. */
  readonly #others = new Set<string>();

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
    this.#stopping.abort();
  }

  /** WhatsApp keeps no history the bot can read; a delivery that found nobody waiting is sent again by Meta. */
  async backfill(_sink: ChannelSink): Promise<void> {}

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
      // A wamid is base64 and may hold a "/": everything after the second one is the message.
      const [, phone, user, message] = /^#(\d+)\/([^/]+)(?:\/(.+))?$/.exec(rest) ?? [];
      if (!phone || !user) throw new Error(`not a ${this.id} address: ${address}`);
      return message === undefined ? { kind: "place", phone, user } : { kind: "message", phone, user, message };
    }
    throw new Error(`not a ${this.id} address: ${address}`);
  }

  async translate(raw: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    if (!raw || typeof raw !== "object") return [];
    if ("other" in raw && typeof raw.other === "string") {
      return [{ kind: "other", platformEvent: raw.other, at: receivedAt, fromMe: false }];
    }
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
      const { status, phoneNumberId } = raw as Extract<Raw, { status: WaStatus }>;
      const time = Number(status.timestamp) * 1000;
      const at = Number.isFinite(time) && time > 0 && time <= 8.64e15 ? time : receivedAt;
      // A status of a message sent to a phone number can give the phone number only.
      const user = status.recipient_user_id || this.#userOf(status.recipient_id) || status.recipient_id;
      const target = user ? {
        place: { address: this.place(phoneNumberId, user), kind: "dm" as const },
        message: this.message(phoneNumberId, user, status.id),
      } : {};
      if (status.status === "sent" || status.status === "delivered" || status.status === "read") {
        return [{
          kind: "receipt",
          receiptStatus: status.status,
          at,
          ...target,
          ...(user ? { person: { address: this.person(user) } } : {}),
          fromMe: false,
        }];
      }
      if (status.status !== "failed") {
        return [{ kind: "other", platformEvent: `messages.statuses.${status.status}`, at, ...target, fromMe: false }];
      }
      const reasons = (status.errors ?? []).map(describe).join("; ");
      return [
        {
          kind: "system",
          at,
          ...target,
          fromMe: false,
          text: `WhatsApp did not deliver this message${reasons ? `: ${reasons}` : ""}`,
          raw: status,
        },
      ];
    }
    const { message, contact, phoneNumberId } = raw as Extract<Raw, { message: WaMessage }>;
    const system = message.type === "system" ? message.system : undefined;
    // A changed number gives the person a new BSUID: the notice goes to the DM they had, and says where they are now.
    const user = system?.previous_user_id || message.from_user_id || contact?.user_id || system?.user_id || message.from || contact?.wa_id;
    const at = Number(message.timestamp) * 1000;
    if (!knownMessage(message) || !user || !Number.isFinite(at) || at <= 0 || at > 8.64e15) {
      const platformEvent = message.type === "interactive" && message.interactive?.type ? `interactive.${message.interactive.type}` : message.type;
      return [{
        kind: "other",
        platformEvent,
        at: Number.isFinite(at) && at > 0 && at <= 8.64e15 ? at : receivedAt,
        ...(user ? {
          place: { address: this.place(phoneNumberId, user), kind: "dm" as const },
          person: { address: this.person(user) },
          message: this.message(phoneNumberId, user, message.id),
        } : {}),
        fromMe: false,
      }];
    }
    if (!system) this.#learnPhone(message.from_user_id || contact?.user_id, message.from || contact?.wa_id);
    const shown = contact?.profile?.name;
    const handle = contact?.profile?.username;
    const name = handle ?? shown;
    const place: PlaceInfo = { address: this.place(phoneNumberId, user), kind: "dm", ...(shown ?? handle ? { name: shown ?? handle } : {}) };
    const person: PersonInfo = { address: this.person(user), ...(name ? { name } : {}), ...(shown && shown !== name ? { realName: shown } : {}) };
    const replyTo = message.context?.id ? this.message(phoneNumberId, user, message.context.id) : undefined;
    const base = { at, place, fromMe: false, person, ...(replyTo ? { replyTo } : {}), raw };

    if (message.type === "reaction" && message.reaction) {
      const emoji = message.reaction.emoji ?? "";
      const reacted = message.reaction.message_id;
      if (!reacted) return [];
      const address = this.message(phoneNumberId, user, reacted);
      const previous = this.#reacted(address, message.id, emoji, at);
      // A reaction older than the one kept, which Meta delivered late: the newer one replaced it already.
      if (previous === undefined) return [];
      const happenings: Happening[] = [];
      // WhatsApp keeps one reaction per person and message: a new emoji replaces the old one and the webhook sends no
      // removal for it, and an empty emoji takes it away. The log keeps one reaction per emoji, so the old one is taken
      // away here, as a removal its reducer can match.
      if (previous && previous !== emoji) happenings.push({ ...base, kind: "reaction_removed", message: address, text: previous });
      if (emoji) happenings.push({ ...base, kind: "reaction_added", message: address, text: emoji });
      else if (!previous) happenings.push({ ...base, kind: "reaction_removed", message: address, text: "" });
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
    // A press is about the message with the buttons, which it quotes, as on the other platforms; its label and its ID.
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
    const media = message.type === "image" || message.type === "video" || message.type === "audio" || message.type === "document" || message.type === "sticker" ? message[message.type] : undefined;
    if (media?.id) {
      const type = media.mime_type ?? (message.type === "sticker" ? "image/webp" : undefined);
      const file: FileInfo = { url: `${this.id}-file:${media.id}`, ...(type ? { type } : {}), ...(media.filename ? { name: media.filename } : {}) };
      return [{ ...base, kind: "message", message: this.message(phoneNumberId, user, message.id), ...(media.caption ? { text: media.caption } : {}), files: [file] }];
    }
    return [{ ...base, kind: "message", message: this.message(phoneNumberId, user, message.id), text: message.text?.body || "[text message]" }];
  }

  /**
   * Keep a person's reaction on a message, and give the emoji it replaced ("" for none, or none known). The same
   * reaction translated again, after a crash, gives what it replaced the first time; one older than the reaction kept
   * gives undefined. The state file is written before the reaction is logged, so a restart knows it.
   */
  #reacted(message: Address, id: string, emoji: string, at: number): string | undefined {
    const known = this.#state.reactions[message];
    if (known?.id === id) return known.replaced;
    if (known && known.at > at) return undefined;
    const replaced = known?.emoji ?? "";
    const reactions = { ...this.#state.reactions };
    delete reactions[message];
    reactions[message] = { id, emoji, replaced, at };
    const keys = Object.keys(reactions);
    for (const key of keys.slice(0, Math.max(0, keys.length - KEPT_REACTIONS))) delete reactions[key];
    this.#save({ ...this.#state, reactions });
    return replaced;
  }

  /** Keep a person's phone number with their BSUID, when a webhook gave both. */
  #learnPhone(user: string | undefined, phone: string | undefined): void {
    if (!user || !phone || !BSUID.test(user) || this.#state.phones[user] === phone) return;
    const phones = { ...this.#state.phones };
    delete phones[user];
    phones[user] = phone;
    const keys = Object.keys(phones);
    for (const key of keys.slice(0, Math.max(0, keys.length - KEPT_PHONES))) delete phones[key];
    this.#save({ ...this.#state, phones });
  }

  /** The BSUID of the person with this phone number, when a webhook showed both. */
  #userOf(phone: string | undefined): string | undefined {
    if (!phone) return undefined;
    const number = digits(phone);
    return Object.entries(this.#state.phones).findLast(([, known]) => known === number)?.[0];
  }

  /** Who a message goes to, in the Graph API's fields: the phone number in "to" when it is known, and the BSUID. */
  #recipient(user: string): { to?: string; recipient?: string } {
    if (!BSUID.test(user)) return { to: user };
    const phone = this.#state.phones[user];
    return { ...(phone ? { to: phone } : {}), recipient: user };
  }

  /** The state, in memory and in the state file; a file that cannot be written is told, and the memory still holds. */
  #save(state: State): void {
    this.#state = state;
    try {
      writeState(this.#stateFile, state);
    } catch (error) {
      this.#sink?.log("whatsapp state not written", { file: this.#stateFile, error: String(error) });
    }
  }

  /** Why WhatsApp would refuse this text, before the outbox records the send: over 4096 characters it is refused, never cut. */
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
    const answer = await this.#graph<{ messages?: { id?: string }[] }>(`/${phone}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      ...this.#recipient(parsed.user),
      ...(reply ? { context: { message_id: reply } } : {}),
      type: "text",
      text: { preview_url: false, body: this.#outgoing(text) },
    });
    const id = answer.messages?.[0]?.id;
    if (!id) throw new Error("WhatsApp did not give the sent message an ID");
    const address = this.message(phone, parsed.user, id);
    // The outbox stores this raw as the bot's own message, under the send ID it gave.
    const sent = { id, to: address, text, at: Date.now(), ...(reply ? { replyTo: to } : {}) };
    return { message: address, place: this.place(phone, parsed.user), raw: { sent, sendId } satisfies Raw };
  }

  /**
   * The number to write to a person from, when given the person and not their DM: this channel's own number when they
   * have a DM with it or none, else the one other number of the Meta app they wrote to. WhatsApp's 24-hour window is
   * per number.
   */
  async #numberOf(user: string): Promise<string> {
    const numbers = new Set<string>();
    for (const address of (await this.#sink?.places().catch(() => [])) ?? []) {
      const parsed = this.owns(address) ? this.#parse(address) : undefined;
      if (parsed?.kind === "place" && parsed.user === user) numbers.add(parsed.phone);
    }
    const [only] = numbers;
    return numbers.size === 1 && only ? only : this.#phoneNumberId!;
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
      ...this.#recipient(parsed.user),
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
    const phone = /^\/(\d+)\/messages$/.exec(path.split("?")[0]!)?.[1];
    // The person, as a place names them: the BSUID of the phone number in "to" when it is known, the phone number as
    // digits, or the BSUID in "recipient". WhatsApp takes "to" when both are given.
    const named = [params.to, params.recipient].find((value): value is string => typeof value === "string" && /^[^/]+$/.test(value));
    const phoneLike = named && !BSUID.test(named) && /^\+?[\d\s().-]+$/.test(named) ? digits(named) : undefined;
    const to = phoneLike ? (this.#userOf(phoneLike) ?? phoneLike) : named;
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
    // Stop ends the download too; the file host has REQUEST_MS to begin its answer, and the content then takes as long
    // as it takes.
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
        if (change.field !== "messages") {
          if (change.field) {
            // Do not keep the payload of an unfamiliar subscription, but retain retry identity.
            const fingerprint = createHash("sha256").update(JSON.stringify([entry.id, change])).digest("hex");
            await this.#sink?.receive(`wa-other:${fingerprint}`, { other: change.field } satisfies Raw);
          }
          continue;
        }
        const phoneNumberId = change.value?.metadata?.phone_number_id ?? this.#phoneNumberId!;
        // A Meta app may have several numbers, and its callback gets the messages of each one that has no callback of
        // its own. They are kept, and answered from the number they came to, which their address holds: Meta sends them
        // nowhere else.
        if (phoneNumberId !== this.#phoneNumberId && !this.#others.has(phoneNumberId)) {
          this.#others.add(phoneNumberId);
          this.#sink?.log("whatsapp messages for another number of the Meta app come here too; give that number a callback of its own for another bot", { phoneNumberId });
        }
        // Stored before the answer: Meta sends the event again when it does not get a 200, for up to 7 days.
        const contacts = change.value?.contacts ?? [];
        for (const message of change.value?.messages ?? []) {
          const contact =
            contacts.find((item) => (message.from_user_id && item.user_id === message.from_user_id) || (message.from && item.wa_id === message.from)) ??
            // Meta lists the senders; a lone contact for a lone message is its sender, whatever it names.
            (contacts.length === 1 && change.value?.messages?.length === 1 ? contacts[0] : undefined);
          const who = message.from_user_id || message.from || contact?.user_id || contact?.wa_id ||
            (message.type === "system" && (message.system?.previous_user_id || message.system?.user_id || message.system?.wa_id));
          const at = Number(message.timestamp) * 1000;
          const known = knownMessage(message) && who && Number.isFinite(at) && at > 0 && at <= 8.64e15;
          const kept = known ? message : {
            id: message.id,
            timestamp: message.timestamp,
            type: message.type,
            from: message.from,
            from_user_id: message.from_user_id,
            ...(message.interactive?.type ? { interactive: { type: message.interactive.type } } : {}),
          };
          const identity = known ? contact : contact && { wa_id: contact.wa_id, user_id: contact.user_id };
          await this.#sink?.receive(`wa:${message.id}`, { message: kept, ...(identity ? { contact: identity } : {}), phoneNumberId } satisfies Raw);
        }
        // The same wamid appears in sent, delivered and read. The inbox drops a retry of each transition, not the
        // next status of the same message. Keep the failure key, so upgrading does not replay a known error.
        for (const status of change.value?.statuses ?? []) {
          if (status.status === "failed") {
            await this.#sink?.receive(`wa-failed:${status.id}`, { status, phoneNumberId } satisfies Raw);
          } else {
            const key = JSON.stringify([phoneNumberId, status.id, status.status, status.timestamp]);
            const { id, status: value, timestamp, recipient_id, recipient_user_id } = status;
            await this.#sink?.receive(`wa-status:${key}`, { status: { id, status: value, timestamp, recipient_id, recipient_user_id }, phoneNumberId } satisfies Raw);
          }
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
   * bold line. WhatsApp shows lists and quotes as Markdown writes them, and no tables or headings.
   */
  #outgoing(markdown: string): string {
    // A fenced block is code: what is inside it is written to the person as it is, never read as Markdown.
    return markdown
      .split(/(```[\s\S]*?```)/g)
      .map((part, index) =>
        index % 2 === 1
          ? part
          : part
              // *italic* first, as WhatsApp would show it bold; a bullet ("* ") and arithmetic ("2 * 3") are not italic.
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

  /** A Graph API call: JSON in, JSON out, with Meta's error as the message, code and details, never the token. */
  /**
   * One Graph API request, with REQUEST_MS in all; stop ends it. A POST that got no answer is not sent again: its error
   * says it may have gone through.
   */
  async #graph<T>(path: string, body: Record<string, unknown> | undefined, method: "GET" | "POST" = "POST", signal?: AbortSignal): Promise<T> {
    if (!this.#token) throw new Error(`channel ${this.id} is not started`);
    const timeout = AbortSignal.timeout(this.#requestMs);
    const stopping = this.#stopping.signal;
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
      if (signal?.aborted || !(timeout.aborted || stopping.aborted)) throw error;
      const why = timeout.aborted ? `WhatsApp did not answer within ${Math.ceil(this.#requestMs / 1000)} s` : `channel ${this.id} stopped`;
      throw new Error(method === "POST" ? `${why}; it may have gone through (a message may have been sent), so it was not sent again` : why, { cause: error });
    }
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

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    const record = <T>(field: T | undefined): T | Record<string, never> => (field && typeof field === "object" ? field : {});
    return { reactions: record(value.reactions), phones: record(value.phones) } as State;
  } catch {
    return { reactions: {}, phones: {} };
  }
}

