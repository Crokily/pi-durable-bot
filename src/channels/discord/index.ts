import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { DiscordFormatConverter } from "@chat-adapter/discord";
import { convertEmojiPlaceholders, defaultEmojiResolver } from "chat";
import { Client, DiscordAPIError, Events, GatewayIntentBits, HTTPError, MessageType, REST, type RequestMethod } from "discord.js";
import type {
  Address,
  ButtonPress,
  ChannelAdapter,
  ChannelConfig,
  ChannelEnv,
  ChannelSink,
  FileInfo,
  Happening,
  PersonInfo,
  PlaceInfo,
  PreviewInfo,
  SentMessage,
  WorkingSign,
} from "../../core/channel.ts";
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";
import { noForm, onceId, parseFormId } from "../../core/forms.ts";
import { linkBareUrls } from "../markdown.ts";

// Addresses (only this file parses them):
//   place               <id>:#<channel ID>                              discord:#1100  (a server channel or a DM)
//   message             <id>:#<channel ID>/<message ID>                 discord:#1100/1200
//   message in a thread <id>:#<channel ID>/<thread ID>/<message ID>     discord:#1100/1300/1400
//   person              <id>:@<user ID>                                 discord:@1500
// A thread is the address of its first message: <id>:#<channel ID>/<thread ID>. A thread started from a message has
// that message's ID, and the first message of a forum post has the post's ID, so both have this address. The place of
// a message in a thread is the channel the thread is in. A thread with no first message of its own (a private thread, or
// one started without a message) has an address of the same form, but no message has it, so the wake shows no thread
// start there.

/**
 * What the inbox stores for this channel. `at` is when the gateway event came, for events that carry no time. `parent`
 * is set when the event's channel is a thread: the channel the thread is in, known when the event came, so the event
 * gets the same addresses also when the thread cannot be looked up later. A click on a form: button has what became of
 * the form (`form`). form-failed: a form that Discord did not open, with its answer.
 */
type Raw =
  | { source: "gateway"; at: number; t: string; d: any; parent?: string; form?: FormClick }
  | { source: "history"; message: ApiMessage; parent?: string }
  | { source: "sent"; sendId: string; message: ApiMessage; parent?: string }
  | { source: "form-failed"; at: number; d: any; parent?: string; form: FormClick; error: string };

/**
 * A click on a component whose custom_id is form:<name> or form:<name>:<extra>, and what became of the form: the form
 * to open (its data, with the click's custom_id as its own, so the submission carries it back), or why none opens.
 */
interface FormClick {
  name: string;
  extra?: string;
  /** Only until the click is answered; not stored. */
  modal?: Record<string, unknown>;
  opened?: boolean;
  missing?: string;
}

/** An address taken apart: a place (channel), a message in it or in one of its threads, or a person. */
type Parsed = { channel: string; thread?: string; message?: string } | { user: string };

interface ApiUser {
  id: string;
  /** Set, to true, only for a bot or an app. */
  bot?: boolean;
  username?: string;
  global_name?: string | null;
  member?: { nick?: string | null };
}

interface ApiAttachment {
  filename?: string;
  content_type?: string;
  size?: number;
  url?: string;
}

interface ApiMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  /** Sent only in gateway events. */
  channel_type?: number;
  type?: number;
  content?: string;
  timestamp?: string;
  edited_timestamp?: string | null;
  author?: ApiUser;
  mentions?: ApiUser[];
  mention_roles?: string[];
  attachments?: ApiAttachment[];
  embeds?: { type?: string; title?: string; description?: string; url?: string; provider?: { name?: string }; fields?: { name: string; value: string }[] }[];
  /** On a pin's system message: the message that was pinned. On a reply: the message it answers. type 1: a forward. */
  message_reference?: { message_id?: string; type?: number };
  /** In a server, on gateway events: the author as a member, with the nickname people there see. */
  member?: { nick?: string | null };
  message_snapshots?: { message: { content?: string; attachments?: ApiAttachment[] } }[];
  /** On a reply: the message it answers, whole; null when it was deleted. */
  referenced_message?: ApiMessage | null;
}

interface ApiChannel {
  id: string;
  type: number;
  name?: string | null;
  guild_id?: string;
  parent_id?: string | null;
  owner_id?: string;
  /** A server channel's topic, which Discord shows under its name. */
  topic?: string | null;
  recipients?: ApiUser[];
  last_message_id?: string | null;
  thread_metadata?: { archive_timestamp?: string; archived?: boolean };
}

interface GuildInfo {
  name?: string;
  /** Role ID to name. */
  roles: Map<string, string>;
  /** The roles this bot has. */
  mine: Set<string>;
}

// Channel types (https://discord.com/developers/docs/resources/channel#channel-object-channel-types).
const DM = 1;
const GROUP_DM = 3;
/** Server channels with their own messages: text, voice, announcement and stage channels. */
const TEXT = new Set([0, 2, 5, 13]);
const THREADS = new Set([10, 11, 12]);
/** Channels that can have threads: text, announcement, forum and media channels. */
const THREAD_PARENTS = new Set([0, 5, 15, 16]);
/** message_reference.type of a forwarded message. */
const FORWARD = 1;
/** Forum and media channels: their posts are threads, and a post's first message is in the thread. */
const FORUMS = new Set([15, 16]);
/** The copy of a thread's first message that Discord shows in the thread; the message itself is in the channel. */
const THREAD_STARTER_MESSAGE = 21;
/**
 * The system message in a channel when a thread starts from it, with the thread's name as its text. THREAD_CREATE
 * already logs the thread start, so this one is left out; logged as a message, it read as words its author said.
 */
const THREAD_CREATED = 18;
/** The system message a server posts when someone joins it, when the server has its welcome messages on. */
const USER_JOIN = 7;
/** Messages that people and apps write. Every other type is a system message, such as a pin or a new channel name. */
const WRITTEN = new Set<number>([MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand]);
/** What a system message says, in words, for the types a server sees most; the others give their type's name. */
const SYSTEM_TEXT: Partial<Record<number, (content: string) => string>> = {
  [MessageType.ChannelPinnedMessage]: () => "pinned a message",
  [MessageType.ChannelNameChange]: (content) => `changed the channel's name to "${content}"`,
  [MessageType.ChannelIconChange]: () => "changed the channel's icon",
  [MessageType.Call]: () => "started a call",
  [MessageType.GuildBoost]: () => "boosted the server",
  [MessageType.GuildBoostTier1]: () => "boosted the server to level 1",
  [MessageType.GuildBoostTier2]: () => "boosted the server to level 2",
  [MessageType.GuildBoostTier3]: () => "boosted the server to level 3",
  [MessageType.ChannelFollowAdd]: (content) => `made this channel follow ${content}`,
  [MessageType.PollResult]: () => "a poll ended",
};

/** Discord counts a message's length in Unicode code points. */
const MAX_LENGTH = 2000;
const CACHE_TTL_MS = 60 * 60_000;
const DISCORD_EPOCH = 1420070400000n;
const STORED = new Set([
  "MESSAGE_CREATE",
  "MESSAGE_UPDATE",
  "MESSAGE_DELETE",
  "MESSAGE_DELETE_BULK",
  "MESSAGE_REACTION_ADD",
  "MESSAGE_REACTION_REMOVE",
  "INTERACTION_CREATE",
  "THREAD_CREATE",
  "THREAD_UPDATE",
  "THREAD_DELETE",
]);
/** Gateway events that are not stored but tell who the bot is, which servers it is in, and its channels' names. */
const KEPT = new Set(["READY", "GUILD_CREATE", "GUILD_DELETE", "CHANNEL_CREATE", "CHANNEL_UPDATE", "CHANNEL_DELETE", "THREAD_LIST_SYNC"]);
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/**
 * The Chat SDK's Markdown converter, without one step: it turns a plain "@name" into "<@name>", which Discord shows
 * as it is, and so it also breaks "@here" and "@everyone". Mentions come from person addresses instead.
 */
const converter = new DiscordFormatConverter();
(converter as unknown as { convertMentionsToDiscord(text: string): string }).convertMentionsToDiscord = (text) => text;

const SECRET_KEYS = ["DISCORD_BOT_TOKEN"] as const;

function secretsFile(config: ChannelConfig): string {
  if (typeof config.secrets !== "string") throw new Error(`channel ${config.id}: "secrets" must name the env file with DISCORD_BOT_TOKEN`);
  return expandHome(config.secrets);
}

export function validateChannel(config: ChannelConfig): void {
  readSecrets(secretsFile(config), SECRET_KEYS);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter {
  return new DiscordChannel(config.id, secretsFile(config), env);
}

export class DiscordChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #env: ChannelEnv;
  /** Discord's REST base URL. Tests point it at a fake Discord. */
  readonly #api: string;
  #client?: Client;
  /** For typing only: tried once, and a rate limit fails at once, apart from the client's REST and its waits for sends. */
  #typingRest?: REST;
  #sink?: ChannelSink;
  #botUserId?: string;
  /** The gateway session, for event IDs: a dispatch is unique by its session and sequence number. */
  #session?: string;
  #readies = 0;
  /** When the last gateway event came, in Unix ms: where a new session's backfill starts. */
  #lastEventAt = 0;
  /** Stopped when the channel stops: after that, a store that fails is tried only once more. */
  #running = new AbortController();
  readonly #stateFile: string;
  /**
   * The message ID after which the backfill of each place starts, by channel ID, kept in the state file until that
   * place's backfill ended: a backfill that failed or stopped starts there again next time. The fallback is the start of
   * every place not found yet, kept until a backfill found them all; the places whose backfill ended meanwhile do not
   * need it.
   */
  #state: State;
  /** New sessions so far: a backfill drops the fallback only when no new session came while it ran. */
  #sessions = 0;
  /** Servers the bot is in. A GUILD_CREATE for another one means the bot was added. */
  readonly #servers = new Set<string>();
  /** Gateway events are stored one after another, in the order Discord sent them. */
  #storing: Promise<void> = Promise.resolve();
  #refilling: Promise<void> = Promise.resolve();
  readonly #channels = new Map<string, { channel: ApiChannel; at: number }>();
  readonly #guilds = new Map<string, { guild: GuildInfo; at: number }>();
  readonly #people = new Map<string, { person: PersonInfo; at: number }>();
  /** The DM channel with each person the bot sent to. */
  readonly #dms = new Map<string, string>();

  constructor(id: string, secrets: string, env: ChannelEnv, api = "https://discord.com/api") {
    this.id = id;
    this.#secrets = secrets;
    this.#env = env;
    this.#api = api;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
    this.#state = readState(this.#stateFile);
  }

  get me(): PersonInfo | undefined {
    return this.#botUserId ? { address: this.person(this.#botUserId), name: this.#env.botName, bot: true } : undefined;
  }

  get #rest(): REST {
    if (!this.#client) throw new Error(`channel ${this.id} is not started`);
    return this.#client.rest;
  }

  // ---- Connect ----

  /**
   * Connect to the Discord gateway. discord.js resumes short drops itself, and Discord then sends the missed events
   * again. When a new session starts instead, events in between are lost, so a READY after the first one runs the
   * backfill again.
   */
  async start(sink: ChannelSink): Promise<void> {
    const { DISCORD_BOT_TOKEN: token } = readSecrets(this.#secrets, SECRET_KEYS);
    // Where the backfill starts in each known place, read and kept before the gateway connects: live messages logged
    // after this must not move it past messages that came while the gateway was down. A place with nothing logged, or
    // not known yet, starts at the last time the gateway ran. An earlier start kept by a backfill that did not end
    // wins. Overlap is harmless: the log keeps a message once. A fallback kept by a backfill that did not find every
    // place is the start of every place logged since: it may have been one of them. A start that cannot be kept fails
    // the start. On the first start there is nothing to fill.
    const lastAlive = sink.lastAlive();
    if (lastAlive !== undefined) {
      const state = this.#state;
      for (const place of await sink.places()) {
        const newest = await sink.newestMessage(place);
        const parsed = newest ? this.#tryParse(newest) : undefined;
        if (!parsed || !("message" in parsed) || !parsed.message) continue;
        keep(state.recovering, parsed.channel, parsed.message);
        if (state.fallback && !state.ended?.includes(parsed.channel)) keep(state.recovering, parsed.channel, state.fallback);
      }
      state.fallback = earlier(state.fallback, snowflakeAt(lastAlive));
      writeState(this.#stateFile, state, 2);
    }
    this.#running = new AbortController();
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessageReactions,
      ],
      rest: { api: this.#api },
    });
    (client as unknown as EventEmitter).on(Events.Raw, (packet: { t: string | null; s: number | null; d: any }) => this.#receive(sink, packet));
    client.on(Events.Error, (error) => sink.log("discord.js error", { error: String(error) }));
    client.on(Events.ShardError, (error) => sink.log("gateway error", { error: String(error) }));
    client.on(Events.ShardDisconnect, (event) => sink.log("Discord closed the gateway, and it will not reconnect", { code: event.code }));
    this.#client = client;
    this.#sink = sink;
    this.#readies = 0;
    try {
      await client.login(token);
    } catch (error) {
      if (/disallowed intents/i.test(String(error))) {
        throw new Error("Discord refused the Message Content intent: turn it on in the Developer Portal, under Bot, Privileged Gateway Intents");
      }
      throw error;
    }
    // The token as login() made it, without a "Bot " prefix: the REST client adds its own.
    this.#typingRest = new REST({ api: this.#api, retries: 0, rejectOnRateLimit: () => true, hashSweepInterval: 0, handlerSweepInterval: 0 }).setToken(client.token ?? token!);
    this.#botUserId ??= client.user?.id;
    if (!this.#botUserId) throw new Error("Discord did not say who the bot is");
  }

  /** Take no more events, then store the ones already taken before stop ends: Discord does not send them again. */
  async stop(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    this.#typingRest = undefined;
    this.#sink = undefined;
    await client?.destroy().catch(() => {});
    this.#running.abort();
    await this.#storing;
  }

  /** One gateway dispatch: keep what translation needs to know, and store the events. Never throws into discord.js. */
  #receive(sink: ChannelSink, packet: { t: string | null; s: number | null; d: any }): void {
    const { t } = packet;
    if (!t) return;
    const previous = this.#lastEventAt;
    this.#lastEventAt = Date.now();
    if (!(STORED.has(t) || KEPT.has(t))) return;
    try {
      // A copy, taken now: discord.js changes the packet's data when it handles it after this.
      const d = structuredClone(packet.d);
      switch (t) {
        case "READY":
          this.#session = d.session_id;
          this.#botUserId = d.user.id;
          this.#servers.clear();
          for (const guild of d.guilds) this.#servers.add(guild.id);
          if (this.#readies++ > 0) {
            // A new session: what came after the old one's last event is lost. Fill it in every place, from a minute
            // before that event, also on the first run, when there is no last time the gateway ran. That start is kept
            // at once, before live messages are logged, as the fallback of every place without a start of its own.
            this.#state.fallback = earlier(this.#state.fallback, snowflakeAt(previous - 60_000));
            delete this.#state.ended;
            this.#sessions++;
            try {
              writeState(this.#stateFile, this.#state, 2);
            } catch (error) {
              sink.log("could not keep where the backfill starts", { error: String(error) });
            }
            this.#refilling = this.#refilling.then(() => this.#backfill(sink)).catch((error) => sink.log("backfill failed", { error: String(error) }));
          }
          return;
        case "GUILD_CREATE":
          this.#rememberGuild(d);
          if (this.#servers.has(d.id)) return;
          this.#servers.add(d.id);
          // Added to a server. Its channels, roles and members are not kept; the bot can ask for them with call.
          this.#store(sink, `${t}:${d.id}:${d.joined_at}`, { source: "gateway", at: Date.now(), t, d: Object.fromEntries(Object.entries(d).filter(([, value]) => !Array.isArray(value))) });
          return;
        case "GUILD_DELETE":
          // Unavailable is an outage; otherwise the bot was removed.
          if (d.unavailable) return;
          this.#servers.delete(d.id);
          this.#store(sink, `${t}:${this.#session}:${packet.s}`, { source: "gateway", at: Date.now(), t, d });
          return;
        case "CHANNEL_CREATE":
        case "CHANNEL_UPDATE":
        case "THREAD_CREATE":
        case "THREAD_UPDATE":
          this.#remember(d);
          break;
        case "CHANNEL_DELETE":
        case "THREAD_DELETE":
          this.#channels.delete(d.id);
          break;
        case "THREAD_LIST_SYNC":
          for (const thread of d.threads ?? []) this.#remember({ ...thread, guild_id: d.guild_id });
          return;
      }
      if (!STORED.has(t)) return;
      // One event per edit: a later update of an edited message (a link preview, for example) has the same edit time.
      const eventId = t === "MESSAGE_UPDATE" && d.edited_timestamp ? `${t}:${d.id}:${d.edited_timestamp}` : `${t}:${this.#session}:${packet.s}`;
      const parent = this.#parentOf(d.channel_id);
      const raw: Raw = { source: "gateway", at: Date.now(), t, d, ...(parent ? { parent } : {}) };
      if (t !== "INTERACTION_CREATE") return this.#store(sink, eventId, raw);
      let once: ButtonPress | undefined;
      if (d.type === 3 && d.data?.component_type === 2 && onceId(d.data.custom_id) !== undefined && d.message?.id) {
        const place = parent ?? (THREADS.has(d.channel?.type) ? d.channel.parent_id : undefined);
        const where = place ? { place, thread: d.channel_id } : { place: d.channel_id };
        const user = d.member?.user ?? d.user;
        once = {
          message: this.#messageAt(where, d.message.id), place: this.place(where.place),
          thread: where.thread ? this.#threadAt(where) : undefined, person: user ? this.person(user.id) : undefined,
        };
      }
      this.#store(sink, eventId, raw, (first) => void this.#acknowledge(sink, raw, first), () => this.#prepareForm(sink, raw), once);
    } catch (error) {
      sink.log("gateway event not handled", { type: t, error: String(error) });
    }
  }

  /**
   * Store an event after the ones before it. Discord does not send an event again, so one that fails is tried again,
   * later each time, until it is stored; once the channel stops, only once more. The events after it wait, so the order
   * stays. prepare runs first, in turn, and may add to the raw event; a failure there is logged and the event stored.
   */
  #store(sink: ChannelSink, eventId: string, raw: Raw, then?: (first: boolean) => void, prepare?: () => Promise<void>, once?: ButtonPress): void {
    const { signal } = this.#running;
    this.#storing = this.#storing.then(async () => {
      await prepare?.().catch((error: unknown) => sink.log("interaction not prepared", { event: eventId, error: String(error) }));
      for (let attempt = 1; ; attempt++) {
        try {
          const press = await sink.receive(eventId, stored(raw), once);
          then?.(press === "first");
          return;
        } catch (error) {
          if (signal.aborted) {
            sink.log("gateway event not stored, and the channel stopped", { event: eventId, attempt, error: String(error) });
            return;
          }
          const wait = Math.min(1000 * 2 ** (attempt - 1), 30_000);
          sink.log("gateway event not stored; trying again", { event: eventId, attempt, waitMs: wait, error: String(error) });
          await sleep(wait, undefined, { signal }).catch(() => {});
        }
      }
    });
  }

  /** The channel a thread is in, when the cache knows that this channel is a thread. */
  #parentOf(channelId: string | undefined): string | undefined {
    const channel = channelId ? this.#channels.get(channelId)?.channel : undefined;
    return channel && THREADS.has(channel.type) ? (channel.parent_id ?? undefined) : undefined;
  }

  /**
   * Before a click is stored: when its custom_id is form:<name> or form:<name>:<extra> and the stored form is a
   * Discord modal's data (a title and components, no type), the modal to open, with the click's custom_id as its own, so its submission says which form and
   * extra it is, and comes with the message of the button.
   */
  async #prepareForm(sink: ChannelSink, raw: Extract<Raw, { source: "gateway" }>): Promise<void> {
    const d = raw.d;
    if (d.type !== 3) return;
    const parsed = parseFormId(d.data?.custom_id);
    if (!parsed) return;
    const form = await sink.form(parsed.name);
    const mismatch =
      form === undefined
        ? noForm(parsed.name)
        : form.type !== undefined || form.title === undefined || !Array.isArray(form.components)
          ? `the form ${parsed.name} is not a Discord modal's data (a title and components)`
          : undefined;
    raw.form = {
      name: parsed.name,
      ...(parsed.extra !== undefined ? { extra: parsed.extra } : {}),
      ...(mismatch ? { missing: mismatch } : { opened: true, modal: { ...(form as Record<string, unknown>), custom_id: d.data.custom_id } }),
    };
  }

  /**
   * Discord shows the person an error unless an interaction is answered within 3 seconds, and takes one first answer
   * only. Once stored, the first click on a once: button updates the message and a form: button gets its modal. Others get
   * "later": a command shows that the bot is thinking, a button shows nothing. The bot answers a command with call, as
   * the discord-channel skill says. A modal that Discord refuses is told to the bot with Discord's answer, and the click
   * gets "later" instead, so the person sees no error.
   */
  async #acknowledge(sink: ChannelSink, raw: Extract<Raw, { source: "gateway" }>, first: boolean): Promise<void> {
    const interaction = raw.d as { id: string; token: string; type: number; message?: unknown };
    const answer = (body: unknown) => this.#rest.post(`/interactions/${interaction.id}/${interaction.token}/callback`, { body, auth: false });
    if (!this.#client) return;
    if (first) {
      try {
        // UPDATE_MESSAGE: change only the components, leaving the message's text and attachments alone.
        await answer({ type: 7, data: { components: answeredComponents(raw.d) } });
        return;
      } catch (error) {
        sink.log("buttons not changed", { error: discordError(error).message });
      }
    }
    const modal = raw.form?.modal;
    if (modal) {
      try {
        await answer({ type: 9, data: modal });
        return;
      } catch (error) {
        const text = discordError(error).message;
        sink.log("form not opened", { form: raw.form!.name, error: text });
        const { modal: _modal, opened: _opened, ...form } = raw.form!;
        const failed: Raw = { source: "form-failed", at: Date.now(), d: raw.d, ...(raw.parent ? { parent: raw.parent } : {}), form, error: text };
        this.#store(sink, `form-failed:${interaction.id}`, failed);
      }
    }
    // 2 a command, 3 a button or menu, 5 a form; 4 (autocomplete) cannot wait.
    const type = interaction.type === 2 ? 5 : interaction.type === 3 ? 6 : interaction.type === 5 ? (interaction.message ? 6 : 5) : undefined;
    if (!type) return;
    await answer({ type }).catch((error: unknown) => sink.log("interaction not acknowledged", { error: discordError(error).message }));
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  // ---- Addresses ----

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "channel" in parsed ? this.place(parsed.channel) : undefined;
  }

  place(channel: string): Address {
    return `${this.id}:#${channel}`;
  }

  person(user: string): Address {
    return `${this.id}:@${user}`;
  }

  /** The address of a message in a channel, or in a thread whose place is `where.place`. */
  #messageAt(where: { place: string; thread?: string }, message: string): Address {
    if (!where.thread) return `${this.id}:#${where.place}/${message}`;
    return message === where.thread ? this.#threadAt(where) : `${this.id}:#${where.place}/${where.thread}/${message}`;
  }

  #threadAt(where: { place: string; thread?: string }): Address {
    return `${this.id}:#${where.place}/${where.thread}`;
  }

  #parse(address: Address): Parsed {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#(\d+)(?:\/(\d+))?(?:\/(\d+))?$/.exec(rest);
    if (place) {
      if (place[3]) return { channel: place[1]!, thread: place[2]!, message: place[3] };
      return { channel: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    }
    const person = /^@(\d+)$/.exec(rest);
    if (person) return { user: person[1]! };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  #tryParse(address: Address): Parsed | undefined {
    try {
      return this.#parse(address);
    } catch {
      return undefined;
    }
  }

  // ---- Translate ----

  async translate(value: unknown): Promise<Happening[]> {
    const raw = value as Raw;
    const parent = raw.parent;
    // A welcome message gives a join only when it comes live: as a join is not a message, the log would not see that
    // the backfill's copy is the same one.
    // A system message read again by a backfill would be a second event: system messages are not kept as messages.
    if (raw.source === "history") return !WRITTEN.has(raw.message.type ?? MessageType.Default) ? [] : this.#message("message", raw.message, Date.now(), parent);
    if (raw.source === "sent") return this.#message("message", raw.message, Date.now(), parent, raw.sendId);
    if (raw.source === "form-failed") return [await this.#formFailed(raw)];
    const { t, d, at } = raw;
    switch (t) {
      case "MESSAGE_CREATE":
        return this.#message("message", d, at, parent);
      case "MESSAGE_UPDATE":
        return d.edited_timestamp ? this.#message("edit", d, at, parent) : this.#update(d, at, parent);
      case "MESSAGE_DELETE":
        return [await this.#deleted(d.id, d.channel_id, d.guild_id, at, d, parent)];
      case "MESSAGE_DELETE_BULK":
        return Promise.all((d.ids as string[]).map((id) => this.#deleted(id, d.channel_id, d.guild_id, at, d, parent)));
      case "MESSAGE_REACTION_ADD":
      case "MESSAGE_REACTION_REMOVE": {
        const where = await this.#locate(d.channel_id, undefined, parent);
        const emoji = d.emoji as { id?: string | null; name?: string | null; animated?: boolean };
        return [
          {
            kind: t === "MESSAGE_REACTION_ADD" ? "reaction_added" : "reaction_removed",
            at,
            place: await this.#placeInfo(where.place, d.guild_id),
            message: this.#messageAt(where, d.message_id),
            ...(where.thread ? { thread: this.#threadAt(where) } : {}),
            person: await this.#personInfo(d.member?.user ?? d.user_id),
            fromMe: d.user_id === this.#botUserId,
            text: emoji.id ? `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>` : (emoji.name ?? "?"),
            raw: d,
          },
        ];
      }
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
      case "THREAD_DELETE": {
        const thread = d as ApiChannel;
        if (!thread.parent_id) return [];
        const where = { place: thread.parent_id, thread: thread.id };
        const owner = t === "THREAD_CREATE" ? thread.owner_id : undefined;
        return [
          {
            // A deleted thread is only logged, as a deleted message is.
            kind: t === "THREAD_DELETE" ? "delete" : "system",
            at,
            place: await this.#placeInfo(thread.parent_id, thread.guild_id),
            thread: this.#threadAt(where),
            ...(t !== "THREAD_DELETE" && thread.name ? { threadName: thread.name } : {}),
            ...(owner ? { person: await this.#personInfo(owner) } : {}),
            fromMe: owner !== undefined && owner === this.#botUserId,
            ...(t === "THREAD_DELETE" ? (thread.name ? { text: thread.name } : {}) : { text: threadText(t, thread) }),
            raw: d,
          },
        ];
      }
      case "GUILD_CREATE":
        return [{ kind: "join", at: Date.parse(d.joined_at) || at, ...this.#meAsPerson(), fromMe: false, text: `added to the server "${d.name}" (ID ${d.id})`, raw: d }];
      case "GUILD_DELETE": {
        const name = this.#guilds.get(d.id)?.guild.name;
        return [{ kind: "leave", at, ...this.#meAsPerson(), fromMe: false, text: `removed from the server ${name ? `"${name}" ` : ""}(ID ${d.id})`, raw: d }];
      }
      case "INTERACTION_CREATE":
        // Autocomplete comes at every keystroke in a command's option and wants choices within 3 seconds, which the bot
        // cannot give; the command itself comes when it is sent. Not an event.
        if (d.type === 4) return [];
        // An interaction names its channel's parent itself.
        return [await this.#interaction(d, at, parent ?? (THREADS.has(d.channel?.type) ? d.channel.parent_id : undefined), raw.form)];
      default:
        return [];
    }
  }

  async #message(kind: "message" | "edit", message: ApiMessage, at: number, parent: string | undefined, sendId?: string): Promise<Happening[]> {
    if (message.type === THREAD_STARTER_MESSAGE || message.type === THREAD_CREATED) return [];
    if (message.type === USER_JOIN) return this.#joined(message, at, parent);
    if (!WRITTEN.has(message.type ?? MessageType.Default)) return this.#system(message, at, parent);
    const where = await this.#locate(message.channel_id, message.channel_type, parent);
    const guildId = message.guild_id ?? (await this.#channel(where.place).catch(() => undefined))?.guild_id;
    const guild = guildId ? await this.#guild(guildId).catch(() => undefined) : undefined;
    const author = message.author;
    const mentionsMe =
      (message.mentions ?? []).some((user) => user.id === this.#botUserId) || (message.mention_roles ?? []).some((role) => guild?.mine.has(role) === true);
    const time = Date.parse((kind === "edit" ? message.edited_timestamp : message.timestamp) ?? "");
    const thread = where.thread ? this.#threadAt(where) : undefined;
    // The thread's name, when this adapter knows the thread (from the server's start, its creation or a lookup): no request
    // for it, so a stored event translates the same when the thread is gone. The log keeps the name from the thread's start.
    const threadName = where.thread ? this.#channels.get(where.thread)?.channel.name : undefined;
    return [
      {
        kind,
        at: Number.isFinite(time) ? time : at,
        place: await this.#placeInfo(where.place, guildId),
        message: this.#messageAt(where, message.id),
        ...(thread ? { thread, ...(threadName ? { threadName } : {}), ...(kind === "message" ? { threadRoot: thread } : {}) } : {}),
        // A reply answers a message in the same channel or thread, and shows a line with its author and start.
        ...(message.type === MessageType.Reply && message.message_reference?.message_id ? { replyTo: this.#messageAt(where, message.message_reference.message_id) } : {}),
        ...(message.type === MessageType.Reply ? quoteOf(message) : {}),
        // Discord shows "Forwarded", without the original author.
        ...(message.message_reference?.type === FORWARD ? { forwardedFrom: "" } : {}),
        ...(author ? { person: await this.#personInfo(author) } : {}),
        fromMe: author !== undefined && author.id === this.#botUserId,
        mentionsMe,
        text: await this.#text(message, guild),
        mentions: (message.mentions ?? []).map((user) => this.person(user.id)),
        ...files(message),
        ...previews(message, kind !== "message"),
        ...(sendId ? { sendId } : {}),
        raw: message,
        ...this.#nested(message),
      },
    ];
  }

  /**
   * The message a reply answers, which Discord gives whole, unless it is the bot's own: its author, and the reply with it
   * cut to its ID, author, channel and time.
   */
  #nested(message: ApiMessage): { nested?: NonNullable<Happening["nested"]> } {
    const answered = message.referenced_message;
    if (!answered) return {};
    const author = answered.author;
    if (author !== undefined && author.id === this.#botUserId) return {};
    const { id, channel_id, guild_id, type, timestamp } = answered;
    return {
      nested: {
        ...(author ? { person: this.person(author.id) } : {}),
        raw: { ...message, referenced_message: { id, channel_id, guild_id, type, timestamp, author } },
      },
    };
  }

  /**
   * Someone joined the server, from its welcome message: a join in the channel it was posted in. The bot's own is left
   * out: GUILD_CREATE already says it was added.
   */
  /**
   * A system message, such as a pin or a new channel name: a notice from Discord, not words its author wrote, so it is
   * logged as a system event and not as a message. A pin is about the message that was pinned.
   */
  async #system(message: ApiMessage, at: number, parent: string | undefined): Promise<Happening[]> {
    const where = await this.#locate(message.channel_id, message.channel_type, parent);
    const guildId = message.guild_id ?? (await this.#channel(where.place).catch(() => undefined))?.guild_id;
    const time = Date.parse(message.timestamp ?? "");
    const type = message.type ?? MessageType.Default;
    const about = (type === MessageType.ChannelPinnedMessage ? message.message_reference?.message_id : undefined) ?? message.id;
    return [
      {
        kind: "system",
        at: Number.isFinite(time) ? time : at,
        place: await this.#placeInfo(where.place, guildId),
        message: this.#messageAt(where, about),
        ...(where.thread ? { thread: this.#threadAt(where) } : {}),
        ...(message.author ? { person: await this.#personInfo(message.author) } : {}),
        fromMe: message.author !== undefined && message.author.id === this.#botUserId,
        text: SYSTEM_TEXT[type]?.(message.content ?? "") ?? `Discord system message ${MessageType[type] ?? `of type ${type}`}${message.content ? `: ${message.content}` : ""}`,
        raw: message,
      },
    ];
  }

  async #joined(message: ApiMessage, at: number, parent: string | undefined): Promise<Happening[]> {
    const author = message.author;
    if (!author || author.id === this.#botUserId) return [];
    const where = await this.#locate(message.channel_id, message.channel_type, parent);
    const time = Date.parse(message.timestamp ?? "");
    return [
      {
        kind: "join",
        at: Number.isFinite(time) ? time : at,
        place: await this.#placeInfo(where.place, message.guild_id),
        person: await this.#personInfo(author),
        fromMe: false,
        raw: message,
      },
    ];
  }

  /** A message changed but not edited: a link preview came, or it was pinned. Nobody did it, so no person. */
  async #update(message: ApiMessage, at: number, parent: string | undefined): Promise<Happening[]> {
    const where = await this.#locate(message.channel_id, message.channel_type, parent);
    return [
      {
        kind: "update",
        at,
        place: await this.#placeInfo(where.place, message.guild_id),
        message: this.#messageAt(where, message.id),
        ...(where.thread ? { thread: this.#threadAt(where) } : {}),
        fromMe: message.author !== undefined && message.author.id === this.#botUserId,
        ...files(message),
        ...previews(message, true),
        raw: message,
        ...this.#nested(message),
      },
    ];
  }

  /** Discord does not say who deleted a message, or whose it was. */
  async #deleted(message: string, channel: string, guildId: string | undefined, at: number, raw: unknown, parent: string | undefined): Promise<Happening> {
    const where = await this.#locate(channel, undefined, parent);
    return {
      kind: "delete",
      at,
      place: await this.#placeInfo(where.place, guildId),
      message: this.#messageAt(where, message),
      ...(where.thread ? { thread: this.#threadAt(where) } : {}),
      fromMe: false,
      raw,
    };
  }

  /**
   * Someone used a command, a button or a menu of the app, or submitted a form. A button or a menu says which, with its
   * label from the message; a click that opened a stored form is only logged (form_opened), as its submission says
   * more. A form's submission is a "form" event with the values, on the message of the button that opened it.
   */
  async #interaction(d: any, at: number, parent: string | undefined, form?: FormClick): Promise<Happening> {
    const where = d.channel_id ? await this.#locate(d.channel_id, d.channel?.type, parent) : undefined;
    const user = d.member?.user ?? d.user;
    let kind = "interaction";
    let text: string | undefined;
    if (d.type === 2) {
      const parts = [`/${d.data?.name ?? "?"}`];
      const walk = (options: { name: string; value?: unknown; options?: unknown[] }[] = []) => {
        for (const option of options) {
          if (option.options) {
            parts.push(option.name);
            walk(option.options as typeof options);
          } else parts.push(`${option.name}: ${String(option.value)}`);
        }
      };
      walk(d.data?.options);
      text = parts.join(" ");
    } else if (d.type === 3) {
      text = this.#componentText(d);
      if (form?.opened) {
        kind = "form_opened";
        text = `opened form ${form.name} for them: ${text}`;
      } else if (form?.missing) text = `${text}, and no form opened: ${form.missing}`;
    } else if (d.type === 5) {
      kind = "form";
      text = this.#submissionText(d);
    } else if (d.data?.custom_id) text = d.data.custom_id;
    return {
      kind,
      at,
      ...(where ? { place: await this.#placeInfo(where.place, d.guild_id) } : {}),
      ...(where && d.message?.id ? { message: this.#messageAt(where, d.message.id) } : {}),
      ...(where?.thread ? { thread: this.#threadAt(where) } : {}),
      ...(user ? { person: await this.#personInfo(user) } : {}),
      fromMe: false,
      ...(text ? { text } : {}),
      raw: d,
    };
  }

  /** A form that Discord did not open, with Discord's answer: a "form" event, so it reaches the bot at once. */
  async #formFailed(raw: Extract<Raw, { source: "form-failed" }>): Promise<Happening> {
    const d = raw.d;
    const happening = await this.#interaction(d, raw.at, raw.parent ?? (THREADS.has(d.channel?.type) ? d.channel.parent_id : undefined));
    return { ...happening, kind: "form", text: `the form ${raw.form.name} did not open after they ${this.#componentText(d)}. Discord said: ${raw.error}`, raw: { ...d, pots_form_error: raw.error } };
  }

  /** A button or a menu as words: what was clicked or chosen, with its label from the message, and its custom_id. */
  #componentText(d: any): string {
    const id: string = d.data?.custom_id ?? "?";
    const component = findComponent(d.message?.components, id);
    if (d.data?.component_type === 2 || (d.data?.values === undefined && component?.type === 2)) {
      return `clicked button${typeof component?.label === "string" ? ` "${component.label}"` : ""} (custom_id ${onceId(id) ?? id})`;
    }
    const values = (d.data?.values as string[] | undefined) ?? [];
    return `chose in menu ${id}: ${values.map((value) => this.#choiceText(value, d.data, component)).join(", ") || "(none)"}`;
  }

  /** One chosen value of a menu or a form's field: an option with its label, a person, a role, a channel or a file. */
  #choiceText(value: string, data: any, component: Record<string, any> | undefined): string {
    const resolved = data?.resolved ?? {};
    if (resolved.users?.[value] || resolved.members?.[value]) return this.person(value);
    if (resolved.roles?.[value]) return `role @${resolved.roles[value].name ?? value} (${value})`;
    if (resolved.channels?.[value]) return this.place(value);
    const file = resolved.attachments?.[value] as { filename?: string; url?: string } | undefined;
    if (file) return `file ${file.filename ?? value}${file.url ? ` (${file.url})` : ""}`;
    const option = (component?.options as { label?: string; value?: string }[] | undefined)?.find((each) => each.value === value);
    return option?.label !== undefined ? `"${option.label}" (value ${value})` : `value ${value}`;
  }

  /**
   * A form's submission as words: which form (from its custom_id, form:<name>:<extra> for a stored one), then one field a
   * line, by its custom_id.
   */
  #submissionText(d: any): string {
    const id: string = d.data?.custom_id ?? "?";
    const parsed = parseFormId(id);
    const lines = [parsed ? `submitted form ${parsed.name} (custom_id ${id}${parsed.extra !== undefined ? `, extra: ${parsed.extra}` : ""})` : `submitted a form (custom_id ${id})`];
    const fields: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      const item = node as Record<string, any>;
      if (typeof item.custom_id === "string" && (item.value !== undefined || item.values !== undefined)) {
        const value =
          item.value !== undefined
            ? String(item.value) || "(empty)"
            : (item.values as string[]).map((each) => this.#choiceText(each, d.data, undefined)).join(", ") || "(none)";
        fields.push(`${item.custom_id}: ${value.replace(/\r?\n/g, "\n  ")}`);
        return;
      }
      walk(item.components);
      walk(item.component);
    };
    walk(d.data?.components);
    return [...lines, ...fields].join("\n");
  }

  #meAsPerson(): { person?: PersonInfo } {
    const me = this.me;
    return me ? { person: me } : {};
  }

  /**
   * A message's text as Discord Markdown, with mentions as names: <@id> becomes @name, <@&id> @role and <#id> #channel.
   * The text of a forwarded message and of embeds that bots and webhooks post is added after it.
   */
  async #text(message: ApiMessage, guild: GuildInfo | undefined): Promise<string> {
    const parts = [
      message.content ?? "",
      ...(message.embeds ?? [])
        .filter((embed) => embed.type === "rich")
        .flatMap((embed) => [embed.title ?? "", embed.description ?? "", ...(embed.fields ?? []).map((field) => `${field.name}: ${field.value}`)]),
      ...(message.message_snapshots ?? []).map((snapshot) => snapshot.message.content ?? ""),
    ];
    let text = parts.filter(Boolean).join("\n\n");
    const users = new Map((message.mentions ?? []).map((user) => [user.id, user.member?.nick || displayName(user)]));
    text = text.replace(/<@!?(\d+)>/g, (token, id: string) => (users.has(id) ? `@${users.get(id)}` : token));
    text = text.replace(/<@&(\d+)>/g, (token, id: string) => (guild?.roles.has(id) ? `@${guild.roles.get(id)}` : token));
    const channels = new Map<string, string>();
    for (const [, id] of text.matchAll(/<#(\d+)>/g)) {
      const name = (await this.#channel(id!).catch(() => undefined))?.name;
      if (name) channels.set(id!, name);
    }
    return text.replace(/<#(\d+)>/g, (token, id: string) => (channels.has(id) ? `#${channels.get(id)}` : token));
  }

  /**
   * Where a channel's messages are: in the channel itself, or in a thread, whose place is its parent channel. The
   * parent stored with the event comes first, then the channel type the event gives, then the cache or Discord.
   */
  async #locate(channelId: string, type?: number, parent?: string, rest = this.#rest): Promise<{ place: string; thread?: string }> {
    if (parent) return { place: parent, thread: channelId };
    if (type !== undefined && !THREADS.has(type)) return { place: channelId };
    const channel = await this.#channel(channelId, rest).catch(() => undefined);
    if (channel && THREADS.has(channel.type) && channel.parent_id) return { place: channel.parent_id, thread: channel.id };
    return { place: channelId };
  }

  /** guildId: the server the event names; without one, a lookup that fails says "dm". */
  async #placeInfo(channelId: string, guildId: string | undefined): Promise<PlaceInfo> {
    const address = this.place(channelId);
    try {
      const channel = await this.#channel(channelId);
      if (channel.type === DM || channel.type === GROUP_DM) {
        const others = (channel.recipients ?? []).filter((user) => user.id !== this.#botUserId);
        const name = channel.name || others.map(displayName).join(", ");
        return { address, kind: channel.type === DM ? "dm" : "group", ...(name ? { name } : {}) };
      }
      const server = channel.guild_id ? (await this.#guild(channel.guild_id).catch(() => undefined))?.name : undefined;
      const name = channel.name ? `${server ? `${server} ` : ""}#${channel.name}` : server;
      // A forum or media channel shows a list of posts.
      return { address, kind: FORUMS.has(channel.type) ? "forum" : "channel", ...(name ? { name } : {}), description: channel.topic ?? "" };
    } catch (error) {
      this.#env.log("place lookup failed", { channel: channelId, error: String(error) });
      return { address, kind: guildId ? "channel" : "dm" };
    }
  }

  /**
   * A person by their own name, the same in every server: a server's nickname is not the person's, so a message in
   * another server would rename them in this one.
   */
  async #personInfo(user: ApiUser | string): Promise<PersonInfo> {
    const id = typeof user === "string" ? user : user.id;
    if (id === this.#botUserId) return this.me!;
    if (typeof user !== "string" && user.username) {
      const person = { address: this.person(id), name: displayName(user), bot: user.bot === true };
      this.#people.set(id, { person, at: Date.now() });
      return person;
    }
    const cached = this.#people.get(id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.person;
    try {
      return await this.#personInfo((await this.#rest.get(`/users/${id}`)) as ApiUser);
    } catch (error) {
      this.#env.log("person lookup failed", { user: id, error: String(error) });
      return { address: this.person(id) };
    }
  }

  async #channel(id: string, rest = this.#rest): Promise<ApiChannel> {
    const cached = this.#channels.get(id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.channel;
    return this.#remember((await rest.get(`/channels/${id}`)) as ApiChannel);
  }

  #remember(channel: ApiChannel): ApiChannel {
    this.#channels.set(channel.id, { channel, at: Date.now() });
    return channel;
  }

  async #guild(id: string): Promise<GuildInfo> {
    const cached = this.#guilds.get(id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.guild;
    const [guild, member] = (await Promise.all([this.#rest.get(`/guilds/${id}`), this.#rest.get(`/guilds/${id}/members/${this.#botUserId}`)])) as [
      { name?: string; roles?: { id: string; name: string }[] },
      { roles?: string[] },
    ];
    const info = { ...(guild.name ? { name: guild.name } : {}), roles: new Map((guild.roles ?? []).map((role) => [role.id, role.name])), mine: new Set(member.roles ?? []) };
    this.#guilds.set(id, { guild: info, at: Date.now() });
    return info;
  }

  /** A server as GUILD_CREATE gives it: its name, roles, channels and threads, and the bot's own roles. */
  #rememberGuild(d: { id: string; name?: string; roles?: { id: string; name: string }[]; members?: { user?: { id: string }; roles?: string[] }[]; channels?: ApiChannel[]; threads?: ApiChannel[] }): void {
    for (const channel of [...(d.channels ?? []), ...(d.threads ?? [])]) this.#remember({ ...channel, guild_id: d.id });
    const mine = d.members?.find((member) => member.user?.id === this.#botUserId);
    if (!mine) return;
    const guild = { ...(d.name ? { name: d.name } : {}), roles: new Map((d.roles ?? []).map((role) => [role.id, role.name])), mine: new Set(mine.roles ?? []) };
    this.#guilds.set(d.id, { guild, at: Date.now() });
  }

  // ---- Backfill ----

  /**
   * Store the messages that came while the gateway was down: in every text channel, active thread and recently archived
   * thread of every server, and in every DM the log knows. Each place starts after its newest message that was logged
   * when the channel started; a place with nothing logged starts at the last time the gateway ran. On the first start
   * there is nothing to fill. Oldest first in each channel.
   */
  async backfill(sink: ChannelSink): Promise<void> {
    const lastAlive = sink.lastAlive();
    if (lastAlive === undefined) return;
    // After the backfills under way: one at a time, so each place's kept start is dropped only by a backfill that read from it.
    const run = this.#refilling.then(() => this.#backfill(sink));
    this.#refilling = run.catch(() => {});
    await run;
  }

  /** Keep what is no longer needed: a write that fails only means a place is read again. */
  #save(): void {
    try {
      writeState(this.#stateFile, this.#state, 2);
    } catch (error) {
      this.#env.log("could not keep where the backfill starts", { error: String(error) });
    }
  }

  /**
   * Each place starts after the message ID kept for it (by its channel ID), or else after the fallback. Every place's
   * start is kept before any message is read, and only a place read to the end drops it. The fallback stays until every
   * server was listed and no new session came meanwhile, which needs it again. After a stop it writes nothing more.
   */
  async #backfill(sink: ChannelSink): Promise<void> {
    const stopping = this.#running.signal;
    const sessions = this.#sessions;
    const state = this.#state;
    const recovering = state.recovering;
    const startOf = (place: string): string | undefined => recovering[place] ?? state.fallback;
    const rest = this.#rest;
    let found = true;
    const channels: ApiChannel[] = [];
    const parents: ApiChannel[] = [];
    for (const guild of await this.#myGuilds()) {
      try {
        const listed = (await rest.get(`/guilds/${guild}/channels`)) as ApiChannel[];
        const active = (await rest.get(`/guilds/${guild}/threads/active`)) as { threads?: ApiChannel[] };
        for (const channel of [...listed, ...(active.threads ?? [])]) {
          this.#remember({ ...channel, guild_id: guild });
          if (TEXT.has(channel.type) || THREADS.has(channel.type)) channels.push(channel);
          if (THREAD_PARENTS.has(channel.type)) parents.push(channel);
        }
      } catch (error) {
        sink.log("backfill skipped a server", { server: guild, error: String(error) });
        found = false;
      }
    }
    const known = new Set(channels.map((channel) => channel.id));
    const failed = new Set<string>();
    // A thread that got messages while the gateway was down may be archived by now, and then it is not active.
    for (const parent of parents) {
      const start = startOf(parent.id);
      if (!start) continue;
      try {
        for (const thread of await this.#archivedSince(parent.id, timeOf(start))) {
          if (known.has(thread.id)) continue;
          known.add(thread.id);
          channels.push(this.#remember({ ...thread, guild_id: parent.guild_id ?? thread.guild_id }));
        }
      } catch (error) {
        if (noAccess(error)) continue;
        sink.log("backfill skipped a place", { channel: parent.id, error: String(error) });
        failed.add(parent.id);
      }
    }
    for (const place of await sink.places()) {
      const parsed = this.#tryParse(place);
      if (!parsed || !("channel" in parsed) || known.has(parsed.channel)) continue;
      // A DM: read it again for its newest message ID. A channel of a server the bot left fails or is not a DM.
      const channel = await rest.get(`/channels/${parsed.channel}`).then((found) => this.#remember(found as ApiChannel)).catch(() => undefined);
      if (channel && (channel.type === DM || channel.type === GROUP_DM)) channels.push(channel);
    }
    // A thread is read from the start of its place, the channel it is in.
    const placeOf = (channel: ApiChannel) => (THREADS.has(channel.type) && channel.parent_id ? channel.parent_id : undefined);
    const places = new Set([...parents.map((parent) => parent.id), ...channels.map((channel) => placeOf(channel) ?? channel.id)]);
    for (const place of places) {
      const start = startOf(place);
      if (start) recovering[place] = start;
    }
    if (found && sessions === this.#sessions) {
      delete state.fallback;
      delete state.ended;
    }
    if (stopping.aborted) return;
    writeState(this.#stateFile, state, 2);
    let added = 0;
    for (const channel of channels) {
      const parent = placeOf(channel);
      const start = recovering[parent ?? channel.id];
      if (stopping.aborted) return;
      if (!start) continue;
      try {
        added += await this.#backfillChannel(sink, channel, start, parent);
      } catch (error) {
        if (stopping.aborted) return;
        // A place the bot may not read has nothing to read: its backfill ended.
        if (noAccess(error)) continue;
        sink.log("backfill skipped a place", { channel: channel.id, error: String(error) });
        failed.add(parent ?? channel.id);
      }
    }
    if (stopping.aborted) return;
    for (const place of places) {
      if (failed.has(place)) continue;
      delete recovering[place];
      // While the fallback stays, a place whose backfill ended starts after its newest logged message next time, unless
      // a new session came meanwhile.
      if (state.fallback && sessions === this.#sessions && !state.ended?.includes(place)) (state.ended ??= []).push(place);
    }
    this.#save();
    sink.log("backfill done", { messages: added });
  }

  /** parent: the channel the thread is in, when this channel is a thread. */
  async #backfillChannel(sink: ChannelSink, channel: ApiChannel, after: string, parent: string | undefined): Promise<number> {
    if (!channel.last_message_id || BigInt(channel.last_message_id) <= BigInt(after)) return 0;
    let added = 0;
    for (let cursor = after; ; ) {
      const page = (await this.#rest.get(`/channels/${channel.id}/messages`, { query: new URLSearchParams({ after: cursor, limit: "100" }) })) as ApiMessage[];
      page.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      for (const message of page) {
        await sink.receive(`history:${message.id}:${message.edited_timestamp ?? ""}`, { source: "history", message, ...(parent ? { parent } : {}) } satisfies Raw);
        added++;
      }
      if (page.length < 100) return added;
      cursor = page.at(-1)!.id;
    }
  }

  /** The public threads of a channel archived at or after a time, in Unix ms. Discord lists the last archived first. */
  async #archivedSince(channel: string, since: number): Promise<ApiChannel[]> {
    const found: ApiChannel[] = [];
    for (let before: string | undefined; ; ) {
      const query = new URLSearchParams({ limit: "100", ...(before ? { before } : {}) });
      const page = (await this.#rest.get(`/channels/${channel}/threads/archived/public`, { query })) as { threads?: ApiChannel[]; has_more?: boolean };
      for (const thread of page.threads ?? []) {
        before = thread.thread_metadata?.archive_timestamp;
        if (!(Date.parse(before ?? "") >= since)) return found;
        found.push(thread);
      }
      if (!page.has_more || !page.threads?.length) return found;
    }
  }

  async #myGuilds(): Promise<string[]> {
    const guilds: string[] = [];
    for (let after = "0"; ; ) {
      const page = (await this.#rest.get("/users/@me/guilds", { query: new URLSearchParams({ after, limit: "200" }) })) as { id: string }[];
      guilds.push(...page.map((guild) => guild.id));
      if (page.length < 200) return guilds;
      after = page.at(-1)!.id;
    }
  }

  // ---- Send ----

  checkText(_to: Address, text: string): string | undefined {
    return refusal(outgoing(this.id, text));
  }

  /**
   * Post the text. It carries a nonce made from the send ID, with enforce_nonce: Discord then returns the message
   * already sent with that nonce in the last few minutes instead of making a new one, so a resend after a crash does
   * not post twice. A text over Discord's limit is refused, never cut.
   */
  send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    return explained(this.#send(to, text, sendId));
  }

  async #send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const content = outgoing(this.id, text);
    const refused = refusal(content);
    if (refused) throw new Error(refused);
    const target = await this.#target(to);
    await this.#sink?.sending(this.place(target.place));
    const message = (await this.#rest.post(`/channels/${target.thread ?? target.place}/messages`, {
      body: {
        content,
        nonce: createHash("sha256").update(sendId).digest("base64url").slice(0, 25),
        enforce_nonce: true,
        ...(target.reply ? { message_reference: { message_id: target.reply } } : {}),
      },
    })) as ApiMessage;
    const raw: Raw = { source: "sent", sendId, message, ...(target.thread ? { parent: target.place } : {}) };
    return { message: this.#messageAt(target, message.id), place: this.place(target.place), raw };
  }

  /**
   * Discord's "<bot> is typing…" line, in the channel or thread of `at`. It lasts 10 seconds; Discord has no call to
   * stop it, so it fades. Not tried again: a rate limit fails at once, and never makes a send wait.
   */
  readonly working: WorkingSign = { every: 8_000, show: (at, signal) => explained(this.#typing(at, signal)) };

  /** Where typing shows for an address, found once: finding a message's thread is a request. */
  readonly #typingIn = new Map<Address, string>();

  async #typing(at: Address, signal?: AbortSignal): Promise<void> {
    const rest = this.#typingRest;
    if (!rest) throw new Error(`channel ${this.id} is not started`);
    let channel = this.#typingIn.get(at);
    if (!channel) {
      // Also its lookups are tried once, and never wait in the queue of the client that sends.
      const target = await this.#target(at, rest);
      channel = target.thread ?? target.place;
      if (this.#typingIn.size >= 100) this.#typingIn.delete(this.#typingIn.keys().next().value!);
      this.#typingIn.set(at, channel);
      // The bot sent there while it looked: typing now would show under the message.
      if (signal?.aborted) return;
    }
    await rest.post(`/channels/${channel}/typing`);
  }

  /** Discord's API does not give nonces back when it lists messages, so a sent message cannot be found by its send ID. */
  async findSent(_to: Address, _sendId: string, _since: number): Promise<SentMessage | undefined> {
    return undefined;
  }

  /**
   * Where a send goes. A place: post in it. A person: post in the DM with them. A message: a reply to it in its channel,
   * or in its thread. A thread's first message (the thread's address): post in the thread, as a reply only when that
   * message is in the thread (a forum post); a message that has no thread gets a reply in its channel.
   */
  async #target(to: Address, rest = this.#rest): Promise<{ place: string; thread?: string; reply?: string }> {
    const parsed = this.#parse(to);
    if ("user" in parsed) {
      let dm = this.#dms.get(parsed.user);
      if (!dm) {
        dm = this.#remember((await rest.post("/users/@me/channels", { body: { recipient_id: parsed.user } })) as ApiChannel).id;
        this.#dms.set(parsed.user, dm);
      }
      return { place: dm };
    }
    if (!parsed.message) return this.#locate(parsed.channel, undefined, undefined, rest);
    if (parsed.thread) return { place: parsed.channel, thread: parsed.thread, reply: parsed.message };
    const channel = await this.#channel(parsed.channel, rest);
    if (channel.type === DM || channel.type === GROUP_DM) return { place: parsed.channel, reply: parsed.message };
    const thread = await this.#threadOf(parsed.message, rest);
    if (thread?.parent_id === parsed.channel) return { place: parsed.channel, thread: thread.id, ...(FORUMS.has(channel.type) ? { reply: thread.id } : {}) };
    return { place: parsed.channel, reply: parsed.message };
  }

  /** The thread with this ID, if there is one the bot can see. */
  async #threadOf(id: string, rest = this.#rest): Promise<ApiChannel | undefined> {
    try {
      const channel = await this.#channel(id, rest);
      return THREADS.has(channel.type) ? channel : undefined;
    } catch (error) {
      if (error instanceof DiscordAPIError && (error.status === 404 || error.status === 403)) return undefined;
      throw error;
    }
  }

  /**
   * React with a Unicode emoji, a custom emoji as name:id or <:name:id>, or a name such as :thumbsup:. Adding a
   * reaction that is there, or removing one that is not, changes nothing and is not an error.
   */
  react(message: Address, emoji: string, remove: boolean): Promise<void> {
    return explained(this.#react(message, emoji, remove));
  }

  async #react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("channel" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    // A forum post's first message is in the post's thread.
    const channel = parsed.thread ?? (FORUMS.has((await this.#channel(parsed.channel)).type) ? parsed.message : parsed.channel);
    const route = `/channels/${channel}/messages/${parsed.message}/reactions/${encodeURIComponent(reactionEmoji(emoji))}/@me` as const;
    if (remove) await this.#rest.delete(route);
    else await this.#rest.put(route);
  }

  /**
   * The content of a file of a message. Discord's file URLs are signed and need no token; only Discord's own file
   * hosts are fetched.
   */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const url = new URL(file.url ?? "");
    if (url.protocol !== "https:" || !CDN_HOSTS.has(url.hostname)) throw new Error(`not a Discord file URL: ${url.origin}`);
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) throw new Error(`Discord answered ${response.status} ${response.statusText}`);
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  /**
   * Any Discord REST endpoint with the bot token. method is "<HTTP method> <path>", for example
   * "POST /channels/123/threads". params are the query for GET and DELETE, and the JSON body for the others. A "file"
   * param that is a local path is uploaded with the body.
   */
  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    return explained(this.#call(method, params));
  }

  async #call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const match = /^(GET|POST|PUT|PATCH|DELETE) (\/\S+)$/.exec(method.trim());
    if (!match) throw new Error(`call takes "<GET|POST|PUT|PATCH|DELETE> /<path>", for example "POST /channels/123/threads"; not ${JSON.stringify(method)}`);
    const verb = match[1]!;
    const request = { method: verb as RequestMethod, fullRoute: match[2]! as `/${string}` };
    const { file, ...body } = params;
    let result: unknown;
    if (verb === "GET" || verb === "DELETE") {
      const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]));
      result = await this.#rest.request({ ...request, ...(query.size ? { query } : {}) });
    } else {
      const files = typeof file === "string" ? [{ name: basename(file), data: await readFile(expandHome(file)) }] : undefined;
      // A message the bot posts: the typing there stops first.
      const posted = verb === "POST" ? /^\/channels\/(\d+)\/messages$/.exec(request.fullRoute)?.[1] : undefined;
      if (posted) await this.#sink?.sending(this.place((await this.#locate(posted).catch(() => ({ place: posted }))).place));
      result = await this.#rest.request({ ...request, body, ...(files ? { files } : {}) });
    }
    // An answer with no content (204).
    return result instanceof ArrayBuffer ? null : result;
  }
}

/** A button can also sit in a section in a Components V2 message. Keep its layout and any unrelated controls. */
function answeredComponents(d: any): unknown[] {
  const user = d.member?.user ?? d.user;
  const name = d.member?.nick || user.global_name || user.username || user.id;
  const mark = (part: Record<string, any>): unknown => {
    if (part.type === 2 && onceId(part.custom_id) !== undefined) {
      if (part.custom_id !== d.data.custom_id) return { ...part, disabled: true };
      // 80 characters at most. Keep the name when a long label has to be cut.
      const suffix = ` — ${name}`;
      const label = (part.label || part.emoji?.name || onceId(part.custom_id)).slice(0, 78 - suffix.length).toWellFormed();
      return { ...part, disabled: true, label: `✓ ${label}${suffix}` };
    }
    if (part.components) return { ...part, components: part.components.map(mark), ...(part.accessory ? { accessory: mark(part.accessory) } : {}) };
    return part;
  };
  return d.message.components.map(mark);
}

/** The raw event as stored: a form to open is not kept, as pots form list has it. */
function stored(raw: Raw): Raw {
  if (raw.source !== "gateway" || !raw.form?.modal) return raw;
  const { modal: _modal, ...form } = raw.form;
  return { ...raw, form };
}

/** The component with this custom_id in a message's components, at any depth. */
function findComponent(components: unknown, id: string): Record<string, any> | undefined {
  if (Array.isArray(components)) {
    for (const each of components) {
      const found = findComponent(each, id);
      if (found) return found;
    }
    return undefined;
  }
  if (!components || typeof components !== "object") return undefined;
  const item = components as Record<string, any>;
  if (item.custom_id === id) return item;
  return findComponent(item.components, id) ?? findComponent(item.accessory, id) ?? findComponent(item.component, id);
}

/**
 * A Discord error with what Discord answered: the HTTP status, Discord's error code, its message and the fields it
 * refused. Never the request's URL, which for an interaction's answer holds its token.
 */
function discordError(error: unknown): Error {
  if (error instanceof DiscordAPIError) return new Error(`Discord answered ${error.status}, code ${error.code}: ${error.message}`, { cause: error });
  if (error instanceof HTTPError) return new Error(`Discord answered ${error.status} ${error.message}`, { cause: error });
  // A request that a REST client with rejectOnRateLimit did not wait for. Its message is empty.
  if (error instanceof Error && error.name.startsWith("RateLimitError")) {
    const { retryAfter, route } = error as Error & { retryAfter?: number; route?: string };
    return new Error(`Discord rate limited ${route ?? "the request"}; retry after ${retryAfter ?? "?"} ms`, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** The work's result, or its failure with what Discord answered. */
async function explained<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw discordError(error);
  }
}

/**
 * The text as Discord gets it: person and place addresses in angle brackets become mentions, also when written with an
 * extra @ (<@discord:@1500>), then Markdown is converted. A bare URL with text right after it goes in angle brackets:
 * Discord ends a bare URL only at a space or <, so "https://…，看看" would link "，看看" too. In brackets it shows no
 * preview, which Discord does not show for such a URL either. Not when the brackets would make the text too long.
 */
function outgoing(id: string, text: string): string {
  const prefix = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const convert = (markdown: string) => {
    const mentions = markdown.replace(new RegExp(`<@?${prefix}:@(\\d+)>`, "g"), "<@$1>").replace(new RegExp(`<@?${prefix}:#(\\d+)>`, "g"), "<#$1>");
    return convertEmojiPlaceholders(converter.renderPostable({ markdown: mentions }), "discord");
  };
  const plain = convert(text);
  const linked = linkBareUrls(text, (url, touch) => (touch.after ? `<${url.replaceAll(">", "%3E")}>` : undefined));
  if (linked === text) return plain;
  const content = convert(linked);
  return refusal(content) && !refusal(plain) ? plain : content;
}

function refusal(content: string): string | undefined {
  const length = [...content].length;
  return length > MAX_LENGTH ? `Discord allows at most ${MAX_LENGTH} characters in one message; this one has ${length}. Send it in parts.` : undefined;
}

/** A thread that started or changed, in words. Discord does not say who changed a thread. */
function threadText(t: string, thread: ApiChannel): string {
  const name = `"${thread.name ?? thread.id}"`;
  if (t === "THREAD_CREATE") return `started the thread ${name}`;
  if (thread.thread_metadata?.archived) return `the thread ${name} was archived`;
  return `the thread ${name} changed`;
}

function reactionEmoji(emoji: string): string {
  const text = emoji.trim();
  const custom = /^<?a?:?(\w+):(\d+)>?$/.exec(text);
  if (custom) return `${custom[1]}:${custom[2]}`;
  // A name, with or without colons (eyes, :eyes:), as the react tool's examples give it.
  const named = /^:?([\w+-]+):?$/.exec(text);
  if (!named) return text;
  const unicode = defaultEmojiResolver.toDiscord(defaultEmojiResolver.fromSlack(named[1]!));
  if (/^[\w+-]+$/.test(unicode)) throw new Error(`unknown emoji ${text}: give the emoji itself, or name:id for a custom emoji`);
  return unicode;
}

function displayName(user: ApiUser): string {
  return user.global_name || user.username || user.id;
}

/** The message's files; an empty list when Discord gave its attachments and there are none (an edit took the last out). */
function files(message: ApiMessage): { files?: FileInfo[] } {
  const attachments = [...(message.attachments ?? []), ...(message.message_snapshots ?? []).flatMap((snapshot) => snapshot.message.attachments ?? [])];
  if (!attachments.length) return message.attachments ? { files: [] } : {};
  return {
    files: attachments.map((file) => ({
      ...(file.filename ? { name: file.filename } : {}),
      ...(file.content_type ? { type: file.content_type } : {}),
      ...(file.url ? { url: file.url } : {}),
      ...(typeof file.size === "number" ? { size: file.size } : {}),
    })),
  };
}

/**
 * The line Discord draws above a reply: the answered message's author (by their nickname there) and its text. Discord
 * gives the answered message whole, or null when it was deleted; nothing when it did not look.
 */
function quoteOf(message: ApiMessage): { quote?: NonNullable<Happening["quote"]> } {
  const answered = message.referenced_message;
  if (answered === null) return { quote: { deleted: true } };
  if (!answered) return {};
  const text = [answered.content ?? "", ...(answered.message_snapshots ?? []).map((snapshot) => snapshot.message.content ?? "")].filter(Boolean).join("\n\n");
  const author = answered.author ? answered.member?.nick || answered.author.member?.nick || displayName(answered.author) : undefined;
  return { quote: { ...(author ? { author } : {}), ...(text ? { text } : {}) } };
}

/**
 * The link previews Discord shows under a message: its embeds for links (a bot's rich embeds are in the text). Where
 * Discord gives the embeds of an edit or update, also none (they were removed); where it does not, nothing.
 */
function previews(message: ApiMessage, changed: boolean): { previews?: PreviewInfo[] } {
  if (message.embeds === undefined) return {};
  const list = (message.embeds ?? []).flatMap((embed) =>
    embed.type !== "rich" && embed.url
      ? [{ url: embed.url, ...(embed.provider?.name ? { site: embed.provider.name } : {}), ...(embed.title ? { title: embed.title } : {}), ...(embed.description ? { text: embed.description } : {}) }]
      : [],
  );
  return list.length || changed ? { previews: list } : {};
}

/** The smallest Discord ID made at this time, for "messages after". */
function snowflakeAt(ms: number): string {
  return String((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n);
}

/** When a Discord ID was made, in Unix ms. */
function timeOf(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

/** Discord answered that the bot may not read this. The server decides who reads what, so this is not a failure. */
function noAccess(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.status === 403;
}

/** What the channel keeps across restarts, in its state file. */
interface State {
  recovering: Record<string, string>;
  fallback?: string;
  /** Places whose backfill ended since the fallback was kept. */
  ended?: string[];
}

/** The earlier of two message IDs. */
function earlier(a: string | undefined, b: string): string {
  return a !== undefined && BigInt(a) < BigInt(b) ? a : b;
}

function keep(recovering: Record<string, string>, place: string, after: string): void {
  recovering[place] = earlier(recovering[place], after);
}

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    return { recovering: value.recovering ?? {}, ...(value.fallback ? { fallback: value.fallback } : {}), ...(value.ended ? { ended: value.ended } : {}) };
  } catch {
    return { recovering: {} };
  }
}

