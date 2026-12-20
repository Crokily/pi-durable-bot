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
import { CatchUp, type CatchUpRecord, readCatchUp } from "../catch-up.ts";
import { onceId } from "../../core/forms.ts";
import { linkBareUrls } from "../markdown.ts";
import { quietLogger, RouteAdapter, type SocketConnection, type SocketHandlers, TeamsApp, useSocketConnections } from "./sdk.ts";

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
   * A reply with a quote has the quoted message as an attachment of contentType messageReference, with its ID, and in
   * its content a preview and the sender (https://learn.microsoft.com/graph/api/chatmessage-replywithquote#response-1).
   */
  attachments?: GraphAttachment[];
  mentions?: { mentioned?: { user?: { id?: string } | null; application?: { id?: string } | null } }[];
  replies?: GraphMessage[];
  "replies@odata.nextLink"?: string;
}

interface Conversation {
  type?: string;
  serviceUrl?: string;
  name?: string;
  channelName?: string;
  tenant?: string;
  team?: { id?: string; aadGroupId?: string; name?: string };
  /**
   * The containing chat, channelData.chat.id: an in-thread reply is sent to its reply chain
   * (https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/agent-chat-threads#send-an-in-thread-reply).
   */
  chat?: string;
}

interface State extends CatchUpRecord<number> {
  conversations: Record<string, Conversation>;
  people: Record<string, { id?: string; name?: string }>;
  dms: Record<string, string>;
}

interface Where {
  conversation: string;
  root?: string;
  chain?: string;
}

type Parsed = { conversation: string; root?: string; message?: string } | { user: string };

export interface TeamsEndpoints {
  graph?: string;
  serviceUrl?: string;
  token?: (scope: string | string[], tenantId?: string) => string | Promise<string>;
  socket?: (handlers: SocketHandlers) => SocketConnection;
  timeouts?: { request?: number; retry?: number };
}

export interface TeamsOptions {
  secrets?: string;
  mode: "socket" | "http";
  playground: boolean;
  port?: number;
}

const MAX_BYTES = 28_000;
const DEFAULT_SERVICE_URL = "https://smba.trafficmanager.net/teams";
const GRAPH = "https://graph.microsoft.com/v1.0";
/** The statuses Teams says to retry with backoff (https://learn.microsoft.com/microsoftteams/platform/bots/build-conversational-capability#status-codes-retry-guidance). */
const RETRY_STATUS = new Set([412, 429, 502, 503, 504]);
const RETRY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Agents Playground sends to http://localhost:3978/api/messages by default (https://learn.microsoft.com/previous-versions/microsoftteams/platform/toolkit/debug-your-agents-playground#understand-agents-playground). */
const PLAYGROUND_PORT = 3978;
const PLAYGROUND_PATH = "/api/messages";
const MAX_PLAYGROUND_BODY = 1024 * 1024;
const SKIPPED = new Set(["typing"]);
/** Teams reaction IDs, some of them "<code point>_<name>" (https://learn.microsoft.com/microsoftteams/platform/agents-in-teams/teams-reactions-reference). */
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
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip", "tailscale-user-login"];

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
  readonly #state: State;
  readonly #catchUp: CatchUp<number>;
  #app?: TeamsApp;
  #sink?: ChannelSink;
  #route?: { path: string; close(): void };
  #playground?: { server: Server; url: string };
  #clientId?: string;
  #tenantId?: string;
  #botId?: string;
  #storing: Promise<unknown> = Promise.resolve();
  #refilling: Promise<void> = Promise.resolve();
  readonly #backfills = new Set<Promise<unknown>>();
  #stopping = new AbortController();
  readonly #droppedAt = new Map<string, number>();
  readonly #tokens = new Map<"bot" | "graph", { work: Promise<string | undefined>; started: number }>();

  constructor(id: string, options: TeamsOptions, env: ChannelEnv, endpoints: TeamsEndpoints = {}) {
    this.id = id;
    this.#options = options;
    this.#env = env;
    this.#endpoints = endpoints;
    this.#graph = endpoints.graph ?? GRAPH;
    this.#stateFile = join(env.botDir, "channels", options.playground ? `${id}.playground.json` : `${id}.json`);
    this.#state = readState(this.#stateFile);
    this.#catchUp = new CatchUp(this.#state, (a, b) => a < b);
  }

  get me(): PersonInfo | undefined {
    return this.#botId ? { address: this.person(this.#botId), name: this.#env.botName, bot: true } : undefined;
  }

  get path(): string | undefined {
    return this.#route?.path;
  }

  get playgroundUrl(): string | undefined {
    return this.#playground?.url;
  }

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
    const lastAlive = sink.lastAlive();
    if (lastAlive !== undefined && !playground) {
      const newest: [string, number][] = [];
      for (const place of await sink.places()) {
        const parsed = this.#tryParse(place);
        if (!parsed || !("conversation" in parsed) || placeKind(parsed.conversation, this.#state.conversations[parsed.conversation]?.type) === "dm") continue;
        const last = await sink.newestMessage(place);
        const message = last ? this.#tryParse(last) : undefined;
        const at = message && "message" in message ? messageTime(message.message) : undefined;
        if (at !== undefined) newest.push([parsed.conversation, at]);
      }
      this.#catchUp.missed(lastAlive, newest);
      writeState(this.#stateFile, this.#state, 2);
    }
    const app = new TeamsApp((activity) => this.#receive(sink, activity), {
      // Given a client secret, the SDK uses it and not the token (https://github.com/microsoft/teams.ts/blob/v2.2.2/packages/apps/src/token-manager.ts#L268-L275).
      ...(secrets ? { clientId: secrets.CLIENT_ID, tenantId: secrets.TENANT_ID, ...(this.#endpoints.token ? { token: this.#endpoints.token } : { clientSecret: secrets.CLIENT_SECRET }) } : {}),
      logger: quietLogger(sink.log),
      serviceUrl: this.#endpoints.serviceUrl ?? DEFAULT_SERVICE_URL,
      ...(mode === "socket" ? { socketMode: true } : { httpServerAdapter: new RouteAdapter(), dangerouslyAllowUnauthenticatedRequests: playground }),
    });
    this.#app = app;
    if (mode === "socket") {
      if (this.#endpoints.socket) useSocketConnections(app, this.#endpoints.socket);
      app.socketMode?.events.on("disconnected", ({ geo, error, terminal }) => {
        if (!this.#droppedAt.has(geo)) this.#droppedAt.set(geo, Date.now());
        sink.log(terminal ? "Teams refused the socket, and it will not reconnect" : "socket dropped", { region: geo, ...(error ? { error: error.message } : {}) });
      });
      app.socketMode?.events.on("reconnected", ({ geo }) => {
        const since = (this.#droppedAt.get(geo) ?? Date.now()) - 60_000;
        this.#droppedAt.delete(geo);
        sink.log("socket reconnected", { region: geo });
        this.#recover(sink, since).catch((error) => sink.log("backfill failed", { error: String(error) }));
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

  #track<T>(work: Promise<T>): Promise<T> {
    this.#backfills.add(work);
    void work.finally(() => this.#backfills.delete(work)).catch(() => {});
    return work;
  }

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

  /** An adaptiveCard/action invoke carries the action, whose data holds the card's input values (https://learn.microsoft.com/adaptive-cards/authoring-cards/universal-action-model#request-format). */
  async #markAnswer(sink: ChannelSink, click: Activity, message: Address, id: string): Promise<void> {
    const [original] = await sink.logged(message, "own") as Activity[];
    if (!original?.attachments) throw new Error("no card in the log");
    const { id: _id, conversation: _conversation, from: _from, timestamp: _at, replyToId: _reply, ...messageBody } = structuredClone(original);
    const by = this.#personOf(click.from).person;
    const name = by?.name ?? click.from?.id ?? by?.address;
    let found = false;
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

  #learn(activity: Activity): void {
    const before = JSON.stringify(this.#state);
    const recipient = activity.recipient as Account | undefined;
    // A Teams bot's ID is 28:<its app ID> (https://learn.microsoft.com/microsoftteams/platform/bots/agent-activity-handler-reference#member-changes).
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
      // channelData.channel gives a channel's name only on channel modification events (https://learn.microsoft.com/microsoftteams/platform/bots/build-conversational-capability#teams-channel-data).
      // The General channel's ID is channelData.team.id (https://learn.microsoft.com/microsoftteams/platform/bots/agent-activity-handler-reference#install-update-event).
      const named = data.channel?.id ? (this.#state.conversations[data.channel.id] ??= {}) : undefined;
      if (named && data.channel.name) named.channelName = data.channel.name;
      if (named && data.team && named !== conversation) named.team = { ...conversation.team };
      if (where.conversation === data.team?.id) conversation.channelName ??= "General";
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
      ...(isReply ? { thread, ...(kind === "message" ? { threadRoot: thread } : {}) } : {}),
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

  #nested(activity: Activity): { nested?: NonNullable<Happening["nested"]> } {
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

  /** A Teams user's raw ID is 8:orgid:<Entra user object ID> (https://learn.microsoft.com/azure/communication-services/concepts/identifiers?pivots=programming-language-rest#microsoft-teams-user-1). */
  #quotedPerson(mri: string | undefined): Address | undefined {
    if (!mri) return undefined;
    const entra = /^8:orgid:(.+)$/.exec(mri)?.[1];
    return this.person(entra ?? this.#personId({ id: mri }));
  }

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

  /** Teams sends reaction events only for the bot's own messages (https://learn.microsoft.com/microsoftteams/platform/agents-in-teams/agent-reactions#listen-for-reaction-events). */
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
    // Graph gives a reply with a quote as a messageReference attachment and an <attachment id> tag in the body (https://learn.microsoft.com/graph/api/chatmessage-replywithquote#response-1).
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
    const referenced = new Set(message.attachments?.flatMap((file) => (file.contentType === "messageReference" && file.id ? [file.id] : [])));
    for (const { id, mri } of quotes?.quotes ?? []) {
      if ((id === undefined || !referenced.has(id)) && (mri === undefined || mri !== this.#botId)) authors.push(this.#quotedPerson(mri));
    }
    return nestedOf(authors, { ...message, ...(quotes ? { body: { ...message.body, content: quotes.html } } : {}), ...(attachments ? { attachments } : {}) });
  }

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

  #personOf(account: Account | undefined): { person?: PersonInfo } {
    if (!account?.id && !account?.aadObjectId) return {};
    if (account.id !== undefined && account.id === this.#botId) return this.#meAsPerson();
    const id = this.#personId(account);
    const name = account.name || this.#state.people[id]?.name;
    // A Teams bot's ID is 28:<its app ID> (https://learn.microsoft.com/microsoftteams/platform/bots/agent-activity-handler-reference#member-changes).
    const bot = account.id?.startsWith("28:") ? { bot: true } : account.id?.startsWith("29:") ? { bot: false } : {};
    return { person: { address: this.person(id), ...(name ? { name } : {}), ...bot } };
  }

  #personId(account: Account): string {
    if (account.aadObjectId) return account.aadObjectId;
    const known = Object.entries(this.#state.people).find(([, person]) => person.id === account.id)?.[0];
    return known ?? account.id!;
  }

  /** replyToId is the parent or thread root of a channel message, and does not apply in chats (https://learn.microsoft.com/graph/api/resources/chatmessage#properties). */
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

  async backfill(sink: ChannelSink): Promise<void> {
    const lastAlive = sink.lastAlive();
    if (lastAlive === undefined || this.#options.playground) return;
    await this.#recover(sink, lastAlive);
  }

  #recover(sink: ChannelSink, since: number): Promise<void> {
    const run = this.#refilling.then(() => this.#backfill(sink, since));
    this.#refilling = run.catch(() => {});
    return this.#track(run);
  }

  async #backfill(sink: ChannelSink, from: number): Promise<void> {
    const stopping = this.#stopping.signal;
    const catchUp = this.#catchUp;
    catchUp.missed(from);
    const round = catchUp.round;
    const places: { place: string; conversation: string; kind: string; since: number }[] = [];
    for (const place of await sink.places()) {
      const parsed = this.#tryParse(place);
      if (!parsed || !("conversation" in parsed)) continue;
      const conversation = parsed.conversation;
      const kind = placeKind(conversation, this.#state.conversations[conversation]?.type);
      if (kind === "dm") continue;
      const since = catchUp.claim(conversation);
      if (since !== undefined) places.push({ place, conversation, kind, since });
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
        catchUp.done(conversation, round);
        this.#save();
      } catch (error) {
        if (stopping.aborted) return;
        sink.log("backfill skipped a place; it is read again from the same start next time", { place, error: errorText(error) });
      }
    }
    if (stopping.aborted) return;
    catchUp.finished(round);
    this.#save();
    sink.log("backfill done", { messages: added });
  }

  /**
   * Graph sorts a channel's messages by the last change of the whole reply chain and takes only $top and $expand
   * (https://learn.microsoft.com/graph/api/channel-list-messages).
   */
  async #channelHistory(channel: string, since: number): Promise<GraphMessage[]> {
    const team = await this.#teamGroup(channel);
    const base = `/teams/${encodeURIComponent(team)}/channels/${encodeURIComponent(channel)}/messages`;
    const found: GraphMessage[] = [];
    for await (const page of this.#pages(`${this.#graph}${base}?$top=50&$expand=replies`)) {
      let changed = false;
      for (const root of page) {
        const replies = [...(root.replies ?? [])];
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

  async #chatHistory(chat: string, since: number): Promise<GraphMessage[]> {
    const query = new URLSearchParams({ $top: "50", $orderby: "lastModifiedDateTime desc", $filter: `lastModifiedDateTime gt ${new Date(since).toISOString()}` });
    const found: GraphMessage[] = [];
    for await (const page of this.#pages(`${this.#graph}/chats/${encodeURIComponent(chat)}/messages?${query}`)) found.push(...page.filter((message) => changedAfter(message, since)));
    return found;
  }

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

  checkText(_to: Address, text: string): string | undefined {
    return refusal(this.#outgoing(text).text);
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const { text: content, entities } = this.#outgoing(text);
    const refused = refusal(content);
    if (refused) throw new Error(refused);
    const target = await this.#target(to);
    const activity: Activity = { type: "message", text: content, textFormat: "markdown", ...(entities.length ? { entities } : {}) };
    const conversationId = target.root ? `${target.conversation};messageid=${target.root}` : target.conversation;
    // An in-thread reply goes to /replyChains/<root> of the containing chat (https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/agent-chat-threads#send-an-in-thread-reply).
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

  /** Clients show a typing activity for three seconds (https://github.com/microsoft/botframework-sdk/blob/ed8adc25069b8f94c18ff34cf834741f993dc360/specs/botframework-activity/botframework-activity.md#typing-activity). */
  readonly working: WorkingSign = {
    every: 3_000,
    show: async (at) => {
      const target = await this.#target(at);
      const conversationId = target.root ? `${target.conversation};messageid=${target.root}` : target.conversation;
      await this.#fetch("bot", "POST", `${this.#serviceUrl(target.conversation)}/v3/conversations/${conversationId}/activities`, { type: "typing" }, { once: true });
    },
  };

  async findSent(_to: Address, _sendId: string, _since: number): Promise<SentMessage | undefined> {
    return undefined;
  }

  /**
   * The converter parses GitHub's Markdown (https://github.com/vercel/chat/blob/chat%404.47.0/packages/chat/src/markdown.ts#L480-L481),
   * where a bare URL runs to the next space or < (https://github.github.com/gfm/#extended-url-autolink), so
   * "https://…，看看" would link "，看看" too.
   */
  #outgoing(text: string): { text: string; entities: Record<string, unknown>[] } {
    const linked = linkBareUrls(text, (url, touch) => (touch.after ? `<${url.replaceAll(">", "%3E")}>` : undefined));
    if (linked === text) return this.#rendered(text);
    const plain = this.#rendered(text);
    const explicit = this.#rendered(linked);
    return refusal(explicit.text) && !refusal(plain.text) ? plain : explicit;
  }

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

  async #target(to: Address): Promise<Where> {
    const parsed = this.#parse(to);
    if ("user" in parsed) return { conversation: await this.#dm(parsed.user) };
    if (parsed.root) return { conversation: parsed.conversation, root: parsed.root };
    if (parsed.message && placeKind(parsed.conversation, this.#state.conversations[parsed.conversation]?.type) === "channel") return { conversation: parsed.conversation, root: parsed.message };
    const chain = parsed.message ? await this.#chainOf(to, parsed.message) : undefined;
    return { conversation: parsed.conversation, ...(chain ? { chain } : {}) };
  }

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

  #serviceUrl(conversation?: string): string {
    const known = conversation ? this.#state.conversations[conversation]?.serviceUrl : undefined;
    return (
      known ??
      Object.values(this.#state.conversations).find((each) => each.serviceUrl)?.serviceUrl ??
      (this.#endpoints.serviceUrl ?? DEFAULT_SERVICE_URL).replace(/\/+$/, "")
    );
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("conversation" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    const type = reactionType(emoji);
    const conversationId = parsed.root ? `${parsed.conversation};messageid=${parsed.root}` : parsed.conversation;
    await this.#fetch("bot", remove ? "DELETE" : "PUT", `${this.#serviceUrl(parsed.conversation)}/v3/conversations/${conversationId}/activities/${parsed.message}/reactions/${encodeURIComponent(type)}`);
  }

  /** A pasted image comes with an authenticated download URL (https://learn.microsoft.com/microsoftteams/platform/bots/how-to/agents-inline-images#receive-inline-images). */
  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const url = new URL(file.url ?? "");
    let headers: Record<string, string> = {};
    if (url.protocol === "https:" && isSharePoint(url.hostname) && url.searchParams.has("tempauth")) {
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
    if (posted && conversation) await this.#sink?.sending(this.place(conversation));
    const result = await this.#fetch("bot", verb, `${this.#serviceUrl(conversation)}${path}${query?.size ? `?${query}` : ""}`, body);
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

  #connectorOrigins(): Set<string> {
    const urls = [...Object.values(this.#state.conversations).map((conversation) => conversation.serviceUrl), this.#endpoints.serviceUrl ?? DEFAULT_SERVICE_URL];
    return new Set(urls.flatMap((each) => (each ? [connectorOrigin(new URL(each))].filter((origin): origin is string => origin !== undefined) : [])));
  }

  get #requestTimeout(): number {
    return this.#endpoints.timeouts?.request ?? REQUEST_TIMEOUT_MS;
  }

  /** The SDK's getAppToken takes no AbortSignal (https://github.com/microsoft/teams.ts/blob/v2.2.2/packages/apps/src/token-provider.ts#L23). */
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

/** An activity's id allows de-duplication, and not every activity has one (https://github.com/microsoft/botframework-sdk/blob/ed8adc25069b8f94c18ff34cf834741f993dc360/specs/botframework-activity/botframework-activity.md#id). */
function activityEventId(activity: Activity): string {
  const where = whereOf(activity) ?? { conversation: "" };
  const id = activity.id ?? createHash("sha256").update(JSON.stringify(activity)).digest("hex").slice(0, 32);
  if (activity.type === "messageUpdate") return `${activity.channelData?.eventType ?? "messageUpdate"}:${messageKey(where, id)}:${activity.timestamp ?? ""}`;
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

function messageTime(id: string | undefined): number | undefined {
  return id && /^\d{12,14}$/.test(id) ? Number(id) : undefined;
}

function changedAfter(message: GraphMessage, since: number): boolean {
  const changed = Date.parse(message.lastModifiedDateTime ?? message.createdDateTime ?? "");
  return !Number.isFinite(changed) || changed > since;
}

function withoutReplies(message: GraphMessage): GraphMessage {
  const { replies: _replies, "replies@odata.nextLink": _next, ...rest } = message;
  return rest;
}

function placeKind(conversation: string, type: string | undefined): PlaceKind {
  if (type === "channel") return "channel";
  if (type === "groupChat") return "group";
  if (type === "personal") return "dm";
  if (/@thread\.(tacv2|skype)$/.test(conversation)) return "channel";
  if (/@thread\.v2$/.test(conversation)) return "group";
  return "dm";
}

function activityText(activity: Activity): { text: string; quoted?: string } {
  const html = (activity.attachments ?? []).find((attachment: any) => attachment?.contentType === "text/html" && typeof attachment.content === "string")?.content as string | undefined;
  const text = html ?? (typeof activity.text === "string" ? activity.text : "");
  if (activity.textFormat === "markdown" && !html) return { text };
  const { html: rest, quoted } = withoutQuote(text);
  return { text: htmlToMarkdown(rest), ...(quoted ? { quoted } : {}) };
}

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

function htmlQuote(html: string): NonNullable<Happening["quote"]> | undefined {
  const start = /<blockquote\b[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[^>]*>/i.exec(html);
  if (!start) return undefined;
  const end = html.indexOf("</blockquote>", start.index);
  const inside = html.slice(start.index + start[0].length, end === -1 ? undefined : end);
  const author = plain(/<strong\b[^>]*itemprop="mri"[^>]*>([\s\S]*?)<\/strong>/i.exec(inside)?.[1] ?? "");
  const text = plain(/<p\b[^>]*itemprop="preview"[^>]*>([\s\S]*?)<\/p>/i.exec(inside)?.[1] ?? "");
  return { ...(author ? { author } : {}), ...(text ? { text } : {}) };
}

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

function withoutQuote(html: string): { html: string; quoted?: string } {
  const start = /<blockquote\b[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[^>]*>/i.exec(html);
  if (!start) return { html };
  const end = html.indexOf("</blockquote>", start.index);
  const quoted = /\bitemid="([^"]+)"/.exec(start[0])?.[1];
  const rest = end === -1 ? html : html.slice(0, start.index) + html.slice(end + "</blockquote>".length);
  return { html: rest, ...(quoted ? { quoted } : {}) };
}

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

function htmlToMarkdown(html: string): string {
  if (!/[<&]/.test(html)) return html;
  const blocks = html
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_all, code: string) => `<p>\`\`\`\n${code.replace(/<br\s*\/?>/gi, "\n")}\n\`\`\`</p>`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|ul|ol|h\d|blockquote)>/gi, "$&\n\n");
  return converter.toMarkdown(blocks).trim();
}

function activityFiles(activity: Activity): { files?: FileInfo[] } {
  const files: FileInfo[] = [];
  for (const attachment of (activity.attachments ?? []) as Record<string, any>[]) {
    const type = String(attachment?.contentType ?? "");
    if (type === "application/vnd.microsoft.teams.file.download.info" && attachment.content?.downloadUrl) {
      files.push({ ...(attachment.name ? { name: attachment.name } : {}), ...(attachment.content.fileType ? { type: mimeOf(attachment.content.fileType) } : {}), url: attachment.content.downloadUrl });
    } else if (type.startsWith("image/") && attachment.contentUrl) {
      // Teams gives a pasted image the content type "image/*" (https://devblogs.microsoft.com/microsoft365dev/working-with-files-in-your-microsoft-teams-bot/).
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

function valuesText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "object") return `: ${String(value)}`;
  const lines = Object.entries(value as Record<string, unknown>).map(([key, each]) => `${key}: ${(typeof each === "string" ? each || "(empty)" : JSON.stringify(each)).replace(/\r?\n/g, "\n  ")}`);
  return lines.length ? `\n${lines.join("\n")}` : "";
}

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

function connectorOrigin(url: URL): string | undefined {
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(url.hostname)) return url.origin;
  return undefined;
}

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

function backoff(attempt: number): number {
  const base = Math.min(1000 * 2 ** (attempt - 1), 15_000);
  return base + Math.floor(Math.random() * base * 0.5);
}

const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

function notConnected(error: unknown): boolean {
  return connectFailure((error as { cause?: unknown } | undefined)?.cause);
}

/** When every address it tried fails, Node emits one AggregateError (https://nodejs.org/docs/latest-v24.x/api/net.html#socketconnectoptions-connectlistener). */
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
    return { conversations: value.conversations ?? {}, people: value.people ?? {}, dms: value.dms ?? {}, ...readCatchUp(value) };
  } catch {
    return { conversations: {}, people: {}, dms: {}, recovering: {} };
  }
}

