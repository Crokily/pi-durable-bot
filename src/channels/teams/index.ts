import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { TeamsFormatConverter } from "@chat-adapter/teams";
import type { InvokeResponse } from "@microsoft/teams.api";
import { convertEmojiPlaceholders } from "chat";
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
  PlaceKind,
  SentMessage,
  WorkingSign,
} from "../../core/channel.ts";
import { nestedOf } from "../../core/channel.ts";
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";
import { onceId } from "../../core/forms.ts";
import { linkBareUrls } from "../markdown.ts";
import { quietLogger, RouteAdapter, type SocketConnection, type SocketHandlers, TeamsApp, useSocketConnections } from "./sdk.ts";

// Addresses (only this file parses them). Teams IDs have ":", "@" and ";" but no "/", so "/" separates the parts:
//   place               <id>:#<conversation ID>                       teams:#19:abc@thread.tacv2  (a channel; a group chat
//                                                                      is 19:…@thread.v2, a DM a:…)
//   message             <id>:#<conversation ID>/<message ID>          teams:#19:abc@thread.v2/1731800000000
//   message in a thread <id>:#<channel ID>/<root ID>/<message ID>     a reply in a channel's thread
//   person              <id>:@<Microsoft Entra object ID>             teams:@6f1c…; the bot itself, and a person whose
//                                                                      object ID Teams did not give, by their Teams ID
//                                                                      (28:… for the bot, 29:… for a person)
// A thread is its first message, as in Slack: <id>:#<channel ID>/<root ID>. Teams gives a channel's events the
// conversation ID with ";messageid=<root ID>"; the address has the root as its own part. A chat's thread (its reply
// chain) is its root message too, <id>:#<chat ID>/<root ID>, but a message in it keeps its chat address
// <id>:#<chat ID>/<message ID>: Graph gives chat messages without their thread, and a message has one address.
// The tenant is the env file's, so it is in no address.

/**
 * What the inbox stores for this channel. activity: an activity as Teams sent it, with when it came. history: a
 * message that the backfill read from Microsoft Graph, in the conversation it is in, with where that backfill started.
 * sent: a message this channel posted, with the Markdown the bot wrote and the send ID, when it came from send.
 */
type Raw =
  | { source: "activity"; at: number; activity: Activity }
  | { source: "history"; conversation: string; message: GraphMessage; since?: number }
  | { source: "sent"; sendId?: string; markdown?: string; activity: Activity; edited?: boolean };

type Activity = Record<string, any>;

interface Account {
  id?: string;
  name?: string;
  aadObjectId?: string;
}

/** A chatMessage's attachment (https://learn.microsoft.com/graph/api/resources/chatmessageattachment). */
interface GraphAttachment {
  id?: string | null;
  contentType?: string;
  contentUrl?: string | null;
  content?: string | null;
  name?: string | null;
}

/** A chatMessage of Microsoft Graph (https://learn.microsoft.com/graph/api/resources/chatmessage). */
interface GraphMessage {
  id: string;
  replyToId?: string | null;
  messageType?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string | null;
  lastEditedDateTime?: string | null;
  deletedDateTime?: string | null;
  chatId?: string | null;
  channelIdentity?: { teamId?: string; channelId?: string } | null;
  from?: { user?: { id?: string; displayName?: string } | null; application?: { id?: string; displayName?: string } | null } | null;
  body?: { contentType?: string; content?: string };
  /**
   * A reply with a quote has the quoted message as one, of contentType messageReference, with that message's ID, and in
   * its content (JSON) a preview of it and who sent it.
   */
  attachments?: GraphAttachment[];
  mentions?: { mentioned?: { user?: { id?: string } | null; application?: { id?: string } | null } }[];
  /** A root message's replies, with $expand=replies. */
  replies?: GraphMessage[];
  "replies@odata.nextLink"?: string;
}

/** What the channel learned about a conversation from its events: what Graph and sending need later, also after a restart. */
interface Conversation {
  type?: string;
  serviceUrl?: string;
  name?: string;
  channelName?: string;
  tenant?: string;
  team?: { id?: string; aadGroupId?: string; name?: string };
  /**
   * The chat that contains the conversation, as its events name it in channelData.chat.id, when that is not the
   * conversation's own ID: a reply chain is sent to it, as Microsoft asks (agent-chat-threads).
   */
  chat?: string;
}

/** What the channel keeps between starts, in a file in the bot's folder. */
interface State {
  conversations: Record<string, Conversation>;
  /** By Entra object ID: the person's Teams ID (29:…) and name. */
  people: Record<string, { id?: string; name?: string }>;
  /** The DM conversation with each person, by Entra object ID or Teams ID. */
  dms: Record<string, string>;
  /**
   * By conversation: where a backfill began that has not ended well. Live messages do not move it; the next backfill
   * starts from it at the latest, and only a whole reading of the place removes it.
   */
  recovering: Record<string, number>;
}

/**
 * Where a message is: its conversation, and the root of its thread: root in a channel, part of a message's address;
 * chain in a chat (its reply chain), which is not.
 */
interface Where {
  conversation: string;
  root?: string;
  chain?: string;
}

/** An address taken apart. */
type Parsed = { conversation: string; root?: string; message?: string } | { user: string };

/** For tests: other addresses for Microsoft's services, a token, Socket Mode's sockets, and shorter waits. */
export interface TeamsEndpoints {
  /** Microsoft Graph, with its version: https://graph.microsoft.com/v1.0. */
  graph?: string;
  /** Where to send when no event gave a service URL. */
  serviceUrl?: string;
  /** Instead of signing in with the client secret. */
  token?: (scope: string | string[], tenantId?: string) => string | Promise<string>;
  socket?: (handlers: SocketHandlers) => SocketConnection;
  /** In ms: how long one try of a request may take, and how long a request is tried again. */
  timeouts?: { request?: number; retry?: number };
}

export interface TeamsOptions {
  /** The env file with CLIENT_ID, CLIENT_SECRET and TENANT_ID. */
  secrets?: string;
  /** socket: Socket Mode (the default); http: Teams posts to the page server. */
  mode: "socket" | "http";
  /**
   * Only for Microsoft 365 Agents Playground on this computer: requests without Microsoft's signature, on a server of
   * the channel's own at 127.0.0.1, never on the page server. It takes no secrets, so no token is ever sent.
   */
  playground: boolean;
  /** The playground's port on 127.0.0.1: 3978, where the Playground looks by default; 0 for any free one. */
  port?: number;
}

/** About 28 KB is the largest message Teams takes (Microsoft Learn: "Send and receive messages"); counted as UTF-8. */
const MAX_BYTES = 28_000;
/** Teams' Bot Connector, where a message goes when no event has given its service URL yet. */
const DEFAULT_SERVICE_URL = "https://smba.trafficmanager.net/teams";
const GRAPH = "https://graph.microsoft.com/v1.0";
/** Responses worth trying again, as Microsoft's rate-limit page says: too many requests, and the service busy. */
const RETRY_STATUS = new Set([412, 429, 502, 503, 504]);
/** A request is tried again until a try fails a minute or more after the first began, as on Slack. */
const RETRY_MS = 60_000;
/** One try of a request, its token included. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Where Microsoft 365 Agents Playground sends by default: http://localhost:3978/api/messages. */
const PLAYGROUND_PORT = 3978;
const PLAYGROUND_PATH = "/api/messages";
const MAX_PLAYGROUND_BODY = 1024 * 1024;
/** Activities that are not stored: nobody needs them. */
const SKIPPED = new Set(["typing"]);
/**
 * The reactions Teams lets a bot set, by the emoji and the names people give them. Teams takes other reaction IDs as
 * well (as "<code point>_<name>", for example 1f440_eyes), which pass as they are.
 */
const REACTIONS: Record<string, string> = {
  "👍": "like",
  "❤️": "heart",
  "❤": "heart",
  "😆": "laugh",
  "😮": "surprised",
  "😢": "sad",
  "😠": "angry",
  "👀": "1f440_eyes",
  "✅": "2705_whiteheavycheckmark",
  "🚀": "launch",
  "📌": "1f4cc_pushpin",
};
const REACTION_NAMES: Record<string, string> = {
  like: "like",
  thumbsup: "like",
  "+1": "like",
  heart: "heart",
  laugh: "laugh",
  laughing: "laugh",
  surprised: "surprised",
  open_mouth: "surprised",
  sad: "sad",
  cry: "sad",
  angry: "angry",
  eyes: "1f440_eyes",
  white_check_mark: "2705_whiteheavycheckmark",
  rocket: "launch",
  launch: "launch",
  pushpin: "1f4cc_pushpin",
};
const REACTION_EMOJI: Record<string, string> = Object.fromEntries(Object.entries(REACTIONS).filter(([emoji]) => emoji !== "❤").map(([emoji, id]) => [id, emoji]));
/** Headers that a proxy adds: a request with one came from outside this computer. */
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip", "tailscale-user-login"];

/** Chat SDK's Teams converter: Markdown as Teams' Markdown, and Teams' HTML as Markdown. */
const converter = new TeamsFormatConverter();

const SECRET_KEYS = ["CLIENT_ID", "CLIENT_SECRET", "TENANT_ID"] as const;

function channelOptions(config: ChannelConfig): TeamsOptions {
  const mode = config.mode ?? "socket";
  if (mode !== "socket" && mode !== "http") throw new Error(`channel ${config.id}: "mode" must be "socket" (the default) or "http"`);
  const playground = config.playground === true;
  if (config.playground !== undefined && typeof config.playground !== "boolean") throw new Error(`channel ${config.id}: "playground" must be true or false`);
  if (playground && mode !== "http") throw new Error(`channel ${config.id}: "playground" needs "mode": "http"`);
  if (playground && config.secrets !== undefined) throw new Error(`channel ${config.id}: "playground" takes no "secrets": it is only for Agents Playground on this computer, never with a real app`);
  if (!playground && config.port !== undefined) throw new Error(`channel ${config.id}: "port" is only for "playground"`);
  if (config.port !== undefined && !(Number.isInteger(config.port) && (config.port as number) >= 0 && (config.port as number) < 65536)) throw new Error(`channel ${config.id}: "port" must be a port number`);
  if (!playground && typeof config.secrets !== "string") throw new Error(`channel ${config.id}: "secrets" must name the env file with CLIENT_ID, CLIENT_SECRET and TENANT_ID`);
  return { ...(typeof config.secrets === "string" ? { secrets: expandHome(config.secrets) } : {}), mode, playground, ...(typeof config.port === "number" ? { port: config.port } : {}) };
}

export function validateChannel(config: ChannelConfig): void {
  const { secrets } = channelOptions(config);
  if (secrets) readSecrets(secrets, SECRET_KEYS);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter {
  return new TeamsChannel(config.id, channelOptions(config), env);
}

export class TeamsChannel implements ChannelAdapter {
  readonly id: string;
  readonly #options: TeamsOptions;
  readonly #env: ChannelEnv;
  readonly #endpoints: TeamsEndpoints;
  readonly #graph: string;
  readonly #stateFile: string;
  #state: State;
  #app?: TeamsApp;
  #sink?: ChannelSink;
  #route?: { path: string; close(): void };
  /** Playground mode's own server, on 127.0.0.1. */
  #playground?: { server: Server; url: string };
  #clientId?: string;
  #tenantId?: string;
  /** The bot's Teams ID, 28:<client ID>. */
  #botId?: string;
  /** Activities are stored one after another, in the order they came. */
  #storing: Promise<unknown> = Promise.resolve();
  #refilling: Promise<void> = Promise.resolve();
  /** The backfills that run: stop waits for them. */
  readonly #backfills = new Set<Promise<unknown>>();
  /** Aborted by stop: requests, their waits and the backfill end. */
  #stopping = new AbortController();
  /** When each region's socket dropped, in Unix ms: where the backfill after its reconnect starts. */
  readonly #droppedAt = new Map<string, number>();
  /** Where the backfill starts in each known place, by conversation: read before the channel connects. */
  #starts = new Map<string, number>();
  /** The token being got, for each kind, and when it began. */
  readonly #tokens = new Map<"bot" | "graph", { work: Promise<string | undefined>; started: number }>();

  constructor(id: string, options: TeamsOptions, env: ChannelEnv, endpoints: TeamsEndpoints = {}) {
    this.id = id;
    this.#options = options;
    this.#env = env;
    this.#endpoints = endpoints;
    this.#graph = endpoints.graph ?? GRAPH;
    // What playground mode learns comes from requests nobody signed: never mixed with a real app's.
    this.#stateFile = join(env.botDir, "channels", options.playground ? `${id}.playground.json` : `${id}.json`);
    this.#state = readState(this.#stateFile);
  }

  get me(): PersonInfo | undefined {
    return this.#botId ? { address: this.person(this.#botId), name: this.#env.botName, bot: true } : undefined;
  }

  /** The path Teams posts to in HTTP mode, once started. */
  get path(): string | undefined {
    return this.#route?.path;
  }

  /** Where Agents Playground posts to in playground mode, once started. */
  get playgroundUrl(): string | undefined {
    return this.#playground?.url;
  }

  // ---- Connect ----

  /**
   * Connect: in Socket Mode, open the sockets (the SDK keeps them open and reconnects by itself); in HTTP mode, serve
   * the channel's path on the page server; in playground mode, serve Agents Playground on 127.0.0.1. Every activity is
   * stored before Teams gets its answer.
   */
  async start(sink: ChannelSink): Promise<void> {
    const { mode, playground } = this.#options;
    if (playground && this.#options.secrets) throw new Error(`channel ${this.id}: playground mode takes no secrets`);
    this.#stopping = new AbortController();
    this.#droppedAt.clear();
    const secrets = this.#options.secrets ? readSecrets(this.#options.secrets, SECRET_KEYS) : undefined;
    this.#clientId = secrets?.CLIENT_ID;
    this.#tenantId = secrets?.TENANT_ID;
    if (this.#clientId) this.#botId = `28:${this.#clientId}`;
    this.#sink = sink;
    this.#starts = new Map();
    for (const place of await sink.places()) {
      const parsed = this.#tryParse(place);
      if (!parsed || !("conversation" in parsed)) continue;
      const newest = await sink.newestMessage(place);
      const message = newest ? this.#tryParse(newest) : undefined;
      const at = message && "message" in message ? messageTime(message.message) : undefined;
      if (at !== undefined) this.#starts.set(parsed.conversation, at);
    }
    const app = new TeamsApp((activity) => this.#receive(sink, activity), {
      // A test's token, in place of the secret: the SDK would sign in with a secret first.
      ...(secrets ? { clientId: secrets.CLIENT_ID, tenantId: secrets.TENANT_ID, ...(this.#endpoints.token ? { token: this.#endpoints.token } : { clientSecret: secrets.CLIENT_SECRET }) } : {}),
      logger: quietLogger(sink.log),
      serviceUrl: this.#endpoints.serviceUrl ?? DEFAULT_SERVICE_URL,
      ...(mode === "socket" ? { socketMode: true } : { httpServerAdapter: new RouteAdapter(), dangerouslyAllowUnauthenticatedRequests: playground }),
    });
    this.#app = app;
    if (mode === "socket") {
      if (this.#endpoints.socket) useSocketConnections(app, this.#endpoints.socket);
      // Each region has its own socket, which drops and comes back on its own.
      app.socketMode?.events.on("disconnected", ({ geo, error, terminal }) => {
        if (!this.#droppedAt.has(geo)) this.#droppedAt.set(geo, Date.now());
        sink.log(terminal ? "Teams refused the socket, and it will not reconnect" : "socket dropped", { region: geo, ...(error ? { error: error.message } : {}) });
      });
      app.socketMode?.events.on("reconnected", ({ geo }) => {
        // Teams is not known to keep events while a socket is down: read what came meanwhile, from a minute before the drop.
        const since = (this.#droppedAt.get(geo) ?? Date.now()) - 60_000;
        this.#droppedAt.delete(geo);
        sink.log("socket reconnected", { region: geo });
        this.#recover(sink, () => since).catch((error) => sink.log("backfill failed", { error: String(error) }));
      });
      try {
        await app.start();
      } catch (error) {
        throw new Error(`Teams did not open the socket (Socket Mode): ${errorText(error)}. If the app was made without Socket Mode, set "mode": "http" (the teams-channel skill says how).`, { cause: error });
      }
      return;
    }
    await app.initialize();
    const adapter = app.server.adapter as RouteAdapter;
    if (playground) {
      this.#playground = await this.#servePlayground(adapter);
      sink.log("taking Agents Playground requests, only from this computer", { endpoint: this.#playground.url });
      return;
    }
    const http = this.#env.http;
    if (!http) throw new Error(`channel ${this.id}: HTTP mode needs Pots' page server`);
    this.#route = http.serve((request) => this.#request(request, adapter));
    const base = http.publicUrl();
    sink.log("taking Teams requests", {
      path: this.#route.path,
      ...(base ? { endpoint: `${base.replace(/\/+$/, "")}${this.#route.path}` } : { problem: "settings.json has no publicUrl, so Teams cannot reach this computer" }),
    });
  }

  /**
   * Take no more activities, end the requests and backfills that run, and wait for them and for the activities already
   * taken to be stored.
   */
  async stop(): Promise<void> {
    this.#stopping.abort(new Error(`channel ${this.id} stopped`));
    this.#route?.close();
    this.#route = undefined;
    const playground = this.#playground;
    this.#playground = undefined;
    if (playground) {
      playground.server.closeAllConnections();
      await new Promise<void>((resolve) => playground.server.close(() => resolve()));
    }
    const app = this.#app;
    this.#app = undefined;
    this.#tokens.clear();
    await app?.stop().catch(() => {});
    await Promise.allSettled([...this.#backfills]);
    await this.#storing.catch(() => {});
  }

  /** Keep a backfill until it ends, for stop. */
  #track<T>(work: Promise<T>): Promise<T> {
    this.#backfills.add(work);
    void work.finally(() => this.#backfills.delete(work)).catch(() => {});
    return work;
  }

  /**
   * Playground mode's server: the playground port on 127.0.0.1, which nothing outside this computer reaches. A request
   * must name this computer as its host (a page that points a name of its own at 127.0.0.1 cannot send), come from no
   * proxy and no browser page, and be JSON.
   */
  async #servePlayground(adapter: RouteAdapter): Promise<{ server: Server; url: string }> {
    const server = createServer((incoming, response) => {
      void this.#playgroundRequest(incoming, adapter).then(
        (answer) => {
          response.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" });
          response.end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
        },
        () => {
          response.writeHead(500).end();
        },
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#options.port ?? PLAYGROUND_PORT, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    return { server, url: `http://127.0.0.1:${port}${PLAYGROUND_PATH}` };
  }

  async #playgroundRequest(incoming: IncomingMessage, adapter: RouteAdapter): Promise<ChannelResponse> {
    const refuse = (status: number, error: string): ChannelResponse => {
      incoming.resume();
      return { status, body: { error } };
    };
    if ((incoming.url ?? "").split("?")[0] !== PLAYGROUND_PATH) return refuse(404, "not found");
    const host = (incoming.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    const local = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    if (!local || PROXY_HEADERS.some((name) => incoming.headers[name] !== undefined) || incoming.headers.origin !== undefined) {
      return refuse(403, "playground mode takes requests only from this computer");
    }
    if (!/^application\/json\b/i.test(incoming.headers["content-type"] ?? "")) return refuse(415, "send JSON");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += (chunk as Buffer).length;
      if (size > MAX_PLAYGROUND_BODY) return { status: 413, body: { error: "too large" } };
      chunks.push(chunk as Buffer);
    }
    return this.#request({ method: incoming.method ?? "GET", headers: incoming.headers, body: Buffer.concat(chunks), url: incoming.url ?? "/" }, adapter);
  }

  /**
   * A request in HTTP mode, from the page server or (in playground mode) the channel's own server: the SDK checks
   * Microsoft's signature, except in playground mode, then #receive runs.
   */
  async #request(request: ChannelRequest, adapter: RouteAdapter): Promise<ChannelResponse> {
    if (request.method !== "POST") return { status: 405, body: { error: "Use POST." } };
    let body: unknown;
    try {
      body = JSON.parse(request.body.toString("utf8"));
    } catch {
      return { status: 400, body: { error: "not JSON" } };
    }
    if (!adapter.handler) return { status: 503, body: { error: "not ready" } };
    const headers = Object.fromEntries(Object.entries(request.headers).filter((entry): entry is [string, string | string[]] => entry[1] !== undefined));
    const answer = await adapter.handler({ body, headers });
    return { status: answer.status, ...(answer.body !== undefined ? { body: answer.body } : {}) };
  }

  /**
   * One activity from Teams: learn what sending and Graph need from it, store it, then answer. A store that fails
   * throws, and Teams gets an error. A click on a card (an invoke) gets "OK" as soon as it is stored. A single-use
   * card changes by PUT alongside that answer, not just in the response to the one person who clicked.
   */
  async #receive(sink: ChannelSink, activity: Activity): Promise<InvokeResponse> {
    if (SKIPPED.has(activity.type)) return { status: 200 };
    this.#learn(activity);
    const eventId = activityEventId(activity);
    const where = whereOf(activity);
    const execute = activity.type === "invoke" && activity.name === "adaptiveCard/action" && activity.value?.trigger !== "automatic";
    const submit = activity.type === "message" && !activity.text;
    const id = execute ? onceId(activity.value?.action?.verb) : submit ? onceId(activity.value?.button_id) : undefined;
    const once = where && activity.replyToId && id !== undefined ? {
      message: this.#messageAt(where, activity.replyToId), place: this.place(where.conversation),
      thread: this.#threadAt(where), person: this.#personOf(activity.from).person?.address,
    } : undefined;
    const stored = this.#storing.then(() => sink.receive(eventId, { source: "activity", at: Date.now(), activity } satisfies Raw, once));
    this.#storing = stored.catch(() => {});
    try {
      const press = await stored;
      if (press === "first" && once && id !== undefined) {
        void this.#markAnswer(sink, activity, once.message, id).catch((error: unknown) => sink.log("card not changed", { message: once.message, error: String(error) }));
      }
    } catch (error) {
      sink.log("activity not stored; Teams gets an error", { event: eventId, error: String(error) });
      throw error;
    }
    if (activity.type === "invoke" && activity.name === "adaptiveCard/action") {
      return { status: 200, body: { statusCode: 200, type: "application/vnd.microsoft.activity.message", value: "OK" } };
    }
    return { status: 200 };
  }

  /** Teams sends the values, not the card. Change the copy we posted, leaving the rest of the message in place. */
  async #markAnswer(sink: ChannelSink, click: Activity, message: Address, id: string): Promise<void> {
    const [original] = await sink.logged(message, "own") as Activity[];
    if (!original?.attachments) throw new Error("no card in the log");
    const { id: _id, conversation: _conversation, from: _from, timestamp: _at, replyToId: _reply, ...messageBody } = structuredClone(original);
    const by = this.#personOf(click.from).person;
    const name = by?.name ?? click.from?.id ?? by?.address;
    let found = false;
    // Also visit ActionSets in the body, not arbitrary data the bot attached to a button.
    const mark = (node: any): void => {
      if (Array.isArray(node)) return node.forEach(mark);
      if (!node || typeof node !== "object") return;
      const choice = node.type === "Action.Execute" ? onceId(node.verb) : node.type === "Action.Submit" ? onceId(node.data?.button_id) : undefined;
      if (choice !== undefined) {
        node.isEnabled = false;
        if (choice === id) {
          node.title = `✓ ${node.title ?? id} — ${name}`;
          found = true;
        }
      }
      mark(node.actions);
      mark(node.body);
      mark(node.columns);
      mark(node.items);
      mark(node.card);
      mark(node.rows);
      mark(node.cells);
    };
    for (const attachment of messageBody.attachments) {
      if (attachment.contentType !== "application/vnd.microsoft.card.adaptive") continue;
      if (typeof attachment.content === "string") attachment.content = JSON.parse(attachment.content);
      mark(attachment.content);
    }
    if (!found) throw new Error("the log has no such button on this card");
    await this.call(`PUT /v3/conversations/${click.conversation.id}/activities/${click.replyToId}`, messageBody);
  }

  /** What an activity tells about its conversation and its people, kept for sending, names and Graph. */
  #learn(activity: Activity): void {
    const before = JSON.stringify(this.#state);
    const recipient = activity.recipient as Account | undefined;
    // Teams gives the bot's ID as 28:<client ID>; Agents Playground gives an ID of its own.
    if (!this.#botId && recipient?.id && (recipient.id.startsWith("28:") || this.#options.playground)) this.#botId = recipient.id;
    const where = whereOf(activity);
    if (where) {
      const conversation = (this.#state.conversations[where.conversation] ??= {});
      const data = activity.channelData ?? {};
      if (activity.conversation?.conversationType) conversation.type = activity.conversation.conversationType;
      if (typeof activity.serviceUrl === "string") conversation.serviceUrl = activity.serviceUrl.replace(/\/+$/, "");
      const tenant = activity.conversation?.tenantId ?? data.tenant?.id;
      if (tenant) conversation.tenant = tenant;
      if (activity.conversation?.name) conversation.name = activity.conversation.name;
      const chat: unknown = data.chat?.id;
      if (typeof chat === "string" && chat && chat !== where.conversation) conversation.chat = chat;
      if (data.team?.id) {
        conversation.team = {
          ...conversation.team,
          id: data.team.id,
          ...(data.team.aadGroupId ? { aadGroupId: data.team.aadGroupId } : {}),
          ...(data.team.name ? { name: data.team.name } : {}),
        };
      }
      // channelData.channel is the channel the event is about: a new or renamed one comes in the General channel. The
      // General channel has the team's ID, and Teams gives it no name.
      const named = data.channel?.id ? (this.#state.conversations[data.channel.id] ??= {}) : undefined;
      if (named && data.channel.name) named.channelName = data.channel.name;
      if (named && data.team && named !== conversation) named.team = { ...conversation.team };
      if (where.conversation === data.team?.id) conversation.channelName ??= "General";
      // The team's Entra group ID, for Graph, comes with some events only: every channel of the team gets it.
      if (data.team?.id && data.team.aadGroupId) this.#knowTeam(data.team.id, data.team.aadGroupId);
      const from = activity.from as Account | undefined;
      if (conversation.type === "personal" && from?.id && from.id !== this.#botId) {
        this.#state.dms[from.aadObjectId ?? from.id] = where.conversation;
        if (from.name) conversation.name = from.name;
      }
    }
    for (const account of [activity.from, ...(activity.membersAdded ?? [])] as (Account | undefined)[]) {
      if (!account?.aadObjectId || account.id === this.#botId) continue;
      const person = (this.#state.people[account.aadObjectId] ??= {});
      if (account.id) person.id = account.id;
      if (account.name) person.name = account.name;
    }
    if (JSON.stringify(this.#state) !== before) this.#save();
  }

  /** A team's Entra group ID, for every conversation of the team the channel knows. */
  #knowTeam(team: string, group: string): void {
    for (const conversation of Object.values(this.#state.conversations)) {
      if (conversation.team?.id === team) conversation.team = { ...conversation.team, aadGroupId: group };
    }
  }

  #save(): void {
    try {
      writeState(this.#stateFile, this.#state, 2);
    } catch (error) {
      this.#env.log("could not keep what the channel learned", { error: String(error) });
    }
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  // ---- Addresses ----

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "conversation" in parsed ? this.place(parsed.conversation) : undefined;
  }

  place(conversation: string): Address {
    return `${this.id}:#${conversation}`;
  }

  person(id: string): Address {
    return `${this.id}:@${id}`;
  }

  /** A message's address. A root message of a channel's thread is the thread's address. */
  #messageAt(where: Where, message: string): Address {
    if (!where.root || where.root === message) return `${this.id}:#${where.conversation}/${message}`;
    return `${this.id}:#${where.conversation}/${where.root}/${message}`;
  }

  #threadAt(where: Where): Address | undefined {
    const root = where.root ?? where.chain;
    return root ? `${this.id}:#${where.conversation}/${root}` : undefined;
  }

  #parse(address: Address): Parsed {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#([^/\s]+)(?:\/([^/\s]+))?(?:\/([^/\s]+))?$/.exec(rest);
    if (place) {
      if (place[3]) return { conversation: place[1]!, root: place[2]!, message: place[3] };
      return { conversation: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    }
    const person = /^@([^/\s]+)$/.exec(rest);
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
    if (raw.source === "history") return this.#history(raw.conversation, raw.message, raw.since);
    if (raw.source === "sent") return this.#sent(raw);
    const { activity, at } = raw;
    const where = whereOf(activity);
    const time = Date.parse(activity.timestamp ?? "");
    const when = Number.isFinite(time) ? time : at;
    switch (activity.type) {
      case "message":
        if (!where) return [];
        return activity.value !== undefined && !activity.text ? [this.#submit(activity, where, when)] : [this.#message("message", activity, where, when)];
      case "messageUpdate":
        return where ? [this.#message("edit", activity, where, when)] : [];
      case "messageDelete":
        if (!where || !activity.id) return [];
        return [{ kind: "delete", at: when, place: this.#placeInfo(where.conversation), message: this.#messageAt(where, activity.id), ...this.#thread(where), fromMe: false, raw: activity }];
      case "messageReaction":
        return where ? this.#reactions(activity, where, when) : [];
      case "conversationUpdate":
        return where ? this.#conversationUpdate(activity, where, when) : [];
      case "installationUpdate": {
        const added = String(activity.action ?? "").startsWith("add");
        const place = where ? this.#placeInfo(where.conversation) : undefined;
        return [
          {
            kind: added ? "join" : "leave",
            at: when,
            ...(place ? { place } : {}),
            ...this.#meAsPerson(),
            fromMe: false,
            text: `${added ? "the app was added to" : "the app was removed from"} ${place?.name ? `"${place.name}"` : "this place"}${activity.from?.name ? ` by ${activity.from.name}` : ""}`,
            raw: activity,
          },
        ];
      }
      case "invoke":
        return [this.#invoke(activity, where, when)];
      default:
        if (!where) return [];
        return [{ kind: "system", at: when, place: this.#placeInfo(where.conversation), ...this.#personOf(activity.from), fromMe: false, text: `Teams activity ${activity.type}${activity.name ? ` ${activity.name}` : ""}`, raw: activity }];
    }
  }

  /** A message or an edit, as an activity gives it. */
  #message(kind: "message" | "edit", activity: Activity, where: Where, at: number): Happening {
    const mentioned = (activity.entities ?? []).filter((entity: any) => entity?.type === "mention" && entity.mentioned?.id);
    const from = activity.from as Account | undefined;
    const thread = this.#threadAt(where);
    const isReply = thread !== undefined && (where.root ?? where.chain) !== activity.id;
    const { text, quoted: inHtml } = activityText(activity);
    const shown = activityQuote(activity);
    const quoted = inHtml ?? shown?.id;
    return {
      kind,
      at,
      place: this.#placeInfo(where.conversation),
      message: this.#messageAt(where, activity.id),
      ...(kind === "edit" && activity.channelData?.eventType === "undeleteMessage" ? { restored: true } : {}),
      ...(isReply ? { thread, ...(kind === "message" ? { threadRoot: thread } : {}) } : {}),
      // A reply with a quote: the message it answers, in the same chat or thread, and the quote's author and preview.
      ...(quoted ? { replyTo: this.#messageAt(where, quoted) } : {}),
      ...(shown?.quote ? { quote: shown.quote } : {}),
      ...this.#personOf(from),
      fromMe: from?.id !== undefined && from.id === this.#botId,
      mentionsMe: mentioned.some((entity: any) => entity.mentioned.id === (activity.recipient?.id ?? this.#botId)),
      text,
      mentions: mentioned.filter((entity: any) => entity.mentioned.id !== this.#botId).map((entity: any) => this.person(this.#personId(entity.mentioned))),
      ...activityFiles(activity),
      raw: activity,
      ...this.#nested(activity),
    };
  }

  /**
   * The messages a reply with a quote answers, which Teams copies into the reply's HTML (and its plain text) or into a
   * quotedReply entity, unless they are the bot's own: their authors, and the activity with each quote cut to its ID,
   * author and time. A plain text that holds an HTML quote, mixed with the reply's own words, goes; the HTML keeps them.
   */
  #nested(activity: Activity): { nested?: NonNullable<Happening["nested"]> } {
    // The quotes by the quoted message's ID: the same quote in the HTML, the text and an entity is one, with the author
    // that one of them names.
    const quotes = new Map<string, string | undefined>();
    const unnamed: (string | undefined)[] = [];
    const quote = (id: string | undefined, mri: string | undefined) => {
      if (id === undefined) unnamed.push(mri);
      else quotes.set(id, quotes.get(id) ?? mri);
    };
    const cut = (html: string) => {
      const found = cutQuotes(html);
      for (const each of found?.quotes ?? []) quote(each.id, each.mri);
      return found?.html;
    };
    const raw: Activity = { ...activity };
    let inHtml = false;
    if (Array.isArray(activity.attachments)) {
      raw.attachments = activity.attachments.map((attachment: any) => {
        const html = attachment?.contentType === "text/html" && typeof attachment.content === "string" ? cut(attachment.content) : undefined;
        inHtml ||= html !== undefined;
        return html === undefined ? attachment : { ...attachment, content: html };
      });
    }
    const text = typeof activity.text === "string" ? cut(activity.text) : undefined;
    if (text !== undefined) raw.text = text;
    else if (inHtml) delete raw.text;
    if (Array.isArray(activity.entities)) {
      raw.entities = activity.entities.map((entity: any) => {
        if (entity?.type !== "quotedReply" || !entity.quotedReply) return entity;
        const { messageId, senderId, senderName, time } = entity.quotedReply;
        quote(messageId === undefined ? undefined : String(messageId), senderId);
        return { ...entity, quotedReply: { messageId, senderId, senderName, time } };
      });
    }
    const authors = [...quotes.values(), ...unnamed].filter((mri) => mri === undefined || mri !== this.#botId).map((mri) => this.#quotedPerson(mri));
    return nestedOf(authors, raw);
  }

  /** The address of a quote's author, from the ID Teams writes in it: 8:orgid:<Entra object ID>, or a Teams ID. */
  #quotedPerson(mri: string | undefined): Address | undefined {
    if (!mri) return undefined;
    const entra = /^8:orgid:(.+)$/.exec(mri)?.[1];
    return this.person(entra ?? this.#personId({ id: mri }));
  }

  /** A click on an Action.Submit button of a card: a message with the card's values and no text. */
  #submit(activity: Activity, where: Where, at: number): Happening {
    const id = onceId(activity.value?.button_id);
    const value = id === undefined ? activity.value : { ...activity.value, button_id: id };
    return {
      kind: "interaction",
      at,
      place: this.#placeInfo(where.conversation),
      ...(activity.replyToId ? { message: this.#messageAt(where, activity.replyToId) } : {}),
      ...this.#thread(where),
      ...this.#personOf(activity.from),
      fromMe: false,
      text: `clicked a card's Action.Submit button${valuesText(value)}`,
      raw: activity,
    };
  }

  /** An invoke: a click on a card's Action.Execute button, or another request of Teams to the app. */
  #invoke(activity: Activity, where: Where | undefined, at: number): Happening {
    const action = activity.value?.action ?? {};
    const text =
      activity.name === "adaptiveCard/action"
        ? `clicked card button${action.title ? ` "${action.title}"` : ""}${action.verb ? ` (verb ${onceId(action.verb) ?? action.verb})` : ""}${valuesText(action.data)}`
        : `Teams sent the request ${activity.name ?? "invoke"}${valuesText(activity.value)}`;
    return {
      kind: "interaction",
      at,
      ...(where ? { place: this.#placeInfo(where.conversation) } : {}),
      ...(where && activity.replyToId ? { message: this.#messageAt(where, activity.replyToId) } : {}),
      ...(where ? this.#thread(where) : {}),
      ...this.#personOf(activity.from),
      fromMe: false,
      text,
      raw: activity,
    };
  }

  /** Reactions: Teams sends them only on the bot's own messages. */
  #reactions(activity: Activity, where: Where, at: number): Happening[] {
    if (!activity.replyToId) return [];
    const happenings: Happening[] = [];
    for (const [list, kind] of [
      [activity.reactionsAdded, "reaction_added"],
      [activity.reactionsRemoved, "reaction_removed"],
    ] as const) {
      for (const reaction of (list ?? []) as { type?: string }[]) {
        happenings.push({
          kind,
          at,
          place: this.#placeInfo(where.conversation),
          message: this.#messageAt(where, activity.replyToId),
          ...this.#thread(where),
          ...this.#personOf(activity.from),
          fromMe: activity.from?.id === this.#botId,
          text: REACTION_EMOJI[reaction.type ?? ""] ?? reaction.type ?? "?",
          raw: activity,
        });
      }
    }
    return happenings;
  }

  /** People who joined or left, the bot added or removed, and changes to a team, its channels or a chat. */
  #conversationUpdate(activity: Activity, where: Where, at: number): Happening[] {
    const place = this.#placeInfo(where.conversation);
    const happenings: Happening[] = [];
    for (const [list, kind] of [
      [activity.membersAdded, "join"],
      [activity.membersRemoved, "leave"],
    ] as const) {
      for (const member of (list ?? []) as Account[]) {
        const mine = member.id === this.#botId || member.id === activity.recipient?.id;
        happenings.push({
          kind,
          at,
          place,
          ...(mine ? this.#meAsPerson() : this.#personOf(member)),
          fromMe: false,
          ...(mine ? { text: `${kind === "join" ? "added to" : "removed from"} ${place.name ? `"${place.name}"` : "this place"}` } : {}),
          raw: activity,
        });
      }
    }
    const event = activity.channelData?.eventType as string | undefined;
    const text = event ? updateText(event, activity) : activity.topicName ? `the chat's name changed to "${activity.topicName}"` : undefined;
    if (text) happenings.push({ kind: "system", at, place, ...this.#personOf(activity.from), fromMe: false, text, raw: activity });
    return happenings;
  }

  /**
   * A message the backfill read from Graph, as it is now. System messages (a member added, a call) are not read as
   * messages. One edited after the backfill's start is also an edit, at its edit time: the log keeps a message it has
   * and takes the edit, and an older edit never replaces a newer one.
   */
  #history(conversation: string, message: GraphMessage, since?: number): Happening[] {
    if (message.messageType && message.messageType !== "message") return [];
    const where = this.#graphWhere(conversation, message);
    const created = Date.parse(message.createdDateTime ?? "");
    const at = Number.isFinite(created) ? created : Date.now();
    const address = this.#messageAt(where, message.id);
    const thread = this.#threadAt(where);
    const place = this.#placeInfo(conversation);
    if (message.deletedDateTime) {
      return [{ kind: "delete", at: Date.parse(message.deletedDateTime) || at, place, message: address, ...(thread ? { thread } : {}), fromMe: false, raw: message }];
    }
    const user = message.from?.user;
    const application = message.from?.application;
    const fromMe = application?.id !== undefined && application.id === this.#clientId;
    const person = fromMe
      ? this.me
      : user?.id
        ? { address: this.person(user.id), ...(user.displayName ? { name: user.displayName } : {}), bot: false }
        : application?.id
          ? { address: this.person(application.id), ...(application.displayName ? { name: application.displayName } : {}), bot: true }
          : undefined;
    const html = message.body?.contentType === "html";
    const quote = html ? withoutQuote(message.body?.content ?? "") : { html: message.body?.content ?? "", quoted: undefined };
    // A reply with a quote, as Graph gives it now: the quoted message as an attachment, and in the body only a tag for it.
    const reference = (message.attachments ?? []).find((file) => file.contentType === "messageReference" && file.id);
    const quoted = quote.quoted ?? reference?.id;
    const shown = (html ? htmlQuote(message.body?.content ?? "") : undefined) ?? referenceQuote(reference?.content);
    const content = reference?.id ? quote.html.replace(new RegExp(`<attachment id="${reference.id}"></attachment>`, "g"), "") : quote.html;
    const files = (message.attachments ?? []).filter((file) => file.contentType === "reference" && file.contentUrl);
    const common = {
      place,
      message: address,
      ...(quoted ? { replyTo: this.#messageAt(where, quoted) } : {}),
      ...(shown ? { quote: shown } : {}),
      ...(person ? { person } : {}),
      fromMe,
      mentionsMe: (message.mentions ?? []).some((mention) => mention.mentioned?.application?.id !== undefined && mention.mentioned.application.id === this.#clientId),
      text: html ? htmlToMarkdown(content) : content,
      mentions: (message.mentions ?? []).flatMap((mention) => (mention.mentioned?.user?.id ? [this.person(mention.mentioned.user.id)] : [])),
      ...(files.length ? { files: files.map((file) => ({ ...(file.name ? { name: file.name } : {}), url: file.contentUrl! })) } : {}),
      raw: message,
      ...this.#nestedOfGraph(message),
    };
    const happenings: Happening[] = [{ kind: "message", at, ...common, ...(thread ? { thread, threadRoot: thread } : {}) }];
    const edited = Date.parse(message.lastEditedDateTime ?? "");
    if (Number.isFinite(edited) && (since === undefined || edited > since)) happenings.push({ kind: "edit", at: edited, ...common, ...(thread ? { thread } : {}) });
    return happenings;
  }

  /**
   * The messages a reply with a quote answers, as Graph copies them (a quote in the body, or an attachment with a preview
   * and who sent it), unless they are the bot's own: their authors, and the message with each quote cut to its ID,
   * author and time.
   */
  #nestedOfGraph(message: GraphMessage): { nested?: NonNullable<Happening["nested"]> } {
    const authors: (Address | undefined)[] = [];
    const quotes = message.body?.content ? cutQuotes(message.body.content) : undefined;
    const attachments = message.attachments?.map((file) => {
      if (file.contentType !== "messageReference") return file;
      let sender: { user?: { id?: string } | null; application?: { id?: string } | null } | undefined;
      try {
        sender = file.content ? (JSON.parse(file.content) as { messageSender?: typeof sender }).messageSender : undefined;
      } catch {
        sender = undefined;
      }
      const app = sender?.application?.id;
      if (app === undefined || app !== this.#clientId) authors.push(sender?.user?.id ? this.person(sender.user.id) : app ? this.person(app) : undefined);
      return { id: file.id, contentType: file.contentType, ...(sender ? { content: JSON.stringify({ messageId: file.id, messageSender: sender }) } : {}) };
    });
    // A quote in the body that an attachment gives too is one copy, with the attachment's author.
    const referenced = new Set(message.attachments?.flatMap((file) => (file.contentType === "messageReference" && file.id ? [file.id] : [])));
    for (const { id, mri } of quotes?.quotes ?? []) {
      if ((id === undefined || !referenced.has(id)) && (mri === undefined || mri !== this.#botId)) authors.push(this.#quotedPerson(mri));
    }
    return nestedOf(authors, { ...message, ...(quotes ? { body: { ...message.body, content: quotes.html } } : {}), ...(attachments ? { attachments } : {}) });
  }

  /** A message this channel posted: from send, with its send ID, or from call. */
  #sent(raw: Extract<Raw, { source: "sent" }>): Happening[] {
    const activity = raw.activity;
    const where = whereOf(activity);
    if (!where || !activity.id) return [];
    const thread = this.#threadAt(where);
    const isReply = thread !== undefined && (where.root ?? where.chain) !== activity.id;
    const at = Date.parse(activity.timestamp ?? "");
    return [
      {
        kind: raw.edited ? "edit" : "message",
        at: Number.isFinite(at) ? at : Date.now(),
        place: this.#placeInfo(where.conversation),
        message: this.#messageAt(where, activity.id),
        ...(isReply ? { thread, threadRoot: thread } : {}),
        ...this.#meAsPerson(),
        fromMe: true,
        text: raw.markdown ?? activityText(activity).text,
        ...(raw.sendId ? { sendId: raw.sendId } : {}),
        raw: activity,
      },
    ];
  }

  #thread(where: Where): { thread?: string } {
    const thread = this.#threadAt(where);
    return thread ? { thread } : {};
  }

  #meAsPerson(): { person?: PersonInfo } {
    const me = this.me;
    return me ? { person: me } : {};
  }

  /** A Teams account as a person: by Entra object ID, or the Teams ID when Teams did not give one. */
  #personOf(account: Account | undefined): { person?: PersonInfo } {
    if (!account?.id && !account?.aadObjectId) return {};
    if (account.id !== undefined && account.id === this.#botId) return this.#meAsPerson();
    const id = this.#personId(account);
    const name = account.name || this.#state.people[id]?.name;
    // Teams IDs: 28: for a bot, 29: for a person.
    const bot = account.id?.startsWith("28:") ? { bot: true } : account.id?.startsWith("29:") ? { bot: false } : {};
    return { person: { address: this.person(id), ...(name ? { name } : {}), ...bot } };
  }

  /** The ID in a person's address: the Entra object ID, also when only the Teams ID came and the channel has seen both. */
  #personId(account: Account): string {
    if (account.aadObjectId) return account.aadObjectId;
    const known = Object.entries(this.#state.people).find(([, person]) => person.id === account.id)?.[0];
    return known ?? account.id!;
  }

  /** Where a message that Graph gives is: replyToId is the root of a channel's thread; a chat message is in no thread. */
  #graphWhere(conversation: string, message: GraphMessage): Where {
    const channel = placeKind(conversation, this.#state.conversations[conversation]?.type) === "channel";
    return { conversation, ...(channel && message.replyToId ? { root: message.replyToId } : {}) };
  }

  #placeInfo(conversation: string): PlaceInfo {
    const known = this.#state.conversations[conversation];
    const kind = placeKind(conversation, known?.type);
    const name =
      kind === "channel"
        ? [known?.team?.name, known?.channelName ? `#${known.channelName}` : undefined].filter(Boolean).join(" ") || undefined
        : known?.name;
    return { address: this.place(conversation), kind, ...(name ? { name } : {}) };
  }

  // ---- Backfill ----

  /**
   * Store the messages that came while Pots was down, from Microsoft Graph, in every channel and group chat the log
   * knows: each from its newest logged message, or else from when Pots last ran. DMs are not read: they need a
   * permission for every chat of the organisation. Oldest first in each place.
   */
  async backfill(sink: ChannelSink): Promise<void> {
    const lastAlive = sink.lastAlive();
    if (lastAlive === undefined || this.#options.playground) return;
    const starts = this.#starts;
    await this.#recover(sink, (conversation) => starts.get(conversation) ?? lastAlive);
  }

  /** A backfill after the ones under way: one at a time, so each place's recovery start is kept by one of them. */
  #recover(sink: ChannelSink, startOf: (conversation: string) => number): Promise<void> {
    const run = this.#refilling.then(() => this.#backfill(sink, startOf));
    this.#refilling = run.catch(() => {});
    return this.#track(run);
  }

  /**
   * Each place is read whole before anything of it is stored. Before any place is read, the start of each is kept in
   * the state file (or an earlier start kept there, by a backfill that did not end well), and only a whole reading of
   * the place removes it: live messages that came meanwhile do not move where the next backfill starts. stop ends it.
   */
  async #backfill(sink: ChannelSink, startOf: (conversation: string) => number): Promise<void> {
    const stopping = this.#stopping.signal;
    const recovering = this.#state.recovering;
    const places: { place: string; conversation: string; kind: string; since: number }[] = [];
    for (const place of await sink.places()) {
      const parsed = this.#tryParse(place);
      if (!parsed || !("conversation" in parsed)) continue;
      const conversation = parsed.conversation;
      const kind = placeKind(conversation, this.#state.conversations[conversation]?.type);
      if (kind === "dm") continue;
      const since = Math.min(startOf(conversation), recovering[conversation] ?? Infinity);
      recovering[conversation] = since;
      places.push({ place, conversation, kind, since });
    }
    if (places.length) this.#save();
    let added = 0;
    for (const { place, conversation, kind, since } of places) {
      if (stopping.aborted) return;
      try {
        const messages = kind === "channel" ? await this.#channelHistory(conversation, since) : await this.#chatHistory(conversation, since);
        messages.sort((a, b) => (Date.parse(a.createdDateTime ?? "") || 0) - (Date.parse(b.createdDateTime ?? "") || 0));
        for (const message of messages) {
          if (stopping.aborted) return;
          const where = this.#graphWhere(conversation, message);
          await sink.receive(`history:${messageKey(where, message.id)}:${message.lastModifiedDateTime ?? ""}`, { source: "history", conversation, message, since } satisfies Raw);
          added++;
        }
        if (stopping.aborted) return;
        delete recovering[conversation];
        this.#save();
      } catch (error) {
        if (stopping.aborted) return;
        sink.log("backfill skipped a place; it is read again from the same start next time", { place, error: errorText(error) });
      }
    }
    sink.log("backfill done", { messages: added });
  }

  /**
   * A channel's messages changed after since, from Graph: root messages with their replies. Graph gives the roots
   * newest first by the last change in the whole thread, its replies included, and filters nothing by time: read pages
   * until one has no thread changed after since. Graph gives no such order for a thread's replies, so every page of the
   * replies of each root read is read.
   */
  async #channelHistory(channel: string, since: number): Promise<GraphMessage[]> {
    const team = await this.#teamGroup(channel);
    const base = `/teams/${encodeURIComponent(team)}/channels/${encodeURIComponent(channel)}/messages`;
    const found: GraphMessage[] = [];
    for await (const page of this.#pages(`${this.#graph}${base}?$top=50&$expand=replies`)) {
      let changed = false;
      for (const root of page) {
        const replies = [...(root.replies ?? [])];
        // The replies Graph did not expand (all of them, if it expanded none), to the end.
        const rest = root.replies === undefined ? `${this.#graph}${base}/${encodeURIComponent(root.id)}/replies?$top=50` : root["replies@odata.nextLink"];
        if (rest) for await (const more of this.#pages(rest)) replies.push(...more);
        const newer = replies.filter((reply) => changedAfter(reply, since));
        if (changedAfter(root, since)) found.push(withoutReplies(root));
        found.push(...newer.map((reply) => ({ ...withoutReplies(reply), replyToId: reply.replyToId ?? root.id })));
        changed ||= newer.length > 0 || changedAfter(root, since);
      }
      if (!changed) break;
    }
    return found;
  }

  /**
   * The Entra group ID of a channel's team, which Graph needs: from the channel's events, from another channel of the
   * same team, or else from Teams' Bot Connector (by the team's ID, or by the channel's when no event gave the team).
   */
  async #teamGroup(channel: string): Promise<string> {
    const conversations = this.#state.conversations;
    const team = conversations[channel]?.team;
    if (team?.aadGroupId) return team.aadGroupId;
    const teamId = team?.id;
    const known = teamId ? Object.values(conversations).find((each) => each.team?.id === teamId && each.team.aadGroupId)?.team?.aadGroupId : undefined;
    const details = known ? undefined : ((await this.#fetch("bot", "GET", `${this.#serviceUrl(channel)}/v3/teams/${teamId ?? channel}`)) as { id?: string; name?: string; aadGroupId?: string } | null);
    const group = known ?? details?.aadGroupId;
    if (!group) throw new Error("Teams did not give the Entra group of this channel's team");
    const conversation = (conversations[channel] ??= {});
    conversation.team = { ...conversation.team, id: teamId ?? details?.id ?? channel, aadGroupId: group, ...(details?.name && !conversation.team?.name ? { name: details.name } : {}) };
    this.#knowTeam(conversation.team.id!, group);
    this.#save();
    return group;
  }

  /** A group chat's messages changed after since, newest first, from Graph. */
  async #chatHistory(chat: string, since: number): Promise<GraphMessage[]> {
    const query = new URLSearchParams({ $top: "50", $orderby: "lastModifiedDateTime desc", $filter: `lastModifiedDateTime gt ${new Date(since).toISOString()}` });
    const found: GraphMessage[] = [];
    for await (const page of this.#pages(`${this.#graph}/chats/${encodeURIComponent(chat)}/messages?${query}`)) found.push(...page.filter((message) => changedAfter(message, since)));
    return found;
  }

  /**
   * The pages of a Graph list, following @odata.nextLink to the end: no page is left out, so nothing is lost between
   * what was read and where the next backfill starts. A link that leaves Graph or comes again is an error.
   */
  async *#pages(first: string): AsyncGenerator<GraphMessage[]> {
    let url: string | undefined = first;
    const seen = new Set<string>();
    while (url) {
      if (!url.startsWith(`${this.#graph}/`)) throw new Error(`Microsoft Graph gave a next page outside Graph: ${url.slice(0, 200)}`);
      if (seen.has(url)) throw new Error("Microsoft Graph gave the same next page twice");
      seen.add(url);
      const answer = (await this.#fetch("graph", "GET", url)) as { value?: GraphMessage[]; "@odata.nextLink"?: string };
      yield answer.value ?? [];
      url = answer["@odata.nextLink"];
    }
  }

  // ---- Send ----

  checkText(_to: Address, text: string): string | undefined {
    return refusal(this.#outgoing(text).text);
  }

  /**
   * Post the text. Teams keeps no field of ours on a message, so a sent message cannot be found again by its send ID:
   * a crash between Teams taking it and Pots recording it posts it twice. A text over Teams' limit is refused, never cut.
   */
  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const { text: content, entities } = this.#outgoing(text);
    const refused = refusal(content);
    if (refused) throw new Error(refused);
    const target = await this.#target(to);
    const activity: Activity = { type: "message", text: content, textFormat: "markdown", ...(entities.length ? { entities } : {}) };
    const conversationId = target.root ? `${target.conversation};messageid=${target.root}` : target.conversation;
    // A reply in a chat's thread goes to its reply chain, in the chat that contains the conversation (agent-chat-threads);
    // one in a channel's, as it always did.
    const chat = this.#state.conversations[target.conversation]?.chat ?? target.conversation;
    const path = target.chain ? `${chat}/replyChains/${target.chain}` : `${conversationId}/activities`;
    await this.#sink?.sending(this.place(target.conversation));
    const answer = (await this.#fetch("bot", "POST", `${this.#serviceUrl(target.conversation)}/v3/conversations/${path}`, activity, { posts: true })) as { id?: string };
    if (!answer?.id) throw new Error("Teams took the message but gave no ID");
    const sent: Activity = {
      ...activity,
      id: answer.id,
      conversation: { id: conversationId },
      ...(target.chain ? { channelData: { replyChain: { id: target.chain } } } : {}),
      ...(this.#botId ? { from: { id: this.#botId, name: this.#env.botName } } : {}),
      timestamp: new Date().toISOString(),
    };
    return { message: this.#messageAt(target, answer.id), place: this.place(target.conversation), raw: { source: "sent", sendId, markdown: text, activity: sent } satisfies Raw };
  }

  /**
   * A "typing" activity in the conversation of `at`, in its thread in a channel. Teams shows it about 3 seconds. It
   * counts toward the conversation's rate limits as a message does, so it is not tried again.
   */
  readonly working: WorkingSign = {
    every: 3_000,
    show: async (at) => {
      const target = await this.#target(at);
      const conversationId = target.root ? `${target.conversation};messageid=${target.root}` : target.conversation;
      await this.#fetch("bot", "POST", `${this.#serviceUrl(target.conversation)}/v3/conversations/${conversationId}/activities`, { type: "typing" }, { once: true });
    },
  };

  /** Teams keeps no send ID on a message. */
  async findSent(_to: Address, _sendId: string, _since: number): Promise<SentMessage | undefined> {
    return undefined;
  }

  /**
   * The text as Teams takes it (#rendered), with each bare URL that has text right after it in angle brackets first:
   * the converter, as GitHub's Markdown, ends a bare URL only at a space, so "https://…，看看" would link "，看看" too.
   * Not when that makes the text too long.
   */
  #outgoing(text: string): { text: string; entities: Record<string, unknown>[] } {
    const linked = linkBareUrls(text, (url, touch) => (touch.after ? `<${url.replaceAll(">", "%3E")}>` : undefined));
    if (linked === text) return this.#rendered(text);
    const plain = this.#rendered(text);
    const explicit = this.#rendered(linked);
    return refusal(explicit.text) && !refusal(plain.text) ? plain : explicit;
  }

  /**
   * Markdown through Chat SDK's converter, and each person address in angle brackets as a Teams mention, also when
   * written with an extra @ (<@teams:@6f1c…>), with the person's name from what the channel has seen.
   */
  #rendered(text: string): { text: string; entities: Record<string, unknown>[] } {
    const prefix = this.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const people: string[] = [];
    const marked = text.replace(new RegExp(`<@?${prefix}:@([^>\\s/]+)>`, "g"), (_token, id: string) => `${people.push(id) - 1}`);
    const rendered = convertEmojiPlaceholders(converter.renderPostable({ markdown: marked }), "teams");
    const entities: Record<string, unknown>[] = [];
    const content = rendered.replace(/(\d+)/g, (_token, index: string) => {
      const id = people[Number(index)]!;
      const known = this.#state.people[id];
      const name = known?.name ?? id;
      const tag = `<at>${escapeHtml(name)}</at>`;
      entities.push({ type: "mention", text: tag, mentioned: { id: known?.id ?? id, name } });
      return tag;
    });
    return { text: content, entities };
  }

  /**
   * Where a send goes. A place: a new post in a channel, or a message in a chat. A thread, or a message in one: a reply in
   * that thread. A channel's root message: a reply in its thread. A message in a chat: a reply in its thread (reply
   * chain) when it has one, else a message in that chat. A person: the DM with them, made when there is none.
   */
  async #target(to: Address): Promise<Where> {
    const parsed = this.#parse(to);
    if ("user" in parsed) return { conversation: await this.#dm(parsed.user) };
    if (parsed.root) return { conversation: parsed.conversation, root: parsed.root };
    if (parsed.message && placeKind(parsed.conversation, this.#state.conversations[parsed.conversation]?.type) === "channel") return { conversation: parsed.conversation, root: parsed.message };
    const chain = parsed.message ? await this.#chainOf(to, parsed.message) : undefined;
    return { conversation: parsed.conversation, ...(chain ? { chain } : {}) };
  }

  /**
   * The thread (reply chain) a chat message is in: the thread the log has it in, whichever copy of it said so (a Graph
   * copy that came later does not); else, from what the log keeps of it and of its thread, the chain its activity names,
   * or the message itself when the log has replies in its thread. A chat message's address does not say.
   */
  async #chainOf(address: Address, message: string): Promise<string | undefined> {
    const thread = await this.#sink?.threadOf?.(address).catch(() => undefined);
    const parsed = thread ? this.#tryParse(thread) : undefined;
    if (parsed && "conversation" in parsed && parsed.message && !parsed.root) return parsed.message;
    const raws = ((await this.#sink?.logged(address).catch(() => [])) ?? []) as { id?: unknown; channelData?: { replyChain?: { id?: unknown } } }[];
    for (const raw of raws) {
      if (typeof raw?.id !== "string") continue;
      if (raw.id !== message) return message;
      const chain = raw.channelData?.replyChain?.id;
      if (typeof chain === "string" && chain && chain !== message) return chain;
    }
    return undefined;
  }

  /** The DM conversation with a person: the one Teams gave, or a new one (Teams makes it, or gives the one there is). */
  async #dm(user: string): Promise<string> {
    const known = this.#state.dms[user];
    if (known) return known;
    const tenant = this.#tenantId ?? Object.values(this.#state.conversations).find((conversation) => conversation.tenant)?.tenant;
    if (!this.#botId) throw new Error("the bot's Teams ID is not known yet");
    const member = this.#state.people[user]?.id ?? user;
    const answer = (await this.#fetch("bot", "POST", `${this.#serviceUrl()}/v3/conversations`, {
      isGroup: false,
      bot: { id: this.#botId },
      members: [{ id: member }],
      ...(tenant ? { tenantId: tenant, channelData: { tenant: { id: tenant } } } : {}),
    })) as { id?: string };
    if (!answer?.id) throw new Error("Teams made no DM");
    this.#state.dms[user] = answer.id;
    (this.#state.conversations[answer.id] ??= {}).type = "personal";
    this.#save();
    return answer.id;
  }

  /** Where to send for a conversation: the service URL of its events, or else of any event, or else the default. */
  #serviceUrl(conversation?: string): string {
    const known = conversation ? this.#state.conversations[conversation]?.serviceUrl : undefined;
    return (
      known ??
      Object.values(this.#state.conversations).find((each) => each.serviceUrl)?.serviceUrl ??
      (this.#endpoints.serviceUrl ?? DEFAULT_SERVICE_URL).replace(/\/+$/, "")
    );
  }

  /**
   * React to a message. Teams takes a few reactions from a bot: like, heart, laugh, surprised, sad, angry and some
   * others by their Teams ID; an emoji or a name it does not take is refused here.
   */
  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("conversation" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    const type = reactionType(emoji);
    const conversationId = parsed.root ? `${parsed.conversation};messageid=${parsed.root}` : parsed.conversation;
    await this.#fetch("bot", remove ? "DELETE" : "PUT", `${this.#serviceUrl(parsed.conversation)}/v3/conversations/${conversationId}/activities/${parsed.message}/reactions/${encodeURIComponent(type)}`);
  }

  /**
   * The content of a file of a message. A file in a DM comes with a download link of its own, which needs no token; an
   * image pasted in a message is read with the bot token, only at the address of Teams' Bot Connector that Teams' own
   * events gave (as Chat SDK does: no other host gets the token). A file in a channel or a group chat is a SharePoint
   * link, which needs Graph file permissions that only an admin can give: it is not read.
   */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const url = new URL(file.url ?? "");
    let headers: Record<string, string> = {};
    if (url.protocol === "https:" && isSharePoint(url.hostname) && url.searchParams.has("tempauth")) {
      // A DM file's own download link.
    } else if (this.#connectorOrigins().has(connectorOrigin(url) ?? "")) {
      const token = await abortable(() => this.#token("bot"), AbortSignal.any([signal, this.#stopping.signal, AbortSignal.timeout(this.#requestTimeout)]));
      headers = token ? { authorization: `Bearer ${token}` } : {};
    } else if (isSharePoint(url.hostname)) {
      throw new Error("Teams gives files in channels and group chats as SharePoint links; reading them needs Graph file permissions (Files.Read.All or Sites.Read.All) that an admin grants. Ask the person to send the file in a DM, or to share it with you another way.");
    } else {
      throw new Error(`not a Teams file URL: ${url.origin}`);
    }
    const response = await fetch(url, { headers, signal, redirect: "error" });
    if (!response.ok || !response.body) throw new Error(`Teams answered ${response.status} ${response.statusText}`);
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  /**
   * A request with the bot's token. method is "<HTTP method> <path>": a path of Teams' Bot Connector API (/v3/…), at
   * the service URL of the conversation in it; or "graph:<HTTP method> <path>" for Microsoft Graph, with the app's own
   * token (what the app's resource-specific permissions allow). params are the query for GET and DELETE, and the JSON
   * body for the others. A message posted with POST /v3/conversations/<ID>/activities, or as a reply with POST
   * /v3/conversations/<ID>/activities/<activity ID>, is stored as the bot's own.
   */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const match = /^(graph:)?(GET|POST|PUT|PATCH|DELETE) (\/\S+)$/.exec(method.trim());
    if (!match) throw new Error(`call takes "<GET|POST|PUT|PATCH|DELETE> /v3/<path>" for Teams, or "graph:<METHOD> /<path>" for Microsoft Graph; not ${JSON.stringify(method)}`);
    const [, graph, verb, path] = match as unknown as [string, string | undefined, string, string];
    const query = verb === "GET" || verb === "DELETE" ? new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])) : undefined;
    const body = query ? undefined : params;
    if (graph) {
      const base = path.startsWith("/beta/") ? this.#graph.replace(/\/v1\.0$/, "") : this.#graph;
      return this.#fetch("graph", verb, `${base}${path}${query?.size ? `?${query}` : ""}`, body);
    }
    if (!path.startsWith("/v3/")) throw new Error(`a Teams path starts with /v3/, for example /v3/conversations/<ID>/activities; for Microsoft Graph, use "graph:${verb} ${path}"`);
    const conversation = /^\/v3\/conversations\/([^/;]+)/.exec(path)?.[1];
    const [, posted, replied] = (verb === "POST" && (body?.type === undefined || body.type === "message") && /^\/v3\/conversations\/([^/]+)\/activities(?:\/([^/]+))?$/.exec(path)) || [];
    // A message the bot posts: the typing there stops first.
    if (posted && conversation) await this.#sink?.sending(this.place(conversation));
    const result = await this.#fetch("bot", verb, `${this.#serviceUrl(conversation)}${path}${query?.size ? `?${query}` : ""}`, body);
    // Buttons get the card back from the log. Keep an edit too, so answering never restores the previous text.
    const [, changed, edited] = (verb === "PUT" && /^\/v3\/conversations\/([^/]+)\/activities\/([^/]+)$/.exec(path)) || [];
    const id = edited ?? (result as { id?: unknown } | null)?.id;
    if ((posted || changed) && typeof id === "string") {
      const activity = {
        ...body,
        id,
        conversation: { id: posted ?? changed },
        ...(replied ? { replyToId: replied } : {}),
        ...(this.#botId ? { from: { id: this.#botId, name: this.#env.botName } } : {}),
        timestamp: new Date().toISOString(),
      };
      const key = messageKey(whereOf(activity)!, id);
      const eventId = edited ? `edited:${key}:${activity.timestamp}` : `sent:${key}`;
      await this.#sink?.receive(eventId, { source: "sent", activity, ...(edited ? { edited: true } : {}) } satisfies Raw).catch((error: unknown) => this.#sink?.log("sent message not stored", { error: String(error) }));
    }
    return result;
  }

  /** The origins of Teams' Bot Connector: the service URLs Teams' events gave, and the default one. */
  #connectorOrigins(): Set<string> {
    const urls = [...Object.values(this.#state.conversations).map((conversation) => conversation.serviceUrl), this.#endpoints.serviceUrl ?? DEFAULT_SERVICE_URL];
    return new Set(urls.flatMap((each) => (each ? [connectorOrigin(new URL(each))].filter((origin): origin is string => origin !== undefined) : [])));
  }

  get #requestTimeout(): number {
    return this.#endpoints.timeouts?.request ?? REQUEST_TIMEOUT_MS;
  }

  /**
   * The bot's token for Teams, or the app's token for Graph; never one in playground mode. The SDK and MSAL take no
   * signal, so a getting that a request stops waiting for goes on: the requests of the next minute (as long as a
   * request is tried) wait for the same one rather than begin more, and what it gives after stop goes nowhere.
   */
  #token(kind: "bot" | "graph"): Promise<string | undefined> {
    const app = this.#app;
    if (!app) throw new TeamsError(`channel ${this.id} is not started`);
    if (this.#options.playground) return Promise.resolve(undefined);
    const known = this.#tokens.get(kind);
    if (known && Date.now() - known.started < (this.#endpoints.timeouts?.retry ?? RETRY_MS) + this.#requestTimeout) return known.work;
    const provider = app.tokenProvider;
    const work = (kind === "bot" ? provider.getAppToken() : provider.getAppToken(app.cloud.graphScope, this.#tenantId)).then((token) => (token ? String(token) : undefined));
    const getting = { work, started: Date.now() };
    this.#tokens.set(kind, getting);
    void work
      .finally(() => {
        if (this.#tokens.get(kind) === getting) this.#tokens.delete(kind);
      })
      .catch(() => {});
    return work;
  }

  /**
   * One request to Teams or Graph. One that fails before Teams answers, or that Teams answers with "too many requests"
   * or "busy", is tried again after the wait Teams asks for or a growing one, until a try fails a minute or more after
   * the first began. Each try, its token included, has REQUEST_TIMEOUT_MS. stop ends the request and its waits. The
   * error says what Teams answered, never the token. once: no second try. posts: the request posts a message, so once it
   * went out, it is tried again only when Teams surely did not take it (too many requests, or no connection made); a
   * try with no answer, a 5xx answer or a stop while it is out ends the request with an error that says the message may have
   * been sent.
   */
  async #fetch(kind: "bot" | "graph", method: string, url: string, body?: unknown, { once = false, posts = false } = {}): Promise<unknown> {
    const stopping = this.#stopping.signal;
    const retryMs = this.#endpoints.timeouts?.retry ?? RETRY_MS;
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      if (stopping.aborted) throw new TeamsError(`channel ${this.id} stopped`);
      const signal = AbortSignal.any([stopping, AbortSignal.timeout(this.#requestTimeout)]);
      let wait: number;
      let failure: string;
      let sent = false;
      try {
        const token = await abortable(() => this.#token(kind), signal);
        sent = true;
        const response = await fetch(url, {
          method,
          headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), accept: "application/json" },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal,
          redirect: "error",
        });
        const text = await response.text();
        const data = text ? parseJson(text) : null;
        if (response.ok) return data;
        failure = `${kind === "graph" ? "Microsoft Graph" : "Teams"} answered ${response.status}${answerText(data, text)}`;
        if (posts && response.status >= 500) throw new TeamsError(`${failure}; the message may have been sent, so it was not sent again`);
        if (!RETRY_STATUS.has(response.status)) throw new TeamsError(failure);
        wait = retryAfter(response.headers.get("retry-after")) ?? backoff(attempt);
      } catch (error) {
        if (error instanceof TeamsError) throw error;
        if (stopping.aborted) throw new TeamsError(`channel ${this.id} stopped${posts && sent ? "; the message may have been sent" : ""}`);
        failure = `${kind === "graph" ? "Microsoft Graph" : "Teams"} did not answer: ${errorText(error)}`;
        if (posts && sent && !notConnected(error)) throw new TeamsError(`${failure}; the message may have been sent, so it was not sent again`);
        wait = backoff(attempt);
      }
      if (once || Date.now() - started >= retryMs) throw new TeamsError(`${failure}; tried for ${Math.round((Date.now() - started) / 1000)} s, then gave up`);
      await sleep(Math.min(wait, Math.max(retryMs - (Date.now() - started), 0)), undefined, { signal: stopping }).catch(() => {});
    }
  }
}

class TeamsError extends Error {}

/**
 * The conversation of an activity, without ";messageid=", and the root of its thread: the ";messageid=" of the
 * conversation ID that a channel's events have, or else channelData.replyChain.id, as Microsoft asks
 * (https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/agent-chat-threads). In a chat that
 * root is the chain, apart from the message's address and event ID.
 */
function whereOf(activity: Activity): Where | undefined {
  const id = activity.conversation?.id;
  if (typeof id !== "string" || !id) return undefined;
  const [conversation] = id.split(";");
  const given = activity.channelData?.replyChain?.id;
  const chain = typeof given === "string" && given ? given : undefined;
  const root = /;messageid=([^;]+)/.exec(id)?.[1];
  if (root) return { conversation: conversation!, root };
  if (!chain) return { conversation: conversation! };
  const channel = activity.channelData?.channel?.id !== undefined || placeKind(conversation!, activity.conversation?.conversationType) === "channel";
  return { conversation: conversation!, ...(channel ? { root: chain } : { chain }) };
}

/**
 * An activity's event ID. An activity Teams sends again has the same one. Edits and deletes use their time too:
 * a message can be deleted again after a restore. An activity without an ID is known by its content.
 */
function activityEventId(activity: Activity): string {
  const where = whereOf(activity) ?? { conversation: "" };
  const id = activity.id ?? createHash("sha256").update(JSON.stringify(activity)).digest("hex").slice(0, 32);
  if (activity.type === "messageUpdate") return `${activity.channelData?.eventType ?? "messageUpdate"}:${messageKey(where, id)}:${activity.timestamp ?? ""}`;
  if (activity.type === "messageDelete" && activity.timestamp) return `messageDelete:${messageKey(where, id)}:${activity.timestamp}`;
  return `${activity.type}${activity.name ? `/${activity.name}` : ""}:${messageKey(where, id)}`;
}

/**
 * A message in an event ID: its conversation, its thread's root when it is a reply, and its ID, as in its address.
 * Graph keeps a message ID unique only in its chat, channel or thread
 * (https://learn.microsoft.com/graph/api/resources/chatmessage): replies in two threads of a channel can have the same.
 * A root message, or one outside a thread, keeps the key it always had.
 */
function messageKey(where: Where, id: string): string {
  return where.root && where.root !== id ? `${where.conversation}/${where.root}/${id}` : `${where.conversation}/${id}`;
}

/** A message ID of Teams is the time it was made, in Unix ms. */
function messageTime(id: string | undefined): number | undefined {
  return id && /^\d{12,14}$/.test(id) ? Number(id) : undefined;
}

function changedAfter(message: GraphMessage, since: number): boolean {
  const changed = Date.parse(message.lastModifiedDateTime ?? message.createdDateTime ?? "");
  return !Number.isFinite(changed) || changed > since;
}

/** A message as the backfill stores it: a root without the replies Graph expanded, which are stored on their own. */
function withoutReplies(message: GraphMessage): GraphMessage {
  const { replies: _replies, "replies@odata.nextLink": _next, ...rest } = message;
  return rest;
}

/** A DM is "personal"; a group chat "groupChat"; a channel "channel". Without an event's word, by the ID's form. */
function placeKind(conversation: string, type: string | undefined): PlaceKind {
  if (type === "channel") return "channel";
  if (type === "groupChat") return "group";
  if (type === "personal") return "dm";
  if (/@thread\.(tacv2|skype)$/.test(conversation)) return "channel";
  if (/@thread\.v2$/.test(conversation)) return "group";
  return "dm";
}

/**
 * A message's text as Markdown: its HTML when Teams sent one, else its text. quoted: the ID of the message a reply with a
 * quote answers; the quote is left out of the text, as the message it quotes is a message of its own.
 */
function activityText(activity: Activity): { text: string; quoted?: string } {
  const html = (activity.attachments ?? []).find((attachment: any) => attachment?.contentType === "text/html" && typeof attachment.content === "string")?.content as string | undefined;
  const text = html ?? (typeof activity.text === "string" ? activity.text : "");
  if (activity.textFormat === "markdown" && !html) return { text };
  const { html: rest, quoted } = withoutQuote(text);
  return { text: htmlToMarkdown(rest), ...(quoted ? { quoted } : {}) };
}

/** The words of a bit of HTML, as plain text. */
function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

/** The quote a reply shows in Teams' HTML: the quoted message's author and preview. */
function htmlQuote(html: string): NonNullable<Happening["quote"]> | undefined {
  const start = /<blockquote\b[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[^>]*>/i.exec(html);
  if (!start) return undefined;
  const end = html.indexOf("</blockquote>", start.index);
  const inside = html.slice(start.index + start[0].length, end === -1 ? undefined : end);
  const author = plain(/<strong\b[^>]*itemprop="mri"[^>]*>([\s\S]*?)<\/strong>/i.exec(inside)?.[1] ?? "");
  const text = plain(/<p\b[^>]*itemprop="preview"[^>]*>([\s\S]*?)<\/p>/i.exec(inside)?.[1] ?? "");
  return { ...(author ? { author } : {}), ...(text ? { text } : {}) };
}

/**
 * The quote a reply shows in Teams, and the quoted message's ID: from the quotedReply entity, which gives who wrote it,
 * its preview and whether it was deleted, or else from the HTML.
 */
function activityQuote(activity: Activity): { id?: string; quote?: NonNullable<Happening["quote"]> } | undefined {
  const entity = (activity.entities ?? []).find((each: any) => each?.type === "quotedReply" && each.quotedReply)?.quotedReply as
    | { messageId?: unknown; senderName?: unknown; preview?: unknown; isReplyDeleted?: unknown }
    | undefined;
  if (entity) {
    return {
      ...(entity.messageId !== undefined ? { id: String(entity.messageId) } : {}),
      quote: {
        ...(typeof entity.senderName === "string" && entity.senderName ? { author: entity.senderName } : {}),
        ...(typeof entity.preview === "string" && entity.preview ? { text: entity.preview } : {}),
        ...(entity.isReplyDeleted === true ? { deleted: true } : {}),
      },
    };
  }
  const html = (activity.attachments ?? []).find((attachment: any) => attachment?.contentType === "text/html" && typeof attachment.content === "string")?.content as string | undefined;
  const quote = htmlQuote(html ?? (typeof activity.text === "string" ? activity.text : ""));
  return quote ? { quote } : undefined;
}

/** The quote of a reply as Graph gives it now: a messageReference attachment, whose content has the preview and sender. */
function referenceQuote(content: unknown): NonNullable<Happening["quote"]> | undefined {
  if (typeof content !== "string") return undefined;
  try {
    const value = JSON.parse(content) as { messagePreview?: unknown; messageSender?: { user?: { displayName?: unknown }; application?: { displayName?: unknown } } };
    const author = value.messageSender?.user?.displayName ?? value.messageSender?.application?.displayName;
    const text = value.messagePreview;
    return { ...(typeof author === "string" && author ? { author } : {}), ...(typeof text === "string" && text ? { text } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * The quote of a reply in Teams' HTML, a blockquote of type http://schema.skype.com/Reply whose itemid is the quoted
 * message's ID: that ID, and the HTML without the quote.
 */
function withoutQuote(html: string): { html: string; quoted?: string } {
  const start = /<blockquote\b[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[^>]*>/i.exec(html);
  if (!start) return { html };
  const end = html.indexOf("</blockquote>", start.index);
  const quoted = /\bitemid="([^"]+)"/.exec(start[0])?.[1];
  const rest = end === -1 ? html : html.slice(0, start.index) + html.slice(end + "</blockquote>".length);
  return { html: rest, ...(quoted ? { quoted } : {}) };
}

/**
 * The quotes of a reply in Teams' HTML cut to who wrote each quoted message and when: each blockquote keeps its item ID
 * and its author and time elements, without the quoted text. quotes: each quoted message's ID and its author's ID as
 * Teams writes it, where the quote names them. Undefined when the HTML has no quote.
 */
function cutQuotes(html: string): { html: string; quotes: { id?: string; mri?: string }[] } | undefined {
  const start = /<blockquote\b[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[^>]*>/gi;
  const quotes: { id?: string; mri?: string }[] = [];
  let out = "";
  let from = 0;
  for (let found = start.exec(html); found; found = start.exec(html)) {
    const end = html.indexOf("</blockquote>", found.index);
    const inside = html.slice(found.index + found[0].length, end === -1 ? undefined : end);
    const author = /<strong\b[^>]*itemprop="mri"[^>]*>[\s\S]*?<\/strong>/i.exec(inside)?.[0] ?? "";
    const time = /<span\b[^>]*itemprop="time"[^>]*>[\s\S]*?<\/span>/i.exec(inside)?.[0] ?? "";
    const id = /\bitemid="([^"]+)"/.exec(found[0])?.[1];
    const mri = /\bitemid="([^"]+)"/.exec(author)?.[1];
    quotes.push({ ...(id ? { id } : {}), ...(mri ? { mri } : {}) });
    out += html.slice(from, found.index) + found[0] + author + time + "</blockquote>";
    from = end === -1 ? html.length : end + "</blockquote>".length;
    start.lastIndex = from;
  }
  return quotes.length === 0 ? undefined : { html: out + html.slice(from), quotes };
}

/** Teams' HTML as Markdown, with the line breaks of its blocks kept; mentions as @name. */
function htmlToMarkdown(html: string): string {
  if (!/[<&]/.test(html)) return html;
  const blocks = html
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_all, code: string) => `<p>\`\`\`\n${code.replace(/<br\s*\/?>/gi, "\n")}\n\`\`\`</p>`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|ul|ol|h\d|blockquote)>/gi, "$&\n\n");
  return converter.toMarkdown(blocks).trim();
}

/** The files of a message: a DM's files with their download link, pasted images, and SharePoint links in channels. */
function activityFiles(activity: Activity): { files?: FileInfo[] } {
  const files: FileInfo[] = [];
  for (const attachment of (activity.attachments ?? []) as Record<string, any>[]) {
    const type = String(attachment?.contentType ?? "");
    if (type === "application/vnd.microsoft.teams.file.download.info" && attachment.content?.downloadUrl) {
      files.push({ ...(attachment.name ? { name: attachment.name } : {}), ...(attachment.content.fileType ? { type: mimeOf(attachment.content.fileType) } : {}), url: attachment.content.downloadUrl });
    } else if (type.startsWith("image/") && attachment.contentUrl) {
      // "image/*" for a pasted image, whose format Teams does not say: still an image.
      files.push({ ...(attachment.name ? { name: attachment.name } : {}), type, url: attachment.contentUrl });
    } else if (type === "reference" && attachment.contentUrl) {
      files.push({ ...(attachment.name ? { name: attachment.name } : {}), url: attachment.contentUrl });
    }
  }
  return files.length ? { files } : {};
}

function mimeOf(fileType: string): string {
  const types: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", txt: "text/plain", csv: "text/csv", json: "application/json", zip: "application/zip" };
  return types[fileType.toLowerCase()] ?? "application/octet-stream";
}

/** A card's values, one a line, after a colon; nothing when there are none. */
function valuesText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "object") return `: ${String(value)}`;
  const lines = Object.entries(value as Record<string, unknown>).map(([key, each]) => `${key}: ${(typeof each === "string" ? each || "(empty)" : JSON.stringify(each)).replace(/\r?\n/g, "\n  ")}`);
  return lines.length ? `\n${lines.join("\n")}` : "";
}

/** A change in a team or a chat, in words. */
function updateText(event: string, activity: Activity): string | undefined {
  const channel = activity.channelData?.channel?.name;
  const team = activity.channelData?.team?.name;
  switch (event) {
    case "teamMemberAdded":
    case "teamMemberRemoved":
      return undefined;
    case "channelCreated":
      return `the channel ${channel ? `"${channel}" ` : ""}was created`;
    case "channelRenamed":
      return `a channel was renamed to "${channel ?? "?"}"`;
    case "channelDeleted":
      return `the channel ${channel ? `"${channel}" ` : ""}was deleted`;
    case "channelRestored":
      return `the channel ${channel ? `"${channel}" ` : ""}was restored`;
    case "teamRenamed":
      return `the team was renamed to "${team ?? "?"}"`;
    case "teamDeleted":
      return "the team was deleted";
    case "teamArchived":
      return "the team was archived";
    case "teamUnarchived":
      return "the team was unarchived";
    case "teamRestored":
      return "the team was restored";
    default:
      return `Teams event ${event}`;
  }
}

/** A reaction as Teams takes it, from an emoji, a name such as :eyes:, or Teams' own ID. */
function reactionType(emoji: string): string {
  const text = emoji.trim();
  if (REACTIONS[text]) return REACTIONS[text];
  const name = /^:?([\w+-]+):?$/.exec(text)?.[1];
  if (name && REACTION_NAMES[name.toLowerCase()]) return REACTION_NAMES[name.toLowerCase()]!;
  if (/^[0-9a-f]{4,6}_\w+$/.test(text)) return text;
  throw new Error(
    `Teams does not take the reaction ${text} from a bot. Use one of 👍 ❤️ 😆 😮 😢 😠 👀 ✅ 🚀 📌 (or like, heart, laugh, surprised, sad, angry, eyes, white_check_mark, rocket, pushpin), or a Teams reaction ID such as 1f440_eyes`,
  );
}

function refusal(text: string): string | undefined {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes > MAX_BYTES ? `Teams allows about ${MAX_BYTES} bytes in one message; this one has ${bytes}. Send it in parts, or as a page.` : undefined;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isSharePoint(host: string): boolean {
  return host.endsWith(".sharepoint.com") || host.endsWith(".sharepoint.us") || host.endsWith(".sharepoint-df.com");
}

/** The origin of a URL that may get the bot token: HTTPS, or HTTP on this computer (as Chat SDK has it, for tests). */
function connectorOrigin(url: URL): string | undefined {
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(url.hostname)) return url.origin;
  return undefined;
}

/**
 * What start gives, or the signal's reason once it aborts: for work that takes no signal, such as getting a token. It
 * does not start once the signal has aborted, and an end of the work that comes after is taken and dropped.
 */
function abortable<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const work = start();
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** What Teams or Graph said in a refused request: its error code and message. */
function answerText(data: unknown, text: string): string {
  const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
  if (error && typeof error === "object") return `: ${[error.code, error.message].filter(Boolean).join(": ")}`;
  if (typeof data === "string" && text) return `: ${text.slice(0, 500)}`;
  return data ? `: ${JSON.stringify(data).slice(0, 500)}` : "";
}

function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, 30_000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 0), 30_000) : undefined;
}

/** 1, 2, 4, 8, 15 s, with up to half more at random so many bots do not try at the same moment. */
function backoff(attempt: number): number {
  const base = Math.min(1000 * 2 ** (attempt - 1), 15_000);
  return base + Math.floor(Math.random() * base * 0.5);
}

const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/** A request that failed before its connection was made, so it sent nothing. */
function notConnected(error: unknown): boolean {
  return connectFailure((error as { cause?: unknown } | undefined)?.cause);
}

/** A failure to connect; Node gives an AggregateError when it tried several addresses, and each one failed. */
function connectFailure(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(connectFailure);
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && CONNECT_FAILURES.has(code);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readState(file: string): State {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    return { conversations: value.conversations ?? {}, people: value.people ?? {}, dms: value.dms ?? {}, recovering: value.recovering ?? {} };
  } catch {
    return { conversations: {}, people: {}, dms: {}, recovering: {} };
  }
}

