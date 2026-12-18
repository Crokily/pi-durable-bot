// The interface between the gateway core and the channel adapters.
// Only the five common words: channel, place, thread, message, person. No platform concepts.
import { Schema } from "effect";

/**
 * An opaque string that points to a place, a thread, a message or a person. It includes the channel account.
 * Only the adapter that made it parses it. Everyone else copies it.
 */
export type Address = string;

/**
 * A channel, a DM or a group chat. "dm" is a one-to-one direct message; a DM with more people is a "group". A "forum" is
 * a place whose main view is a list of threads (posts or topics), such as a Discord forum, a Telegram group with topics
 * or a Feishu topic group.
 */
export const PlaceKind = Schema.Literals(["channel", "dm", "group", "forum"]);
export type PlaceKind = typeof PlaceKind.Type;

export const PlaceInfo = Schema.Struct({
  address: Schema.String,
  name: Schema.optional(Schema.String),
  kind: PlaceKind,
  /** What the place is for, as the platform shows it (a channel's description or topic); empty when the adapter looked and it has none. */
  description: Schema.optional(Schema.String),
});
export type PlaceInfo = typeof PlaceInfo.Type;

export const PersonInfo = Schema.Struct({
  address: Schema.String,
  name: Schema.optional(Schema.String),
  realName: Schema.optional(Schema.String),
  /** A bot or an app, as the platform marks it; absent when the platform does not say. */
  bot: Schema.optional(Schema.Boolean),
});
export type PersonInfo = typeof PersonInfo.Type;

export const FileInfo = Schema.Struct({
  name: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  /** In bytes, when the platform says. */
  size: Schema.optional(Schema.Finite),
});
export type FileInfo = typeof FileInfo.Type;

/** A link preview, as the app shows it under a message. */
export const PreviewInfo = Schema.Struct({
  site: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
});
export type PreviewInfo = typeof PreviewInfo.Type;

/**
 * One thing that happened in a channel, in common words. The adapter makes these from the raw events it stored, and
 * the gateway checks them against this schema before it logs them.
 * kind: "message", "edit", "delete", "reaction_added", "reaction_removed", "join", "leave", "update" (a change to a message that
 * is not its text), "system" (a notice from the platform, such as a pin; its text says what happened), "interaction" (someone
 * used a button or a menu; its text says which), "form" (someone submitted a form of the bot's, or one did not open; its
 * text gives the values or the error), "form_opened" (a button opened a stored form; only logged, as its submission comes
 * as a "form"), or another plain word.
 */
export const Happening = Schema.Struct({
  kind: Schema.NonEmptyString,
  /** Unix ms. */
  at: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 })),
  place: Schema.optional(PlaceInfo),
  /**
   * The place's name as this message gives it, where the platform names a conversation by its messages (an email's
   * subject). It is the message's words, so the log keeps it only when it keeps the message's text.
   */
  placeName: Schema.optional(Schema.String),
  /** The thread the message is in. */
  thread: Schema.optional(Schema.String),
  /** The thread's name, for a thread that has one of its own (a Discord thread, a Telegram topic). */
  threadName: Schema.optional(Schema.String),
  /** The first message of the thread, when the adapter knows it. */
  threadRoot: Schema.optional(Schema.String),
  /** The message this is, or is about. */
  message: Schema.optional(Schema.String),
  /** The message this one answers, where the platform marks it (a reply that shows what it answers). */
  replyTo: Schema.optional(Schema.String),
  /**
   * The line the app draws above a reply, as the reply itself carries it: the answered message's author and text, or
   * only the part it quotes (part). For a reply whose answered message the log may not have; deleted: the platform says
   * the answered message is gone.
   */
  quote: Schema.optional(
    Schema.Struct({
      author: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      deleted: Schema.optional(Schema.Boolean),
      /** The text is the part the reply quotes, which the author chose: it stays as it is when the message is edited. */
      part: Schema.optional(Schema.Boolean),
    }),
  ),
  /** A message in a thread that the place shows too (Slack's "Also send to channel"). */
  alsoInPlace: Schema.optional(Schema.Boolean),
  /** A forwarded message: where it comes from as the app shows it, or "" when the app shows only that it was forwarded. */
  forwardedFrom: Schema.optional(Schema.String),
  /** Link previews the app shows under the message. */
  previews: Schema.optional(Schema.Array(PreviewInfo)),
  /** For an edit: the platform explicitly brought a deleted message back. */
  restored: Schema.optional(Schema.Boolean),
  /** For a delete: the line the platform shows everyone in the message's place, such as Feishu's "Ann recalled a message". */
  placeholder: Schema.optional(Schema.String),
  /** Who did it. */
  person: Schema.optional(PersonInfo),
  /** Done by this channel account itself. */
  fromMe: Schema.Boolean,
  mentionsMe: Schema.optional(Schema.Boolean),
  /** Message text for "message" and "edit"; the emoji for reactions. */
  text: Schema.optional(Schema.String),
  /** People mentioned in the text. */
  mentions: Schema.optional(Schema.Array(Schema.String)),
  /** The message's files. On an edit or an update: absent when the platform did not say, empty when it has none now. */
  files: Schema.optional(Schema.Array(FileInfo)),
  /** Set on messages this bot sent through the outbox. */
  sendId: Schema.optional(Schema.String),
  /** The platform data this happening comes from. Kept in the log next to the common fields. */
  raw: Schema.optional(Schema.Unknown),
  /**
   * When raw holds a copy of another person's message, such as the one a reply answers: who wrote it (absent when the
   * platform does not say, or when the copies are of more than one person), and raw with the copies cut to their ID,
   * author and time. On a channel with wakeFrom, the log keeps this raw instead when that person, the place and the
   * thread are all not on the list. The bot's own messages need no cut. See nestedOf.
   */
  nested: Schema.optional(Schema.Struct({ person: Schema.optional(Schema.String), raw: Schema.Unknown })),
});
export type Happening = typeof Happening.Type;

/**
 * A happening's nested field, from the authors of the copies of other people's messages that its raw data holds
 * (undefined for one the platform does not name) and that raw data with them cut: none without copies, and a person
 * only when they are all by one person.
 */
export function nestedOf(authors: readonly (Address | undefined)[], raw: unknown): { nested?: NonNullable<Happening["nested"]> } {
  if (authors.length === 0) return {};
  const [first] = authors;
  return { nested: { ...(first !== undefined && authors.every((author) => author === first) ? { person: first } : {}), raw } };
}

/**
 * What a form opened for: the button that opened it, as common words. The adapter keeps it under an ID of its own, so
 * the form's submission, which on some platforms carries only that ID, gets its place and message back.
 */
export interface FormOpening {
  /** The form's name, as pots form add stored it. */
  readonly form: string;
  /** What followed form:<name>: in the button's ID. */
  readonly extra?: string;
  readonly place?: Address;
  readonly thread?: Address;
  /** The message with the button. */
  readonly message?: Address;
  /** Who clicked. */
  readonly person?: Address;
  /** What the adapter needs back with the submission, in its platform's terms. */
  readonly data?: unknown;
}

/** The addresses a single-use press comes with, before the adapter looks up names or other details. */
export interface ButtonPress {
  readonly message: Address;
  readonly place: Address;
  readonly thread?: Address;
  readonly person?: Address;
}

/** What the gateway gives an adapter. */
export interface ChannelSink {
  /**
   * Store a raw event before it is acknowledged. Resolves once it is in the inbox. A known event ID is dropped.
   * Messages found by backfill go through here too. For a press on a single-use button, give its addresses as `once`:
   * only the first press allowed by wakeFrom returns "first" and can wake the bot. The others are logged too.
   */
  receive(eventId: string, raw: unknown, once?: ButtonPress): Promise<"first" | void>;
  /** The newest logged message in a place, for backfill. */
  newestMessage(place: Address): Promise<Address | undefined>;
  /**
   * The platform's data that the log keeps of a message and of the messages in the thread it starts, newest first, at
   * most 10: for what an adapter knew of them before a restart. With "own", only that message, if the bot's own:
   * for a button press that names the message but comes without its contents.
   */
  logged(message: Address, only?: "own"): Promise<unknown[]>;
  /** The thread the log has a message in, whichever of its copies said so; undefined when none, or the log lacks it. */
  threadOf?(message: Address): Promise<Address | undefined>;
  /** The name the log has for a thread, if any. */
  threadName?(thread: Address): Promise<string | undefined>;
  /** Threads the log knows in a place. */
  threads(place: Address): Promise<Address[]>;
  /** The places of this channel account that the log knows, for backfill on platforms that cannot list them all (DMs). */
  places(): Promise<Address[]>;
  /** When the gateway last ran, in Unix ms. Undefined on the first start. */
  lastAlive(): number | undefined;
  /** The form stored with pots form add under this name, as the bot gave it: a JSON object, which the adapter checks. */
  form(name: string): Promise<Record<string, unknown> | undefined>;
  /** Keep what a form opened for, under an ID the adapter made, before the form opens. The same ID again replaces it. */
  formOpened(id: string, opening: FormOpening): Promise<void>;
  /** What a form opened for, by the adapter's ID, also after a restart; undefined when unknown. */
  formOpening(id: string): Promise<FormOpening | undefined>;
  /**
   * The bot is about to post a message in this place, by a send or a platform call: called once the destination is
   * known, right before the post. It resolves when the post may go (at most a few seconds); it never fails.
   */
  sending(place: Address): Promise<void>;
  log(message: string, data?: Record<string, unknown>): void;
}

export interface SentMessage {
  readonly message: Address;
  /** The place the message is in. */
  readonly place: Address;
  /** Platform data of the sent message, stored as an inbox event so the log gets it. */
  readonly raw: unknown;
}

/**
 * Pots' own automatic line, sent for the bot while its model cannot answer (stuck, ended, unchecked): it answers the
 * message people waited on. A channel posts it in the place as any send; one where an answer names its own recipients
 * (email) makes an automatic reply to that message.
 */
export interface AutomaticLine {
  readonly answering: Address;
}

/** One channel account. Only translation: receive, backfill, send, react, direct platform calls, find a sent message. */
export interface ChannelAdapter {
  /** The channel account ID, for example "slack". Addresses of this account start with it. */
  readonly id: string;
  /** This account's own person address, once started. */
  readonly me: PersonInfo | undefined;
  /** Connect and deliver events to the sink. */
  start(sink: ChannelSink): Promise<void>;
  /** Store what was missed while the gateway was down, as events through the sink. */
  backfill(sink: ChannelSink): Promise<void>;
  stop(): Promise<void>;
  /** True when this adapter made the address. */
  owns(address: Address): boolean;
  /** The place a place, thread or message address is in. Undefined for a person. */
  placeOf(address: Address): Address | undefined;
  /** Turn a stored raw event into happenings. receivedAt: when the gateway received and stored it, in Unix ms. */
  translate(raw: unknown, receivedAt?: number): Promise<Happening[]>;
  /** Send text to a place, thread, message (reply in its thread) or person (DM), with the send ID attached. */
  send(to: Address, text: string, sendId: string, line?: AutomaticLine): Promise<SentMessage>;
  /**
   * Why the platform would not take this text, such as a length over its limit, or this send, or undefined when it
   * would. The outbox asks before it records a new send, so a send that cannot go out fails at once and the bot can
   * change it.
   */
  checkText?(to: Address, text: string, line?: AutomaticLine): string | undefined | Promise<string | undefined>;
  /** Look for a message with this send ID, sent to `to` after `since`. */
  findSent(to: Address, sendId: string, since: number): Promise<SentMessage | undefined>;
  react(message: Address, emoji: string, remove: boolean): Promise<void>;
  /** Call a platform API method directly. The token stays in the adapter. */
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  /**
   * The content of a file of a message, for platforms where getting it needs the adapter (a token, for example). The
   * gateway saves it. Without this method the gateway does not download files, and the wake gives their URL.
   */
  fetchFile?(file: FileInfo, signal: AbortSignal): Promise<Uint8Array | AsyncIterable<Uint8Array>>;
  /** How people on this platform see that the bot works, as a chat app shows a person typing. Without it, they see nothing. */
  readonly working?: WorkingSign;
}

/**
 * The platform's sign that the bot works. The gateway shows it again every `every` ms while the bot works, and stops it
 * when the bot sends there, its run ends or 10 minutes pass.
 */
export interface WorkingSign {
  /** How often to show it again, in ms, so it does not fade while the bot works. */
  readonly every: number;
  /**
   * Show the sign where `at` is: the message that woke the bot, the thread it is in, or the place. A failure (no
   * permission, a rate limit) stops the sign there until the next message that wakes the bot. `signal` aborts once
   * the sign stops there: a show that first had to look something up then shows nothing.
   */
  show(at: Address, signal?: AbortSignal): Promise<void>;
  /** Take the sign away at once. Without it, the sign fades by itself. */
  stop?(at: Address): Promise<void>;
}

/** What a channel module exports: a factory from the channel's entry in bot.json. */
export interface ChannelModule {
  /** Validate local options without creating an adapter, touching its live state, or contacting the platform. */
  validateChannel?(config: ChannelConfig): void;
  createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter | Promise<ChannelAdapter>;
}

export interface ChannelConfig {
  readonly id: string;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface ChannelEnv {
  /** The bot's folder. */
  readonly botDir: string;
  /** The bot's name, for adapters that need one. */
  readonly botName: string;
  /** The page server, for channels whose platform sends them requests. Undefined where there is none. */
  readonly http?: ChannelHttp;
  log(message: string, data?: Record<string, unknown>): void;
}

/** A request from a platform, as the page server read it. */
export interface ChannelRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Buffer;
  /** The path and the query, as the platform sent them. A webhook that verifies itself with a GET reads its query here. */
  readonly url: string;
}

/** The answer to a ChannelRequest: a JSON body, a plain text one, or none. */
export interface ChannelResponse {
  readonly status: number;
  readonly body?: unknown;
  /** A plain text answer, for a platform that expects one, such as a webhook's challenge. */
  readonly text?: string;
}

/**
 * The page server, as a channel uses it: one path of its own, which people's platforms reach at the page server's
 * public address.
 */
export interface ChannelHttp {
  /** Serve requests to this channel's path with handler, until close. Gives the path, such as /channel/<bot>/<channel>. */
  serve(handler: (request: ChannelRequest) => Promise<ChannelResponse>): { readonly path: string; close(): void };
  /** settings.json's publicUrl, if one is set. */
  publicUrl(): string | undefined;
}
