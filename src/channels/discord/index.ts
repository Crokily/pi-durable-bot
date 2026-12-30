import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { DiscordFormatConverter } from "@chat-adapter/discord";
import { convertEmojiPlaceholders, defaultEmojiResolver } from "chat";
import { ButtonStyle, ChannelType, Client, ComponentType, DefaultRestOptions, DiscordAPIError, Events, GatewayCloseCodes, GatewayIntentBits, HTTPError, InteractionResponseType, InteractionType, MessageReferenceType, MessageType, REST, type RequestMethod, SimpleShardingStrategy } from "discord.js";
import type {
  Address,
  AutomaticLine,
  ButtonPress,
  ChannelAdapter,
  ChannelConfig,
  ChannelEnv,
  ChannelSink,
  FileInfo,
  Happening,
  MissedMessages,
  PersonInfo,
  PlaceInfo,
  PreviewInfo,
  SavedStarts,
  SentMessage,
  WorkingSign,
} from "../../core/channel.ts";
import { beforePost, nestedOf, NotSent, Unclear } from "../../core/channel.ts";
import { type Choices, choiceId } from "../../core/choices.ts";
import { expandHome, readSecrets } from "../../core/env-file.ts";
import { noForm, onceId, parseFormId } from "../../core/forms.ts";
import { linkBareUrls } from "../markdown.ts";
import { savedStarts } from "../saved-starts.ts";
import { notConnected } from "../../core/not-connected.ts";
import { download } from "../../core/request.ts";

type Raw =
  | { source: "gateway"; at: number; t: string; d: any; parent?: string; form?: FormClick }
  | { source: "history"; message: ApiMessage; parent?: string }
  | { source: "sent"; sendId: string; message: ApiMessage; parent?: string }
  | { source: "form-failed"; at: number; d: any; parent?: string; form: FormClick; error: string };

interface FormClick {
  name: string;
  extra?: string;
  modal?: Record<string, unknown>;
  opened?: boolean;
  missing?: string;
}

type Parsed = { channel: string; thread?: string; message?: string } | { user: string };

interface ApiUser {
  id: string;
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
  /** Only in gateway events: https://docs.discord.com/developers/events/gateway-events#message-create-message-create-extra-fields */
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
  /** On a pin's system message: the message that was pinned. On a reply: the message it answers. type 1: a forward. https://docs.discord.com/developers/resources/message#message-reference-content-attribution https://docs.discord.com/developers/resources/message#message-reference-types */
  message_reference?: { message_id?: string; type?: number };
  /** On gateway events in a server: the author as a member. https://docs.discord.com/developers/events/gateway-events#message-create-message-create-extra-fields */
  member?: { nick?: string | null };
  message_snapshots?: { message: { content?: string; attachments?: ApiAttachment[] } }[];
  /** On a reply: the message it answers; null when it was deleted. https://docs.discord.com/developers/resources/message#message-object-message-structure */
  referenced_message?: ApiMessage | null;
}

interface ApiChannel {
  id: string;
  type: number;
  name?: string | null;
  guild_id?: string;
  parent_id?: string | null;
  owner_id?: string;
  topic?: string | null;
  recipients?: ApiUser[];
  last_message_id?: string | null;
  thread_metadata?: { archive_timestamp?: string; archived?: boolean };
}

interface GuildInfo {
  name?: string;
  roles: Map<string, string>;
  mine: Set<string>;
}

// Channel types (https://discord.com/developers/docs/resources/channel#channel-object-channel-types).
const DM = 1;
const GROUP_DM = 3;
const TEXT = new Set<number>([ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement, ChannelType.GuildStageVoice]);
const THREADS = new Set<number>([ChannelType.AnnouncementThread, ChannelType.PublicThread, ChannelType.PrivateThread]);
const THREAD_PARENTS = new Set<number>([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia]);
const FORUMS = new Set<number>([ChannelType.GuildForum, ChannelType.GuildMedia]);
const BUTTON_LABEL_MAX = 80;
/** A message without the components V2 flag has at most 5 action rows, of at most 5 buttons each: https://docs.discord.com/developers/components/reference#legacy-message-component-behavior https://docs.discord.com/developers/components/reference#action-row */
const ROWS_MAX = 5;
const BUTTONS_IN_ROW = 5;
const WRITTEN = new Set<number>([MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand]);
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

/** Discord counts a message's length in Unicode code points: https://github.com/discord/discord-api-docs/issues/1315#issuecomment-577461770 */
const MAX_LENGTH = 2000;
const CACHE_TTL_MS = 60 * 60_000;
const DISCORD_EPOCH = 1420070400000n;
const SKIPPED = new Set(["RESUMED"]);
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** The Chat SDK's Markdown converter turns any plain "@name", "@everyone" too, into "<@name>": https://github.com/vercel/chat/blob/%40chat-adapter/discord%404.47.0/packages/adapter-discord/src/markdown.ts#L65-L67 */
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

interface Shard {
  internalConnect(): Promise<void>;
  readonly connection: { readonly readyState: number; on(event: "error", listener: () => void): void; terminate(): void } | null;
}

/**
 * destroy() leaves a shard that waits to connect again, and one that is not made yet, and they connect after it.
 * It closes only an open socket, and takes the error listener off any other: https://github.com/discordjs/discord.js/blob/%40discordjs/ws%401.2.3/packages/ws/src/ws/WebSocketShard.ts
 */
class OwnShards extends SimpleShardingStrategy {
  readonly #stopped: () => boolean;

  constructor(manager: ConstructorParameters<typeof SimpleShardingStrategy>[0], stopped: () => boolean) {
    super(manager);
    this.#stopped = stopped;
  }

  override async connect(): Promise<void> {
    if (this.#stopped()) throw new Error("the channel stopped");
    await super.connect();
  }

  override async destroy(options?: Parameters<SimpleShardingStrategy["destroy"]>[0]): Promise<void> {
    for (const shard of (this as unknown as { shards: Map<number, Shard> }).shards.values()) {
      shard.internalConnect = async () => {};
      shard.connection?.on("error", () => {});
      if (shard.connection?.readyState !== WebSocket.OPEN) shard.connection?.terminate();
    }
    await super.destroy(options);
  }
}

export class DiscordChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #env: ChannelEnv;
  readonly #api: string;
  #client?: Client;
  #requests?: REST;
  #postingRest?: REST;
  #typingRest?: REST;
  #sink?: ChannelSink;
  #botUserId?: string;
  /** A resume names a dispatch by its gateway session and sequence number: https://docs.discord.com/developers/events/gateway#preparing-to-resume */
  #session?: string;
  #running = new AbortController();
  readonly #servers = new Set<string>();
  #storing: Promise<void> = Promise.resolve();
  readonly #channels = new Map<string, { channel: ApiChannel; at: number }>();
  readonly #guilds = new Map<string, { guild: GuildInfo; at: number }>();
  readonly #people = new Map<string, { person: PersonInfo; at: number }>();
  readonly #dms = new Map<string, string>();

  constructor(id: string, secrets: string, env: ChannelEnv, api = "https://discord.com/api") {
    this.id = id;
    this.#secrets = secrets;
    this.#env = env;
    this.#api = api;
  }

  get me(): PersonInfo | undefined {
    return this.#botUserId ? { address: this.person(this.#botUserId), name: this.#env.botName, bot: true } : undefined;
  }

  get #rest(): REST {
    if (!this.#requests) throw new NotSent(`channel ${this.id} is not started`);
    return this.#requests;
  }

  /** Only a resumed gateway session gets the events it missed: https://docs.discord.com/developers/events/gateway#resuming */
  async start(sink: ChannelSink): Promise<void> {
    // login() takes a "Bot " prefix off the token, and the REST client adds its own: https://github.com/discordjs/discord.js/blob/14.28.1/packages/discord.js/src/client/Client.js#L218 https://github.com/discordjs/discord.js/blob/%40discordjs/rest%402.6.3/packages/rest/src/lib/utils/constants.ts#L20 https://github.com/discordjs/discord.js/blob/%40discordjs/rest%402.6.3/packages/rest/src/lib/REST.ts#L316
    const token = readSecrets(this.#secrets, SECRET_KEYS).DISCORD_BOT_TOKEN!.replace(/^(Bot|Bearer)\s*/i, "");
    this.#running = new AbortController();
    const client: Client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessageReactions,
      ],
      rest: { api: this.#api },
      ws: { buildStrategy: (manager) => new OwnShards(manager, () => this.#client !== client) },
    });
    let connection: object | undefined;
    let connectedOnce = false;
    let replayed = true;
    let problem: string | undefined;
    (client as unknown as EventEmitter).on(Events.Raw, (packet: { t: string | null; s: number | null; d: any }) => {
      this.#receive(sink, packet);
      if (packet.t !== "READY" && packet.t !== "RESUMED") return;
      const opened = (connection = {});
      problem = undefined;
      if (!connectedOnce) return void (connectedOnce = true);
      if (packet.t === "READY") replayed = false;
      this.#storing = this.#storing.then(() => {
        if (connection !== opened) return;
        sink.connection({ state: "back", replayed });
        replayed = true;
      });
    });
    client.on(Events.Error, (error) => sink.log("discord.js error", { error: String(error) }));
    client.on(Events.ShardError, (error) => {
      problem = error.message;
      sink.log("gateway error", { error: String(error) });
    });
    client.on(Events.ShardReconnecting, () => {
      if (connection) sink.connection({ state: "dropped", reason: problem ?? "the connection closed" });
      connection = undefined;
    });
    client.on(Events.ShardDisconnect, ({ code }) => {
      if (connectedOnce) sink.connection({ state: "gave up", reason: `Discord closed the connection with code ${code}, ${GatewayCloseCodes[code] ?? "unknown"}` });
    });
    this.#client = client;
    this.#sink = sink;
    this.#requests = new REST({ api: this.#api, makeRequest: watchedRequest, hashSweepInterval: 0, handlerSweepInterval: 0 }).setToken(token);
    this.#postingRest = new REST({ api: this.#api, retries: 0, makeRequest: watchedRequest, hashSweepInterval: 0, handlerSweepInterval: 0 }).setToken(token);
    this.#typingRest = new REST({ api: this.#api, retries: 0, rejectOnRateLimit: () => true, hashSweepInterval: 0, handlerSweepInterval: 0 }).setToken(token);
    try {
      await client.login(token);
    } catch (error) {
      if (/disallowed intents/i.test(String(error))) {
        throw new Error("Discord refused the Message Content intent: turn it on in the Developer Portal, under Bot, Privileged Gateway Intents");
      }
      throw error;
    }
    if (this.#client !== client) throw new Error(`channel ${this.id} stopped while it started`);
    this.#botUserId ??= client.user?.id;
    if (!this.#botUserId) throw new Error("Discord did not say who the bot is");
  }

  async stop(): Promise<void> {
    const client = this.#client;
    const running = this.#running;
    this.#client = undefined;
    await client?.destroy().catch(() => {});
    running.abort();
    await this.#storing;
  }

  savedStarts(): SavedStarts | undefined {
    return savedStarts(join(this.#env.botDir, "channels", `${this.id}.json`), (channel) => this.place(channel), timeOf);
  }

  #receive(sink: ChannelSink, packet: { t: string | null; s: number | null; d: any }): void {
    const { t } = packet;
    if (!t || SKIPPED.has(t)) return;
    try {
      // discord.js handles the packet after the raw event and can change its data, as GUILD_CREATE sets shardId: https://github.com/discordjs/discord.js/blob/14.28.1/packages/discord.js/src/client/websocket/WebSocketManager.js#L233-L236 https://github.com/discordjs/discord.js/blob/14.28.1/packages/discord.js/src/client/websocket/handlers/GUILD_CREATE.js#L22
      const d = structuredClone(packet.d) ?? {};
      switch (t) {
        case "READY":
          this.#session = d.session_id;
          this.#botUserId = d.user.id;
          this.#servers.clear();
          for (const guild of d.guilds) this.#servers.add(guild.id);
          return;
        case "GUILD_CREATE":
          this.#rememberGuild(d);
          if (this.#servers.has(d.id)) return;
          this.#servers.add(d.id);
          this.#store(sink, `${t}:${d.id}:${d.joined_at}`, { source: "gateway", at: Date.now(), t, d: withoutLists(d) });
          return;
        case "GUILD_DELETE":
          // Unavailable is an outage; otherwise the bot left or was removed: https://docs.discord.com/developers/events/gateway-events#guild-delete
          if (!d.unavailable) this.#servers.delete(d.id);
          break;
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
          break;
      }
      const eventId = `${t}:${this.#session}:${packet.s}`;
      const parent = this.#parentOf(d.channel_id);
      const raw: Raw = { source: "gateway", at: Date.now(), t, d: t === "GUILD_UPDATE" ? withoutLists(d) : d, ...(parent ? { parent } : {}) };
      if (t !== "INTERACTION_CREATE") return this.#store(sink, eventId, raw);
      let once: ButtonPress | undefined;
      if (d.type === InteractionType.MessageComponent && d.data?.component_type === ComponentType.Button && onceId(d.data.custom_id) !== undefined && d.message?.id) {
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

  #parentOf(channelId: string | undefined): string | undefined {
    const channel = channelId ? this.#channels.get(channelId)?.channel : undefined;
    return channel && THREADS.has(channel.type) ? (channel.parent_id ?? undefined) : undefined;
  }

  async #prepareForm(sink: ChannelSink, raw: Extract<Raw, { source: "gateway" }>): Promise<void> {
    const d = raw.d;
    if (d.type !== InteractionType.MessageComponent) return;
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

  async #acknowledge(sink: ChannelSink, raw: Extract<Raw, { source: "gateway" }>, first: boolean): Promise<void> {
    const interaction = raw.d as { id: string; token: string; type: number; message?: unknown };
    const answer = (body: unknown) => this.#rest.post(`/interactions/${interaction.id}/${interaction.token}/callback`, { body, auth: false });
    if (!this.#client) return;
    if (first) {
      try {
        await answer({ type: InteractionResponseType.UpdateMessage, data: { components: answeredComponents(raw.d) } });
        return;
      } catch (error) {
        sink.log("buttons not changed", { error: discordError(error).message });
      }
    }
    const modal = raw.form?.modal;
    if (modal) {
      try {
        await answer({ type: InteractionResponseType.Modal, data: modal });
        return;
      } catch (error) {
        const text = discordError(error).message;
        sink.log("form not opened", { form: raw.form!.name, error: text });
        const { modal: _modal, opened: _opened, ...form } = raw.form!;
        const failed: Raw = { source: "form-failed", at: Date.now(), d: raw.d, ...(raw.parent ? { parent: raw.parent } : {}), form, error: text };
        this.#store({ ...sink, receive: sink.store }, `form-failed:${interaction.id}`, failed);
      }
    }
    const type =
      interaction.type === InteractionType.ApplicationCommand
        ? InteractionResponseType.DeferredChannelMessageWithSource
        : interaction.type === InteractionType.MessageComponent
          ? InteractionResponseType.DeferredMessageUpdate
          : interaction.type === InteractionType.ModalSubmit
            ? interaction.message
              ? InteractionResponseType.DeferredMessageUpdate
              : InteractionResponseType.DeferredChannelMessageWithSource
            : undefined;
    if (!type) return;
    await answer({ type }).catch((error: unknown) => sink.log("interaction not acknowledged", { error: discordError(error).message }));
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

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

  async translate(value: unknown): Promise<Happening[]> {
    const raw = value as Raw;
    const parent = raw.parent;
    if (raw.source === "history") return !WRITTEN.has(raw.message.type ?? MessageType.Default) ? [] : this.#message("message", raw.message, Date.now(), parent);
    if (raw.source === "sent") return this.#message("message", raw.message, Date.now(), parent, raw.sendId);
    if (raw.source === "form-failed") return [await this.#formFailed(raw)];
    const { t, d, at } = raw;
    switch (t) {
      case "MESSAGE_CREATE":
        return this.#message("message", d, at, parent);
      case "MESSAGE_UPDATE":
        return d.edited_timestamp && !(await this.#editLogged(d, parent)) ? this.#message("edit", d, at, parent) : this.#update(d, at, parent);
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
        if (!thread.parent_id) return [this.#stateChange(raw)];
        const where = { place: thread.parent_id, thread: thread.id };
        const owner = t === "THREAD_CREATE" ? thread.owner_id : undefined;
        return [
          {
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
        if (d.unavailable) return [this.#stateChange(raw)];
        const name = this.#guilds.get(d.id)?.guild.name;
        return [{ kind: "leave", at, ...this.#meAsPerson(), fromMe: false, text: `removed from the server ${name ? `"${name}" ` : ""}(ID ${d.id})`, raw: d }];
      }
      case "INTERACTION_CREATE":
        // Autocomplete interactions come as a user types, and need an answer within 3 seconds: https://docs.discord.com/developers/interactions/application-commands#autocomplete https://docs.discord.com/developers/interactions/receiving-and-responding#interaction-callback
        if (d.type === InteractionType.ApplicationCommandAutocomplete) return [];
        return [await this.#interaction(d, at, parent ?? (THREADS.has(d.channel?.type) ? d.channel.parent_id : undefined), raw.form)];
      default:
        return [this.#stateChange(raw)];
    }
  }

  /** Pots' intents choose these events, and no one asked for one of them: https://docs.discord.com/developers/events/gateway#list-of-intents */
  #stateChange({ t, d, at, parent }: Extract<Raw, { source: "gateway" }>): Happening {
    const channel: string | undefined = d.channel_id ?? (/^(VOICE_)?(CHANNEL|THREAD)_/.test(t) ? d.id : undefined);
    const above = parent ?? this.#parentOf(channel);
    const where = channel ? (above ? { place: above, thread: channel } : { place: channel }) : undefined;
    const server: string | undefined = d.guild_id ?? (t.startsWith("GUILD_") ? d.id : undefined);
    const type: number | undefined = where && (this.#channels.get(where.place)?.channel.type ?? (t.startsWith("CHANNEL_") ? d.type : undefined));
    const isDm = type === DM || (type === undefined && !server);
    const user: string | undefined = d.user?.id ?? d.user_id;
    return {
      kind: "state",
      at,
      ...(where
        ? {
            place: { address: this.place(where.place), kind: isDm ? "dm" : type === GROUP_DM ? "group" : FORUMS.has(type!) ? "forum" : "channel" },
            ...(where.thread ? { thread: this.#threadAt(where) } : {}),
            ...(d.message_id ? { message: this.#messageAt(where, d.message_id) } : {}),
          }
        : {}),
      ...(user ? { person: { address: this.person(user) } } : {}),
      fromMe: false,
      text: where || !server ? t : `${t}, server ${server}`,
      raw: d,
    };
  }

  async #message(kind: "message" | "edit", message: ApiMessage, at: number, parent: string | undefined, sendId?: string): Promise<Happening[]> {
    if (message.type === MessageType.ThreadStarterMessage || message.type === MessageType.ThreadCreated) return [];
    if (message.type === MessageType.UserJoin) return this.#joined(message, at, parent);
    if (!WRITTEN.has(message.type ?? MessageType.Default)) return this.#system(message, at, parent);
    const where = await this.#locate(message.channel_id, message.channel_type, parent);
    const guildId = message.guild_id ?? (await this.#channel(where.place).catch(() => undefined))?.guild_id;
    const guild = guildId ? await this.#guild(guildId).catch(() => undefined) : undefined;
    const author = message.author;
    const mentionsMe =
      (message.mentions ?? []).some((user) => user.id === this.#botUserId) || (message.mention_roles ?? []).some((role) => guild?.mine.has(role) === true);
    const time = Date.parse((kind === "edit" ? message.edited_timestamp : message.timestamp) ?? "");
    const thread = where.thread ? this.#threadAt(where) : undefined;
    const threadName = where.thread ? this.#channels.get(where.thread)?.channel.name : undefined;
    return [
      {
        kind,
        at: Number.isFinite(time) ? time : at,
        place: await this.#placeInfo(where.place, guildId),
        message: this.#messageAt(where, message.id),
        ...(thread ? { thread, ...(threadName ? { threadName } : {}), ...(kind === "message" ? { threadRoot: thread } : {}) } : {}),
        ...(message.type === MessageType.Reply && message.message_reference?.message_id ? { replyTo: this.#messageAt(where, message.message_reference.message_id) } : {}),
        ...(message.type === MessageType.Reply ? quoteOf(message) : {}),
        ...(message.message_reference?.type === MessageReferenceType.Forward ? { forwardedFrom: "" } : {}),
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

  #nested(message: ApiMessage): { nested?: NonNullable<Happening["nested"]> } {
    const answered = message.referenced_message;
    if (!answered) return {};
    const author = answered.author;
    if (author !== undefined && author.id === this.#botUserId) return {};
    const { id, channel_id, guild_id, type, timestamp } = answered;
    return nestedOf([author ? this.person(author.id) : undefined], { ...message, referenced_message: { id, channel_id, guild_id, type, timestamp, author } });
  }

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

  /** A later update of an edited message, such as its link preview, keeps its edited_timestamp, read back to the millisecond: https://github.com/discord/discord-api-docs/issues/8281#issuecomment-4225496723 */
  async #editLogged(message: ApiMessage, parent: string | undefined): Promise<boolean> {
    const where = await this.#locate(message.channel_id, message.channel_type, parent);
    const editedAt = Date.parse(message.edited_timestamp!);
    const logged = (await this.#sink?.logged(this.#messageAt(where, message.id))) ?? [];
    return logged.some((raw) => {
      const known = raw as ApiMessage;
      return known.id === message.id && typeof known.edited_timestamp === "string" && Date.parse(known.edited_timestamp) === editedAt;
    });
  }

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

  /** A message delete event has only the message, channel and server IDs: https://docs.discord.com/developers/events/gateway-events#message-delete-message-delete-event-fields */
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

  async #interaction(d: any, at: number, parent: string | undefined, form?: FormClick): Promise<Happening> {
    const where = d.channel_id ? await this.#locate(d.channel_id, d.channel?.type, parent) : undefined;
    const user = d.member?.user ?? d.user;
    let kind = "interaction";
    let text: string | undefined;
    if (d.type === InteractionType.ApplicationCommand) {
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
    } else if (d.type === InteractionType.MessageComponent) {
      text = this.#componentText(d);
      if (form?.opened) {
        kind = "form_opened";
        text = `opened form ${form.name} for them: ${text}`;
      } else if (form?.missing) text = `${text}, and no form opened: ${form.missing}`;
    } else if (d.type === InteractionType.ModalSubmit) {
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

  async #formFailed(raw: Extract<Raw, { source: "form-failed" }>): Promise<Happening> {
    const d = raw.d;
    const happening = await this.#interaction(d, raw.at, raw.parent ?? (THREADS.has(d.channel?.type) ? d.channel.parent_id : undefined));
    return { ...happening, kind: "form", text: `the form ${raw.form.name} did not open after they ${this.#componentText(d)}. Discord said: ${raw.error}`, raw: { ...d, pots_form_error: raw.error } };
  }

  #componentText(d: any): string {
    const id: string = d.data?.custom_id ?? "?";
    const component = findComponent(d.message?.components, id);
    if (d.data?.component_type === ComponentType.Button || (d.data?.values === undefined && component?.type === ComponentType.Button)) {
      return `clicked button${typeof component?.label === "string" ? ` "${component.label}"` : ""} (custom_id ${onceId(id) ?? id})`;
    }
    const values = (d.data?.values as string[] | undefined) ?? [];
    return `chose in menu ${id}: ${values.map((value) => this.#choiceText(value, d.data, component)).join(", ") || "(none)"}`;
  }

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

  async #locate(channelId: string, type?: number, parent?: string, rest = this.#rest): Promise<{ place: string; thread?: string }> {
    if (parent) return { place: parent, thread: channelId };
    if (type !== undefined && !THREADS.has(type)) return { place: channelId };
    const channel = await this.#channel(channelId, rest).catch(() => undefined);
    if (channel && THREADS.has(channel.type) && channel.parent_id) return { place: channel.parent_id, thread: channel.id };
    return { place: channelId };
  }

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
      return { address, kind: FORUMS.has(channel.type) ? "forum" : "channel", ...(name ? { name } : {}), description: channel.topic ?? "" };
    } catch (error) {
      this.#env.log("place lookup failed", { channel: channelId, error: String(error) });
      return { address, kind: guildId ? "channel" : "dm" };
    }
  }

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

  #rememberGuild(d: { id: string; name?: string; roles?: { id: string; name: string }[]; members?: { user?: { id: string }; roles?: string[] }[]; channels?: ApiChannel[]; threads?: ApiChannel[] }): void {
    for (const channel of [...(d.channels ?? []), ...(d.threads ?? [])]) this.#remember({ ...channel, guild_id: d.id });
    const mine = d.members?.find((member) => member.user?.id === this.#botUserId);
    if (!mine) return;
    const guild = { ...(d.name ? { name: d.name } : {}), roles: new Map((d.roles ?? []).map((role) => [role.id, role.name])), mine: new Set(mine.roles ?? []) };
    this.#guilds.set(d.id, { guild, at: Date.now() });
  }

  async backfill(sink: ChannelSink, missed: MissedMessages): Promise<void> {
    const places = new Map<string, { channels: ApiChannel[]; archives: boolean }>();
    const listed = (id: string) => places.get(id) ?? places.set(id, { channels: [], archives: false }).get(id)!;
    const unlisted = new Map<string, unknown>();
    for (const guild of await this.#myGuilds()) {
      try {
        const channels = (await this.#rest.get(`/guilds/${guild}/channels`)) as ApiChannel[];
        const active = (await this.#rest.get(`/guilds/${guild}/threads/active`)) as { threads?: ApiChannel[] };
        for (const channel of [...channels, ...(active.threads ?? [])]) {
          this.#remember({ ...channel, guild_id: guild });
          if (THREAD_PARENTS.has(channel.type)) listed(channel.id).archives = true;
          if (TEXT.has(channel.type)) listed(channel.id).channels.push(channel);
          if (THREADS.has(channel.type)) listed(channel.parent_id ?? channel.id).channels.push(channel);
        }
      } catch (error) {
        sink.log("backfill could not list a server", { server: guild, error: String(error) });
        unlisted.set(guild, error);
      }
    }
    for (const [place, { channels, archives }] of places) {
      await missed.read(this.place(place), async (since) => {
        const known = new Set(channels.map((channel) => channel.id));
        // A thread archives after a while without activity, and an archived thread is not active: https://docs.discord.com/developers/topics/threads#active-%26-archived-threads
        const archived = archives ? await this.#archivedSince(place, since).catch(noneWithoutAccess) : [];
        await this.#backfillChannels(sink, [...channels, ...archived.filter((thread) => !known.has(thread.id)).map((thread) => this.#remember(thread))], since);
      });
    }
    for (const place of await sink.places()) {
      const parsed = this.#tryParse(place);
      if (!parsed || !("channel" in parsed) || places.has(parsed.channel)) continue;
      await missed.read(place, async (since) => {
        const channel = await this.#rest.get(`/channels/${parsed.channel}`).then((found) => this.#remember(found as ApiChannel)).catch((error: unknown) => {
          if (error instanceof DiscordAPIError && (error.status === 403 || error.status === 404)) return undefined;
          throw error;
        });
        if (channel?.guild_id && unlisted.has(channel.guild_id)) throw unlisted.get(channel.guild_id);
        if (channel && (channel.type === DM || channel.type === GROUP_DM)) await this.#backfillChannels(sink, [channel], since);
      });
    }
    for (const [guild, error] of unlisted) throw new Error(`the channels of server ${guild} could not be listed: ${discordError(error).message}`, { cause: error });
  }

  async #backfillChannels(sink: ChannelSink, channels: ApiChannel[], since: number): Promise<void> {
    const failures: unknown[] = [];
    for (const channel of channels) {
      if (!channel.last_message_id || timeOf(channel.last_message_id) < since) continue;
      const parent = THREADS.has(channel.type) && channel.parent_id ? channel.parent_id : undefined;
      await this.#backfillChannel(sink, channel.id, snowflakeAt(since), parent).catch((error: unknown) => {
        if (!noAccess(error)) failures.push(error);
      });
    }
    if (failures.length > 0) throw failures[0];
  }

  async #backfillChannel(sink: ChannelSink, channel: string, after: string, parent: string | undefined): Promise<void> {
    for (let cursor = after; ; ) {
      const page = (await this.#rest.get(`/channels/${channel}/messages`, { query: new URLSearchParams({ after: cursor, limit: "100" }) })) as ApiMessage[];
      page.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      for (const message of page) {
        await sink.receive(`history:${message.id}:${message.edited_timestamp ?? ""}`, { source: "history", message, ...(parent ? { parent } : {}) } satisfies Raw);
      }
      if (page.length < 100) return;
      cursor = page.at(-1)!.id;
    }
  }

  /** Discord lists a channel's public archived threads by archive_timestamp, last first: https://docs.discord.com/developers/resources/channel#list-public-archived-threads */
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

  checkText(_to: Address, text: string): string | undefined {
    return refusal(outgoing(this.id, text));
  }

  buttons(_to: Address, _text: string, choices: Choices): true | string {
    return choices.length <= ROWS_MAX * BUTTONS_IN_ROW && choices.every((choice) => [...choice].length <= BUTTON_LABEL_MAX)
      ? true
      : `Discord shows at most ${ROWS_MAX * BUTTONS_IN_ROW} buttons of at most ${BUTTON_LABEL_MAX} characters`;
  }

  /**
   * With a nonce and enforce_nonce, Discord returns the message the same author sent with that nonce in the past few
   * minutes instead of making a new one: https://docs.discord.com/developers/resources/message#create-message-json/form-params
   */
  send(to: Address, text: string, sendId: string, _line?: AutomaticLine, choices?: Choices): Promise<SentMessage> {
    return explained(this.#send(to, text, sendId, choices));
  }

  async #send(to: Address, text: string, sendId: string, choices: Choices | undefined): Promise<SentMessage> {
    const content = outgoing(this.id, text);
    const refused = refusal(content);
    if (refused) throw new NotSent(refused);
    const target = await beforePost(() => explained(this.#target(to)));
    await this.#sink?.sending(this.place(target.place));
    const tries = { mayHaveGone: false };
    const post = () =>
      this.#rest.post(`/channels/${target.thread ?? target.place}/messages`, {
        body: {
          content,
          nonce: createHash("sha256").update(sendId).digest("base64url").slice(0, 25),
          enforce_nonce: true,
          ...(target.reply ? { message_reference: { message_id: target.reply } } : {}),
          ...(choices ? { components: choiceRows(choices) } : {}),
        },
      });
    const message = (await posting.run(tries, () => explained(post())).catch((error: unknown) => {
      throw (tries.mayHaveGone ? Unclear : NotSent).from(error);
    })) as ApiMessage;
    const raw: Raw = { source: "sent", sendId, message, ...(target.thread ? { parent: target.place } : {}) };
    return { message: this.#messageAt(target, message.id), place: this.place(target.place), raw };
  }

  /** Discord's typing indicator expires after 10 seconds: https://docs.discord.com/developers/resources/channel#trigger-typing-indicator */
  readonly working: WorkingSign = { every: 8_000, show: (at, signal) => explained(this.#typing(at, signal)) };

  readonly #typingIn = new Map<Address, string>();

  async #typing(at: Address, signal?: AbortSignal): Promise<void> {
    const rest = this.#typingRest;
    if (!rest) throw new Error(`channel ${this.id} is not started`);
    let channel = this.#typingIn.get(at);
    if (!channel) {
      const target = await this.#target(at, rest);
      channel = target.thread ?? target.place;
      if (this.#typingIn.size >= 100) this.#typingIn.delete(this.#typingIn.keys().next().value!);
      this.#typingIn.set(at, channel);
      if (signal?.aborted) return;
    }
    await rest.post(`/channels/${channel}/typing`);
  }

  /** Discord checks a nonce against "the past few minutes": https://docs.discord.com/developers/resources/message#create-message-json/form-params */
  readonly repeatsDroppedFor = 2 * 60_000;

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

  async #threadOf(id: string, rest = this.#rest): Promise<ApiChannel | undefined> {
    try {
      const channel = await this.#channel(id, rest);
      return THREADS.has(channel.type) ? channel : undefined;
    } catch (error) {
      if (error instanceof DiscordAPIError && (error.status === 404 || error.status === 403)) return undefined;
      throw error;
    }
  }

  react(message: Address, emoji: string, remove: boolean): Promise<void> {
    return explained(this.#react(message, emoji, remove));
  }

  async #react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("channel" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    // The first message of a forum post has the same ID as the post's thread: https://docs.discord.com/developers/topics/threads#creating-threads-in-forum-and-media-channels
    const channel = parsed.thread ?? (FORUMS.has((await this.#channel(parsed.channel)).type) ? parsed.message : parsed.channel);
    const route = `/channels/${channel}/messages/${parsed.message}/reactions/${encodeURIComponent(reactionEmoji(emoji))}/@me` as const;
    if (remove) await this.#rest.delete(route);
    else await this.#rest.put(route);
  }

  /** Discord's attachment URLs carry their own signature: https://docs.discord.com/developers/reference#signed-attachment-cdn-urls */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const url = new URL(file.url ?? "");
    if (url.protocol !== "https:" || !CDN_HOSTS.has(url.hostname)) throw new Error(`not a Discord file URL: ${url.origin}`);
    const response = await download("Discord", url, 30_000, { signal });
    if (!response.ok || !response.body) throw new Error(`Discord answered ${response.status} ${response.statusText}`);
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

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
      const posts = verb === "POST" ? POSTS.exec(request.fullRoute) : null;
      const posted = posts?.[1];
      const asked = { ...request, body, ...(files ? { files } : {}) };
      if (!posts) result = await this.#rest.request(asked);
      else {
        const rest = this.#postingRest;
        if (!rest) throw new NotSent(`channel ${this.id} is not started`);
        if (posted) await this.#sink?.sending(this.place((await this.#locate(posted).catch(() => ({ place: posted }))).place));
        const tries = { mayHaveGone: false };
        result = await posting.run(tries, () => explained(rest.request(asked))).catch((error: unknown) => {
          throw (tries.mayHaveGone ? Unclear : NotSent).from(error);
        });
      }
    }
    return result instanceof ArrayBuffer ? null : result;
  }
}

/** A button sits in an action row or in a section's accessory: https://docs.discord.com/developers/components/reference#button */
function answeredComponents(d: any): unknown[] {
  const user = d.member?.user ?? d.user;
  const name = d.member?.nick || user.global_name || user.username || user.id;
  const mark = (part: Record<string, any>): unknown => {
    if (part.type === ComponentType.Button && onceId(part.custom_id) !== undefined) {
      if (part.custom_id !== d.data.custom_id) return { ...part, disabled: true };
      const suffix = ` — ${name}`;
      const label = (part.label || part.emoji?.name || onceId(part.custom_id)).slice(0, BUTTON_LABEL_MAX - "✓ ".length - suffix.length).toWellFormed();
      return { ...part, disabled: true, label: `✓ ${label}${suffix}` };
    }
    if (part.components) return { ...part, components: part.components.map(mark), ...(part.accessory ? { accessory: mark(part.accessory) } : {}) };
    return part;
  };
  return d.message.components.map(mark);
}

function choiceRows(choices: Choices): unknown[] {
  const buttons = choices.map((label, index) => ({ type: ComponentType.Button, style: ButtonStyle.Secondary, label, custom_id: choiceId(index) }));
  return Array.from({ length: Math.ceil(buttons.length / BUTTONS_IN_ROW) }, (_, row) => ({
    type: ComponentType.ActionRow,
    components: buttons.slice(row * BUTTONS_IN_ROW, (row + 1) * BUTTONS_IN_ROW),
  }));
}

const withoutLists = (d: Record<string, unknown>) => Object.fromEntries(Object.entries(d).filter(([, value]) => !Array.isArray(value)));

function stored(raw: Raw): Raw {
  if (raw.source !== "gateway" || !raw.form?.modal) return raw;
  const { modal: _modal, ...form } = raw.form;
  return { ...raw, form };
}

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

/** The URL of an interaction's answer holds the interaction's token: https://docs.discord.com/developers/interactions/receiving-and-responding#interaction-callback */
function discordError(error: unknown): Error {
  if (error instanceof DiscordAPIError) return new Error(`Discord answered ${error.status}, code ${error.code}: ${error.message}`, { cause: error });
  if (error instanceof HTTPError) return new Error(`Discord answered ${error.status} ${error.message}`, { cause: error });
  // @discordjs/rest throws a RateLimitError, named "RateLimitError[route]" with an empty message, when rejectOnRateLimit says so: https://github.com/discordjs/discord.js/blob/%40discordjs/rest%402.6.3/packages/rest/src/lib/utils/utils.ts#L146-L157 https://github.com/discordjs/discord.js/blob/%40discordjs/rest%402.6.3/packages/rest/src/lib/errors/RateLimitError.ts#L39-L58
  if (error instanceof Error && error.name.startsWith("RateLimitError")) {
    const { retryAfter, route } = error as Error & { retryAfter?: number; route?: string };
    return new Error(`Discord rate limited ${route ?? "the request"}; retry after ${retryAfter ?? "?"} ms`, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

const posting = new AsyncLocalStorage<{ mayHaveGone: boolean }>();

/**
 * The routes that post a message or start a thread: https://docs.discord.com/developers/resources/message#create-message
 * https://docs.discord.com/developers/resources/channel#start-thread-without-message https://docs.discord.com/developers/resources/channel#start-thread-in-forum-or-media-channel
 * https://docs.discord.com/developers/resources/webhook#execute-webhook
 */
const POSTS = /^\/(?:channels\/(\d+)\/messages|channels\/\d+\/threads|webhooks\/\d+\/[^/]+(?:\/slack|\/github)?)$/;

/** @discordjs/rest tries again after a timeout, a reset connection or a 5xx, and throws only the last failure: https://github.com/discordjs/discord.js/blob/%40discordjs/rest%402.6.3/packages/rest/src/lib/handlers/Shared.ts */
const watchedRequest: typeof DefaultRestOptions.makeRequest = async (url, init) => {
  const tries = posting.getStore();
  try {
    const response = await DefaultRestOptions.makeRequest(url, init);
    if (tries && (response.status < 400 || response.status >= 500)) tries.mayHaveGone = true;
    return response;
  } catch (error) {
    if (tries && !notConnected(error)) tries.mayHaveGone = true;
    throw error;
  }
};

async function explained<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw discordError(error);
  }
}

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

/** A thread update event is the thread's channel object, which does not say who changed it: https://docs.discord.com/developers/events/gateway-events#thread-update */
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
  const named = /^:?([\w+-]+):?$/.exec(text);
  if (!named) return text;
  const unicode = defaultEmojiResolver.toDiscord(defaultEmojiResolver.fromSlack(named[1]!));
  if (/^[\w+-]+$/.test(unicode)) throw new Error(`unknown emoji ${text}: give the emoji itself, or name:id for a custom emoji`);
  return unicode;
}

function displayName(user: ApiUser): string {
  return user.global_name || user.username || user.id;
}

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

function quoteOf(message: ApiMessage): { quote?: NonNullable<Happening["quote"]> } {
  const answered = message.referenced_message;
  if (answered === null) return { quote: { deleted: true } };
  if (!answered) return {};
  const text = [answered.content ?? "", ...(answered.message_snapshots ?? []).map((snapshot) => snapshot.message.content ?? "")].filter(Boolean).join("\n\n");
  const author = answered.author ? answered.member?.nick || answered.author.member?.nick || displayName(answered.author) : undefined;
  return { quote: { ...(author ? { author } : {}), ...(text ? { text } : {}) } };
}

function previews(message: ApiMessage, changed: boolean): { previews?: PreviewInfo[] } {
  if (message.embeds === undefined) return {};
  const list = (message.embeds ?? []).flatMap((embed) =>
    embed.type !== "rich" && embed.url
      ? [{ url: embed.url, ...(embed.provider?.name ? { site: embed.provider.name } : {}), ...(embed.title ? { title: embed.title } : {}), ...(embed.description ? { text: embed.description } : {}) }]
      : [],
  );
  return list.length || changed ? { previews: list } : {};
}

function snowflakeAt(ms: number): string {
  return String((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n);
}

function timeOf(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

function noAccess(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.status === 403;
}

function noneWithoutAccess(error: unknown): ApiChannel[] {
  if (noAccess(error)) return [];
  throw error;
}
