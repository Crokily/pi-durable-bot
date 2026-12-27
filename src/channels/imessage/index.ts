import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { parseMarkdown } from "chat";
import {
  type Address,
  type ChannelAdapter,
  type ChannelConfig,
  type ChannelEnv,
  type ChannelSink,
  type FileInfo,
  type Happening,
  MAY_HAVE_BEEN_SENT,
  type MissedMessages,
  NotSent,
  type PersonInfo,
  type PlaceInfo,
  type SentMessage,
  type WorkingSign,
} from "../../core/channel.ts";
import { expandHome, readSecrets, writeState } from "../../core/env-file.ts";
import type { MarkdownNode } from "../markdown.ts";
import { NotThere, Photon, PHOTON, type PhotonAttachment, type PhotonContent, type PhotonEvent, type PhotonMessage, type PhotonSpace, type PhotonUser, problemText } from "./photon.ts";

interface Raw extends PhotonEvent {
  readonly files?: Readonly<Record<string, PhotonAttachment>>;
  readonly sendId?: string;
}

interface Chat {
  readonly kind: "dm" | "group";
  readonly line: string;
  readonly handle?: string;
}

interface State {
  readonly project: string;
  readonly cursor: number;
  readonly chats: Readonly<Record<string, Chat>>;
}

type Parsed = { space: string; message?: string } | { handle: string };

const TYPING_MS = 15_000;
const LISTED = 200;

/** The six native Tapbacks: https://photon.codes/docs/beta/messaging/imessage/interactions#tapbacks */
const TAPBACKS: Readonly<Record<string, string>> = { love: "❤️", like: "👍", dislike: "👎", laugh: "😂", emphasize: "‼️", question: "❓" };

/** What Photon also gives as a message's content, but no one said: https://photon.codes/docs/beta/api-reference/messages/list-messages */
const NOT_SAID = /^(?:message|space)\.|^(?:typing|profile|poll\.vote)$/;

function settingsOf({ id, photon, secrets }: ChannelConfig): { project: string; secrets: string } {
  const project = (photon as { project?: unknown } | undefined)?.project;
  if (typeof project !== "string" || !/^pho_prj_\w+$/.test(project)) throw new Error(`channel ${id}: "photon" must give the project at Photon, such as { "project": "pho_prj_…" }`);
  if (typeof secrets !== "string") throw new Error(`channel ${id}: "secrets" must name the env file with PHOTON_API_KEY`);
  return { project, secrets: expandHome(secrets) };
}

const keyIn = (secrets: string) => readSecrets(secrets, ["PHOTON_API_KEY"]).PHOTON_API_KEY!;

export function validateChannel(config: ChannelConfig): void {
  keyIn(settingsOf(config).secrets);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, api = PHOTON): ChannelAdapter {
  return new IMessageChannel(config, env, api);
}

class IMessageChannel implements ChannelAdapter {
  readonly id: string;
  readonly me: PersonInfo;
  /** Photon keeps an Idempotency-Key for at least 24 hours: https://photon.codes/docs/beta/api-client/retries-and-timeouts#retention-window */
  readonly repeatsDroppedFor = 23 * 60 * 60_000;
  readonly #api: string;
  readonly #project: string;
  readonly #secrets: string;
  readonly #stateFile: string;
  #state: State;
  #photon?: Photon;
  #sink?: ChannelSink;
  #stopping = new AbortController();

  constructor(config: ChannelConfig, env: ChannelEnv, api: string) {
    const { project, secrets } = settingsOf(config);
    this.id = config.id;
    this.me = { address: `${config.id}:@me`, name: env.botName, bot: true };
    this.#api = api;
    this.#project = project;
    this.#secrets = secrets;
    this.#stateFile = join(env.botDir, "channels", `${config.id}.json`);
    this.#state = readState(this.#stateFile, project);
  }

  async start(sink: ChannelSink): Promise<void> {
    this.#stopping = new AbortController();
    this.#sink = sink;
    const photon = new Photon({ api: this.#api, project: this.#project, key: keyIn(this.#secrets), stopping: this.#stopping.signal });
    this.#photon = photon;
    await photon.get("");
    await photon.listen({
      cursor: () => this.#state.cursor,
      passed: (cursor) => this.#save({ cursor }),
      take: async (event) => {
        if (event.source?.startsWith("imessage.")) await this.#take(event, sink);
      },
      changed: (change) => sink.connection(change),
      log: (message, data) => sink.log(message, data),
    });
  }

  async stop(): Promise<void> {
    this.#stopping.abort(new Error(`channel ${this.id} stopped`));
  }

  async backfill(sink: ChannelSink, { since, signal }: MissedMessages): Promise<void> {
    const query = { updatedSince: new Date(since).toISOString(), orderBy: "updated_at", order: "asc", direction: "received", platform: "imessage", pageSize: LISTED };
    let pageToken: string | undefined;
    do {
      const page: { items: PhotonMessage[]; nextPageToken?: string | null } = await this.#started.get("messages", { ...query, ...(pageToken ? { pageToken } : {}) }, signal);
      for (const object of page.items) await this.#store({ type: "message.received", timestamp: object.timestamps?.receivedAt ?? object.createdAt, data: { object } }, sink);
      pageToken = page.nextPageToken ?? undefined;
    } while (pageToken);
  }

  /** An event carries the message as it was then, may come days later, and not in order: https://photon.codes/docs/beta/message-delivery/event-types#messages-spaces-and-calls */
  async #take(event: PhotonEvent, sink: ChannelSink): Promise<void> {
    const then = messageOf(event);
    const changes = then && then.content.type !== "typing" && (event.type === "message.received" || event.type === "message.updated");
    const now = changes ? await this.#started.get<PhotonMessage>(`messages/${then.id}`).catch((error: unknown) => (error instanceof NotThere ? then : Promise.reject(error))) : then;
    await this.#store(now ? { ...event, data: { ...event.data, object: now } } : event, sink);
  }

  async #store(event: PhotonEvent, sink: ChannelSink): Promise<void> {
    const message = messageOf(event);
    if (message) this.#learn(message);
    const ids = message && event.type === "message.received" ? attachmentsOf(message.content) : [];
    const found = await Promise.all(ids.map((id) => this.#started.get<PhotonAttachment>(`attachments/${id}`).catch(() => undefined)));
    const files = Object.fromEntries(found.flatMap((file) => (file ? [[file.id, file]] : [])));
    await sink.receive(eventId(event), { ...event, ...(ids.length ? { files } : {}) } satisfies Raw);
  }

  #learn({ space, sentBy, receivedBy, addressedTo }: PhotonMessage): void {
    const users = [sentBy, receivedBy, addressedTo];
    const line = users.find((user) => user?.kind === "agent")?.id;
    if (!line) return;
    const kind = kindOf(space);
    const handle = kind === "dm" ? users.find((user) => user && user.kind !== "agent")?.handle : undefined;
    const { [space.id]: known, ...others } = this.#state.chats;
    if (known?.line === line && (!handle || known.handle === normal(handle))) return;
    this.#save({ chats: { ...others, [space.id]: { kind, line, ...(handle ? { handle: normal(handle) } : {}) } } });
  }

  #save(change: Partial<State>): void {
    this.#state = { ...this.#state, ...change };
    try {
      writeState(this.#stateFile, this.#state);
    } catch (error) {
      this.#sink?.log("iMessage state not written", { file: this.#stateFile, error: String(error) });
    }
  }

  get #started(): Photon {
    if (!this.#photon) throw new NotSent(`channel ${this.id} is not started`);
    return this.#photon;
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "space" in parsed ? this.place(parsed.space) : undefined;
  }

  place(space: string): Address {
    return `${this.id}:#${space}`;
  }

  message(space: string, message: string): Address {
    return `${this.id}:#${space}/${message}`;
  }

  person(handle: string, proven = true): Address {
    return `${this.id}:${proven ? "@" : "unverified:"}${normal(handle)}`;
  }

  #parse(address: Address): Parsed {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const [, space, message] = /^#(\w+)(?:\/(\w+))?$/.exec(rest) ?? [];
    if (space) return { space, ...(message ? { message } : {}) };
    const [, handle] = /^(?:@|unverified:)([^\s/]+)$/.exec(rest) ?? [];
    if (handle) return { handle: normal(handle) };
    throw new Error(`not a ${this.id} address: ${address}`);
  }

  async translate(value: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    const raw = value as Raw;
    const base = { at: Date.parse(raw.timestamp) || receivedAt, fromMe: false, raw: value };
    const message = messageOf(raw);
    return message ? this.#aboutMessage(raw, message, base) : [await this.#aboutOther(raw, base)];
  }

  #aboutMessage(raw: Raw, message: PhotonMessage, { at, raw: value }: { at: number; raw: unknown }): Happening[] {
    const { content, sentBy, receivedBy, addressedTo, parentMessageId, space, failure } = message;
    const address = this.message(space.id, message.id);
    const parent = parentMessageId === undefined ? undefined : this.message(space.id, parentMessageId);
    const about = { at, place: this.#placeOf(space), raw: value };
    const proven = message.metadata?.transport === "imessage";
    const by = (user: PhotonUser | undefined, sure = proven) =>
      user?.kind === "agent" ? { person: this.me, fromMe: true } : { ...(user?.handle ? { person: this.#personOf(user.handle, sure) } : {}), fromMe: false };
    const actor = raw.data.actorId === undefined ? sentBy : [sentBy, receivedBy, addressedTo].find((user) => user?.id === raw.data.actorId);
    const said = content.type !== "reaction" && !NOT_SAID.test(content.type);
    const mentions = mentionsIn(content);
    const words = {
      message: address,
      text: textOf(content),
      ...(mentions.length ? { mentions: mentions.map(({ handle }) => this.person(handle)), mentionsMe: mentions.some(({ handle }) => receivedBy?.handle !== undefined && normal(handle) === normal(receivedBy.handle)) } : {}),
    };
    const state = stateOf(raw.type, message);
    if (state && !said) {
      if (!parent || content.type !== "reaction") return [{ ...about, ...by(sentBy), kind: "state", text: content.type }];
      return [{ ...about, ...by(actor), kind: state === "deleted" ? "reaction_removed" : "reaction_added", message: parent, text: emojiOf(content) }];
    }
    if (state) {
      const files = attachmentsOf(content).map((id) => this.#fileOf(id, raw.files?.[id]));
      const first = { ...about, ...by(sentBy), ...words, at: Date.parse(message.timestamps?.receivedAt ?? message.createdAt), kind: "message", ...(parent ? { replyTo: parent } : {}), ...(files.length ? { files } : {}), ...(raw.sendId ? { sendId: raw.sendId } : {}) };
      if (state === "edited") return [first, { ...about, ...by(actor), ...words, at: Date.parse(message.updatedAt!), kind: "edit" }];
      if (state === "deleted") return [{ ...first, past: true }, { ...about, ...by(actor), at: Date.parse(message.deletedAt!), kind: "delete", message: address }];
      return [first];
    }
    const own = { ...about, ...by(addressedTo, true), message: said ? address : (parent ?? address) };
    const outcome = { "message.delivered": "delivered", "message.accepted": "sent" }[raw.type];
    if (outcome) return [said ? { ...own, kind: "receipt", text: outcome } : { ...own, kind: "state", text: `${content.type} ${outcome}` }];
    if (raw.type !== "message.failed") return [{ ...own, kind: "state", text: raw.type }];
    const what = said ? "this message" : `your ${content.type} on this message`;
    // https://photon.codes/docs/beta/api-reference/problems/catalog#message-submission-unknown
    const text = failure?.code === "MESSAGE_SUBMISSION_UNKNOWN" ? `Photon does not know whether ${what} went out: ${MAY_HAVE_BEEN_SENT}` : `iMessage did not deliver ${what}: ${problemText(failure)}`;
    return [{ ...own, kind: "system", text }];
  }

  async #aboutOther({ type, data }: Raw, base: { at: number; fromMe: boolean; raw: unknown }): Promise<Happening> {
    const message = data.target?.messageId ?? data.read?.lastReadMessageId;
    const named = type.startsWith("space.") ? (data.object as PhotonSpace | undefined) : undefined;
    const space = named?.id ?? data.spaceId ?? data.target?.spaceId ?? (message && (await this.#spaceOf(message)));
    const chat = space ? this.#state.chats[space] : undefined;
    const about = {
      ...base,
      ...(space ? { place: this.#placeOf(named ?? { id: space }) } : {}),
      ...(space && message ? { message: this.message(space, message) } : {}),
      ...(chat?.handle ? { person: this.#personOf(chat.handle) } : {}),
    };
    if (type === "space.reads.updated" && data.read?.userId !== chat?.line) return { ...about, kind: "receipt", text: "read" };
    if (type.endsWith(".failed")) return { ...about, kind: "system", text: `${type}: ${problemText(data.error)}` };
    return { ...about, kind: type.startsWith("space.") ? "state" : "other", text: type };
  }

  async #spaceOf(message: string): Promise<string | undefined> {
    for (const space of Object.keys(this.#state.chats)) if ((await this.#sink?.logged(this.message(space, message)))?.length) return space;
    return undefined;
  }

  #placeOf(space: PhotonSpace): PlaceInfo {
    const chat = this.#state.chats[space.id];
    const name = space.name ?? chat?.handle;
    return { address: this.place(space.id), kind: space.kind ? kindOf(space) : (chat?.kind ?? "dm"), ...(name ? { name } : {}) };
  }

  #personOf(handle: string, proven = true): PersonInfo {
    return { address: this.person(handle, proven), name: normal(handle), bot: false };
  }

  #fileOf(id: string, { filename, contentType, sizeBytes }: Partial<PhotonAttachment> = {}): FileInfo {
    const known = { ...(filename ? { name: filename } : {}), ...(contentType ? { type: contentType } : {}), ...(sizeBytes ? { size: sizeBytes } : {}) };
    return { ...known, url: `${this.#fileUrls}${id}/content` };
  }

  get #fileUrls(): string {
    return `${this.#api}/v1/projects/${this.#project}/attachments/`;
  }

  async fetchFile({ url }: FileInfo, signal: AbortSignal): Promise<Readable> {
    if (!url?.startsWith(this.#fileUrls)) throw new Error(`not a file of this Photon project: ${url}`);
    const response = await this.#started.download(url, signal);
    if (!response.ok || !response.body) throw new Error(`Photon answered ${response.status} ${response.statusText}`);
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const { space, message: parentMessageId, line } = this.#target(to);
    await this.#sink?.sending(this.place(space));
    const content = { type: "text", format: "markdown", text: outgoing(text) };
    const sent = await this.#started.change<PhotonMessage>("POST", "messages", { spaceId: space, senderId: line, ...(parentMessageId ? { parentMessageId } : {}), content }, { sendId });
    return { message: this.message(space, sent.id), place: this.place(space), raw: { ...dispatched({ ...sent, content: { ...content, text } }), sendId } satisfies Raw };
  }

  #target(to: Address): { space: string; message?: string; line: string } {
    const parsed = this.#parse(to);
    const at = "space" in parsed ? parsed : { space: Object.keys(this.#state.chats).findLast((space) => this.#state.chats[space]!.handle === parsed.handle) };
    const line = at.space && this.#state.chats[at.space]?.line;
    if (!at.space || !line) throw new NotSent(`no iMessage of ${to} has come to this bot yet, and on a shared number of Photon's the person writes first`);
    return { ...at, space: at.space, line };
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const { space: spaceId, message: parentMessageId, line: senderId } = this.#target(message);
    if (!parentMessageId) throw new Error(`not a message address: ${message}`);
    if (!remove) {
      const native = Object.keys(TAPBACKS).find((name) => bare(TAPBACKS[name]!) === bare(emoji));
      const content = { type: "reaction", ...(native ? { kind: "native", reaction: native } : { kind: "emoji", reaction: emoji }) };
      return this.#logOwn(await this.#started.change<PhotonMessage>("POST", "messages", { spaceId, senderId, parentMessageId, content }));
    }
    const { items } = await this.#started.get<{ items: PhotonMessage[] }>("messages", { spaceId, perspectiveUserId: senderId, direction: "sent", includeDeleted: false, pageSize: LISTED });
    const own = items.find((item) => item.parentMessageId === parentMessageId && item.content.type === "reaction" && bare(emojiOf(item.content)) === bare(emoji));
    if (!own) throw new Error(`no ${emoji} of yours on this message among your last ${LISTED} messages there`);
    await this.#started.change("DELETE", `messages/${own.id}`, undefined);
  }

  readonly working: WorkingSign = {
    every: TYPING_MS,
    show: (at, signal) => this.#typing(at, true, signal),
    stop: (at) => this.#typing(at, false),
  };

  async #typing(at: Address, active: boolean, signal?: AbortSignal): Promise<void> {
    const { space: spaceId, line: senderId } = this.#target(at);
    await this.#started.change("POST", "messages", { spaceId, senderId, content: { type: "typing", active } }, signal ? { signal } : {});
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const [, verb = "POST", path] = /^(?:(GET|POST|PATCH|PUT|DELETE)\s+)?\/?(\S+)$/.exec(method.trim()) ?? [];
    if (!path) throw new Error(`call takes a method and a path of Photon's API under your project, such as "GET messages"; not ${JSON.stringify(method)}`);
    if (verb === "GET") return this.#started.get(path, params);
    if (verb === "POST" && path === "attachments") {
      const { path: file, contentType } = params;
      if (typeof file !== "string" || !isAbsolute(expandHome(file)) || typeof contentType !== "string") throw new Error('"POST attachments" takes { "path": "/full/path/report.pdf", "contentType": "application/pdf" }');
      return this.#started.upload(expandHome(file), contentType);
    }
    if (verb !== "POST" || path !== "messages") return this.#started.change(verb, path, Object.keys(params).length ? params : undefined);
    const space = String(params.spaceId);
    const type = (params.content as PhotonContent | undefined)?.type;
    if (type !== "typing" && type !== "reaction") await this.#sink?.sending(this.place(space));
    const sent = await this.#started.change<PhotonMessage>("POST", "messages", { senderId: this.#state.chats[space]?.line, ...params });
    if (type !== "typing") await this.#logOwn(sent);
    return sent;
  }

  async #logOwn(sent: PhotonMessage): Promise<void> {
    this.#learn(sent);
    const event = dispatched(sent);
    await this.#sink?.store(eventId(event), event).catch((error: unknown) => this.#sink?.log("sent iMessage not stored", { error: String(error) }));
  }
}

const dispatched = (object: PhotonMessage): PhotonEvent => ({ type: "message.dispatched", timestamp: object.createdAt, data: { object } });

const messageOf = ({ data: { object } }: PhotonEvent): PhotonMessage | undefined => (object && "content" in object ? object : undefined);

type MessageState = "new" | "edited" | "deleted";

/** Photon also gives the message as it is now, so its times say more than the type of the event: https://photon.codes/docs/beta/api-reference/messages/list-messages */
function stateOf(type: string, { createdAt, updatedAt = createdAt, deletedAt }: PhotonMessage): MessageState | undefined {
  if (type === "message.dispatched") return "new";
  if (type !== "message.received" && type !== "message.updated" && type !== "message.deleted") return undefined;
  if (deletedAt) return "deleted";
  return type === "message.updated" || updatedAt !== createdAt ? "edited" : "new";
}

function eventId(event: PhotonEvent): string {
  const message = messageOf(event);
  const state = message && stateOf(event.type, message);
  if (!state) return event.id!;
  return state === "edited" ? `edited:${message.id}:${message.updatedAt}` : `${state === "new" ? "message" : state}:${message.id}`;
}

const kindOf = ({ kind }: PhotonSpace) => (kind === "direct" ? "dm" : "group");

const normal = (handle: string) => (handle.includes("@") ? handle.toLowerCase() : handle);

const bare = (emoji: string) => emoji.replaceAll("\ufe0f", "");

const emojiOf = ({ kind, reaction }: PhotonContent): string => (kind === "native" ? (TAPBACKS[reaction!] ?? reaction!) : (reaction ?? `[${kind}]`));

function attachmentsOf({ attachmentId, parts = [], layout }: PhotonContent): string[] {
  return [attachmentId, layout?.imageAttachmentId, ...parts.flatMap(attachmentsOf)].filter((id) => id !== undefined);
}

function textOf(content: PhotonContent): string {
  switch (content.type) {
    case "text":
      return content.format === "xml" ? textOfXml(content.text!) : content.text!;
    case "attachment":
    case "voice":
    case "sticker":
      return "";
    case "group":
      return (content.parts ?? []).map(textOf).filter(Boolean).join("\n");
    case "poll": {
      const votes = (id: string | undefined) => (content.votes ?? []).filter(({ optionIds }) => id !== undefined && optionIds?.includes(id)).length;
      return ["[poll]", content.question, ...(content.options ?? []).map(({ id, text }) => `- ${text} (${votes(id)} voted)`)].filter(Boolean).join("\n");
    }
    case "app": {
      const { imageAttachmentId: _, ...lines } = content.layout ?? {};
      return ["[app card]", ...Object.values(lines), content.fallbackText, content.url].filter(Boolean).join("\n");
    }
    default:
      return `[${content.type}]`;
  }
}

/** https://photon.codes/docs/beta/messaging/imessage/text-effects#read-mentions-and-effects-you-receive */
const ENTITIES: Readonly<Record<string, string>> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
const textOfXml = (xml: string) => xml.replace(/<[^>]*>/g, "").replace(/&\w+;/g, (entity) => ENTITIES[entity] ?? entity);

function mentionsIn({ type, format, text, parts = [] }: PhotonContent): { handle: string }[] {
  if (type === "group") return parts.flatMap(mentionsIn);
  if (type !== "text" || format !== "xml") return [];
  return [...text!.matchAll(/<mention\b[^>]*?\bhandle="([^"]+)"/g)].map(([, handle]) => ({ handle: handle! }));
}

/** Photon refuses Markdown with HTML in it: https://photon.codes/docs/beta/core-concepts/messages#choose-a-text-format */
function outgoing(markdown: string): string {
  const edits: { from: number; to: number; text: string }[] = [];
  const visit = ({ type, url, position, children = [] }: MarkdownNode) => {
    const [from, to] = [position?.start.offset ?? 0, position?.end.offset ?? 0];
    if (type === "html") for (const { index } of markdown.slice(from, to).matchAll(/</g)) edits.push({ from: from + index, to: from + index, text: "\\" });
    const words = type === "link" && markdown[from] === "[" ? children.at(-1)?.position?.end.offset : undefined;
    if (words) edits.push({ from, to: from + 1, text: "" });
    children.forEach(visit);
    if (words) edits.push({ from: words, to, text: markdown.slice(from + 1, words) === url ? "" : ` (${url})` });
  };
  visit(parseMarkdown(markdown) as MarkdownNode);
  return edits.map(({ from, text }, i) => `${markdown.slice(edits[i - 1]?.to ?? 0, from)}${text}`).join("") + markdown.slice(edits.at(-1)?.to ?? 0);
}

function readState(file: string, project: string): State {
  try {
    const state = JSON.parse(readFileSync(file, "utf8")) as State;
    if (state.project === project) return state;
  } catch {}
  return { project, cursor: 0, chats: {} };
}
