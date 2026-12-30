import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { SlackEvent } from "@chat-adapter/slack";
import { ErrorCode, LogLevel, WebClient } from "@slack/web-api";
import { Chat, convertEmojiPlaceholders, defaultEmojiResolver, type Message } from "chat";
import type {
  Address,
  ChannelAdapter,
  ChannelConfig,
  ChannelEnv,
  ChannelSink,
  FileInfo,
  FormOpening,
  Happening,
  MissedMessages,
  PersonInfo,
  PlaceInfo,
  PreviewInfo,
  SavedStarts,
  SentMessage,
  WorkingSign,
} from "../../core/channel.ts";
import { type AutomaticLine, beforePost, nestedOf, NotSent, quietLogger, Unclear } from "../../core/channel.ts";
import type { Choices } from "../../core/choices.ts";
import { expandHome, readSecrets } from "../../core/env-file.ts";
import { noForm, onceId, parseFormId } from "../../core/forms.ts";
import { download } from "../../core/request.ts";
import { linkBareUrls, type UrlTouch } from "../markdown.ts";
import { savedStarts } from "../saved-starts.ts";
import { asPost, GatewaySlackAdapter, keepEmphasis, markdownOfAst, SEND_EVENT_TYPE } from "./sdk.ts";

type Raw =
  | { source: "socket"; envelope: { type?: string; event_id?: string; event_time?: number; event?: SlackRawEvent } }
  | { source: "socket"; type: "interactive" | "slash_commands"; body: Record<string, any>; at?: number; form?: FormClick; opening?: FormOpening }
  | { source: "history"; channel: string; message: SlackMessage }
  | { source: "sent"; channel: string; message: SlackMessage }
  | { source: "form-failed"; at: number; body: Record<string, any>; form: FormClick; error: string };

type Ask = <T>(question: (client: WebClient) => Promise<T>) => Promise<T>;

type Interaction = Extract<Raw, { source: "socket"; body: unknown }>;

interface FormClick {
  name: string;
  extra?: string;
  action_id: string;
  opened?: string;
  missing?: string;
}

interface OpeningData {
  action_id?: string;
  label?: string;
  private_metadata?: string;
}

const OPENING_PREFIX = "pots-form:";

type SlackMessage = SlackEvent & {
  subtype?: string;
  room?: { created_by?: string; date_start?: number; date_end?: number; has_ended?: boolean; participant_history?: string[]; participants?: string[] };
  edited?: { user?: string; ts?: string };
  bot_profile?: { user_id?: string; name?: string };
  metadata?: { event_type?: string; event_payload?: { send_id?: string } };
  latest_reply?: string;
  blocks?: unknown[];
  root?: SlackMessage;
  attachments?: { from_url?: string; original_url?: string; title_link?: string; service_name?: string; title?: string; text?: string }[];
};

type SlackRawEvent = SlackMessage & {
  type?: string;
  event_ts?: string;
  message?: SlackMessage;
  previous_message?: SlackMessage;
  deleted_ts?: string;
  reaction?: string;
  item?: { type?: string; channel?: string; ts?: string };
  inviter?: string;
};

const PLACE_TTL_MS = 60 * 60_000;
const JOIN_NOTICE = "channel_join";
/** The most that Slack gives in one page: https://docs.slack.dev/reference/methods/conversations.history#arg_limit */
const HISTORY_PAGE = 999;
/** Slack's limit for markdown_text, in which the channel posts: https://docs.slack.dev/reference/methods/chat.postMessage */
const MAX_LENGTH = 12_000;
/** An actions block holds at most 25 elements: https://docs.slack.dev/reference/block-kit/blocks/actions-block */
const MAX_BUTTONS = 25;
/** A button's text has at most 75 characters: https://docs.slack.dev/reference/block-kit/block-elements/button-element */
const MAX_LABEL = 75;

type WebClientOptions = NonNullable<NonNullable<ConstructorParameters<typeof GatewaySlackAdapter>[0]>["webClientOptions"]>;

export type SlackRequests = Required<Pick<WebClientOptions, "retryConfig" | "timeout">>;

const BOUNDED_REQUESTS: SlackRequests = {
  timeout: 30_000,
  retryConfig: { retries: 5, factor: 2, minTimeout: 1_000, maxTimeout: 15_000, randomize: true, maxRetryTime: 60_000 },
};

const UPLOAD_MS_PER_BYTE = 60_000 / 5_000_000;

function uploadTime(timeout: number): NonNullable<WebClientOptions["requestInterceptor"]> {
  return (config) => {
    try {
      const length = (config.data as { getLengthSync?: () => number } | undefined)?.getLengthSync?.();
      if (typeof length === "number") config.timeout = timeout + Math.ceil(length * UPLOAD_MS_PER_BYTE);
    } catch {
    }
    return config;
  };
}

const SECRET_KEYS = ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"] as const;

function secretsFile(config: ChannelConfig): string {
  if (typeof config.secrets !== "string") throw new Error(`channel ${config.id}: "secrets" must name the env file with SLACK_APP_TOKEN and SLACK_BOT_TOKEN`);
  return expandHome(config.secrets);
}

export function validateChannel(config: ChannelConfig): void {
  readSecrets(secretsFile(config), SECRET_KEYS);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, apiUrl?: string, requests: SlackRequests = BOUNDED_REQUESTS): ChannelAdapter {
  return new SlackChannel(config.id, secretsFile(config), env, apiUrl, requests);
}

class SlackChannel implements ChannelAdapter {
  readonly id: string;
  readonly #secrets: string;
  readonly #env: ChannelEnv;
  readonly #apiUrl: string | undefined;
  readonly #requests: SlackRequests;
  #starts = 0;
  #socket?: GatewaySlackAdapter;
  #sdk?: GatewaySlackAdapter;
  #typingClient?: WebClient;
  #sink?: ChannelSink;
  #botToken?: string;
  #botUserId?: string;
  readonly #places = new Map<string, { info: PlaceInfo; at: number }>();

  constructor(id: string, secrets: string, env: ChannelEnv, apiUrl: string | undefined, requests: SlackRequests) {
    this.id = id;
    this.#secrets = secrets;
    this.#env = env;
    this.#apiUrl = apiUrl;
    this.#requests = requests;
  }

  get me(): PersonInfo | undefined {
    return this.#botUserId ? { address: this.person(this.#botUserId), name: this.#env.botName, bot: true } : undefined;
  }

  get #client() {
    if (!this.#sdk) throw new NotSent(`channel ${this.id} is not started`);
    return this.#sdk.client;
  }

  async start(sink: ChannelSink): Promise<void> {
    const start = ++this.#starts;
    const tokens = readSecrets(this.#secrets, SECRET_KEYS);
    const typingClient = this.#separateClient(tokens.SLACK_BOT_TOKEN!);
    const { user_id: botUserId } = await typingClient.auth.test().catch(connectFailed);
    if (!botUserId) throw new Error("Slack did not say who the bot is");
    const sdk = new GatewaySlackAdapter({
      mode: "socket",
      appToken: tokens.SLACK_APP_TOKEN!,
      botToken: tokens.SLACK_BOT_TOKEN!,
      userName: this.#env.botName,
      botUserId,
      logger: quietLogger(sink.log, "slack sdk"),
      webClientOptions: { ...this.#requests, requestInterceptor: uploadTime(this.#requests.timeout) },
      ...(this.#apiUrl ? { apiUrl: this.#apiUrl } : {}),
    });
    sdk.onSocketEvent = async (body, type) => {
      const { token: _token, ...stored } = body as Record<string, any>;
      if (type === "events_api") {
        await sink.receive(typeof stored.event_id === "string" ? stored.event_id : `${type}:${hashOf(stored)}`, { source: "socket", envelope: stored } satisfies Raw);
        return;
      }
      const id = stored.trigger_id ?? hashOf(stored);
      const raw: Raw = { source: "socket", type: type as "interactive" | "slash_commands", body: stored, at: Date.now() };
      const open = type === "interactive" ? await this.#prepareForm(sink, raw) : undefined;
      const button = stored.type === "block_actions" ? stored.actions?.find(singleUseButton) : undefined;
      const where = button ? this.#whereOf(stored) : undefined;
      const once = where?.message && where.place ? {
        message: where.message, place: where.place, thread: where.thread, person: stored.user?.id ? this.person(stored.user.id) : undefined,
      } : undefined;
      const press = await sink.receive(`${type}:${id}`, raw, once);
      if (press === "first") {
        void this.#markAnswer(stored, button).catch((error: unknown) => sink.log("buttons not changed", { error: slackError(error).message }));
      }
      // A trigger_id, which opens a form, expires three seconds after the click: https://docs.slack.dev/interactivity/handling-user-interaction#modal_responses
      open?.();
    };
    sdk.onSocketError = (error) => sink.log("event not stored, Slack will deliver it again", { error: String(error) });
    sdk.onConnection = (change) => sink.connection(change);
    if (start !== this.#starts) throw new Error(`channel ${this.id} stopped while it started`);
    this.#socket = sdk;
    const chat = new Chat({ userName: this.#env.botName, adapters: { slack: sdk }, state: createMemoryState(), logger: "warn" });
    await chat.initialize().catch(connectFailed);
    if (start !== this.#starts) throw new Error(`channel ${this.id} stopped while it started`);
    this.#sdk = sdk;
    this.#sink = sink;
    this.#typingClient = typingClient;
    this.#botToken = tokens.SLACK_BOT_TOKEN!;
    this.#botUserId = botUserId;
  }

  /** At a rate limit, a client of the Slack SDK that does not reject the call holds up all its calls: https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/web-api/src/WebClient.ts */
  #separateClient(token: string): WebClient {
    return new WebClient(token, {
      timeout: this.#requests.timeout,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      logLevel: LogLevel.ERROR,
      ...(this.#apiUrl ? { slackApiUrl: this.#apiUrl } : {}),
    });
  }

  async stop(): Promise<void> {
    this.#starts++;
    await this.#socket?.disconnect().catch(() => {});
  }

  savedStarts(): SavedStarts | undefined {
    return savedStarts<string>(join(this.#env.botDir, "channels", `${this.id}.json`), (channel) => this.place(channel), (ts) => tsToMs(ts));
  }

  async #markAnswer(body: Record<string, any>, button: Record<string, any>): Promise<void> {
    const message = body.message;
    if (!Array.isArray(message?.blocks)) throw new Error("Slack gave no message blocks with the click");
    const blocks = message.blocks.flatMap((block: Record<string, any>) => {
      if (block.type === "actions") {
        const elements = block.elements.filter((element: Record<string, any>) => !singleUseButton(element));
        return elements.length ? [{ ...block, elements }] : [];
      }
      if (singleUseButton(block.accessory)) {
        const { accessory: _button, ...rest } = block;
        return [rest];
      }
      return [block];
    });
    const label = button.text?.text ?? onceId(button.action_id);
    blocks.push({ type: "context", elements: [{ type: "plain_text", text: `✓ ${label} —` }, { type: "mrkdwn", text: `<@${body.user.id}>` }] });
    await this.#client.apiCall("chat.update", { channel: body.channel?.id ?? body.container.channel_id, ts: message.ts ?? body.container.message_ts, text: message.text, blocks });
  }

  async #prepareForm(sink: ChannelSink, raw: Interaction): Promise<(() => void) | undefined> {
    const body = raw.body;
    if (body.type === "view_submission" || body.type === "view_closed") {
      const metadata = body.view?.private_metadata;
      if (typeof metadata === "string" && metadata.startsWith(OPENING_PREFIX)) {
        const opening = await sink.formOpening(metadata.slice(OPENING_PREFIX.length));
        if (opening) raw.opening = opening;
      }
      return undefined;
    }
    if (body.type !== "block_actions") return undefined;
    const action = (body.actions as Record<string, any>[] | undefined)?.find((each) => parseFormId(each.action_id));
    const parsed = action && parseFormId(action.action_id);
    if (!action || !parsed) return undefined;
    const click: FormClick = { name: parsed.name, ...(parsed.extra !== undefined ? { extra: parsed.extra } : {}), action_id: action.action_id };
    raw.form = click;
    const view = await sink.form(parsed.name);
    const mismatch =
      view === undefined ? noForm(parsed.name) : view.type !== "modal" ? `the form ${parsed.name} is not a Slack view of type modal` : undefined;
    if (mismatch || typeof body.trigger_id !== "string") {
      click.missing = mismatch ?? "Slack gave no trigger_id with the click";
      return undefined;
    }
    const { private_metadata: own, ...rest } = view as Record<string, unknown>;
    const id = createHash("sha256").update(`${this.id}:${body.trigger_id}`).digest("base64url").slice(0, 24);
    click.opened = id;
    const where = this.#whereOf(body);
    const data: OpeningData = { action_id: action.action_id, ...(action.text?.text !== undefined ? { label: action.text.text } : {}), ...(typeof own === "string" ? { private_metadata: own } : {}) };
    await sink.formOpened(id, {
      form: parsed.name,
      ...(parsed.extra !== undefined ? { extra: parsed.extra } : {}),
      ...where,
      ...(body.user?.id ? { person: this.person(body.user.id) } : {}),
      data,
    });
    return () => {
      const opened = this.#client.apiCall("views.open", { trigger_id: body.trigger_id, view: { ...rest, private_metadata: `${OPENING_PREFIX}${id}` } });
      void opened.catch(async (error: unknown) => {
        const text = slackError(error).message;
        sink.log("form not opened", { form: parsed.name, error: text });
        const failed: Raw = { source: "form-failed", at: Date.now(), body, form: click, error: text };
        await sink.store(`form-failed:${id}`, failed).catch((stored: unknown) => sink.log("form failure not stored", { form: parsed.name, error: String(stored) }));
      });
    };
  }

  #whereOf(body: Record<string, any>): { place?: Address; thread?: Address; message?: Address } {
    const channel: string | undefined = body.channel?.id ?? body.container?.channel_id ?? body.channel_id;
    if (!channel) return {};
    const ts: string | undefined = body.message?.ts ?? body.container?.message_ts;
    const threadTs: string | undefined = body.message?.thread_ts ?? body.container?.thread_ts;
    return { place: this.place(channel), ...(threadTs ? { thread: this.message(channel, threadTs) } : {}), ...(ts ? { message: this.message(channel, ts) } : {}) };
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

  message(channel: string, ts: string): Address {
    return `${this.id}:#${channel}/${ts}`;
  }

  person(user: string): Address {
    return `${this.id}:@${user}`;
  }

  #parse(address: Address): { channel: string; ts?: string } | { user: string } {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#([A-Z0-9]+)(?:\/(\d+\.\d+))?$/.exec(rest);
    if (place) return { channel: place[1]!, ...(place[2] ? { ts: place[2] } : {}) };
    const person = /^@([A-Z0-9]+)$/.exec(rest);
    if (person) return { user: person[1]! };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  async translate(value: unknown, receivedAt = Date.now()): Promise<Happening[]> {
    const raw = value as Raw;
    if (raw.source === "history" || raw.source === "sent") {
      if (raw.message.subtype === JOIN_NOTICE) return [];
      return [await this.#messageHappening({ ...raw.message, channel: raw.channel })];
    }
    if (raw.source === "form-failed") return [await this.#formFailed(raw)];
    /*
     * Slack asks for an external select's options as the user types (https://docs.slack.dev/reference/block-kit/block-elements/select-menu-element#external_select_setup),
     * and over Socket Mode wants them in the ack (https://docs.slack.dev/apis/events-api/using-socket-mode#menu).
     */
    if ("body" in raw && raw.body.type === "block_suggestion") return [];
    if ("body" in raw) return [await this.#interaction(raw)];
    const event = raw.envelope.event;
    if (!event) return [await this.#other(raw.envelope.type ?? "event", raw.envelope, receivedAt)];
    const at = tsToMs(event.event_ts ?? event.ts ?? raw.envelope.event_time?.toString());
    switch (event.type) {
      case "message":
      case "app_mention":
        return this.#translateMessageEvent(event, at);
      case "reaction_added":
      case "reaction_removed": {
        const item = event.item ?? {};
        const place = item.channel ? await this.#placeInfo(item.channel) : undefined;
        return [
          {
            kind: event.type,
            at,
            ...(place ? { place } : {}),
            ...(item.channel && item.ts ? { message: this.message(item.channel, item.ts) } : {}),
            ...(event.user ? { person: await this.#personInfo(event.user) } : {}),
            fromMe: event.user === this.#botUserId,
            text: `:${event.reaction ?? "?"}:`,
            raw: event,
          },
        ];
      }
      case "member_joined_channel":
      case "member_left_channel": {
        if (event.channel) this.#places.delete(event.channel);
        const place = event.channel ? await this.#placeInfo(event.channel) : undefined;
        const actor = event.inviter ?? event.user;
        const inviter = event.inviter ? await this.#personInfo(event.inviter) : undefined;
        return [
          {
            kind: event.type === "member_joined_channel" ? "join" : "leave",
            at,
            ...(place ? { place } : {}),
            ...(event.user ? { person: await this.#personInfo(event.user) } : {}),
            fromMe: actor === this.#botUserId,
            ...(inviter ? { text: `invited by ${inviter.name ?? inviter.address} (${inviter.address})` } : {}),
            raw: event,
          },
        ];
      }
      default:
        return [await this.#other(event.type ?? "event", event, at)];
    }
  }

  async #other(name: string, event: Record<string, any>, at: number): Promise<Happening> {
    const idOf = (value: any): string | undefined => (typeof value === "string" ? value : value?.id);
    const channel = idOf(event.channel ?? event.channel_id ?? event.item?.channel);
    const user = idOf(event.user ?? event.user_id ?? event.channel?.creator);
    if (channel) this.#places.delete(channel);
    return {
      kind: "other",
      at,
      ...(channel ? { place: await this.#placeInfo(channel) } : {}),
      ...(user ? { person: await this.#personInfo(user) } : {}),
      fromMe: user !== undefined && user === this.#botUserId,
      text: name,
      raw: event,
      ...this.#nestedItem(event),
    };
  }

  /** A pin's event has the pinned message: https://docs.slack.dev/reference/events/pin_removed */
  #nestedItem(event: Record<string, any>): { nested?: NonNullable<Happening["nested"]> } {
    const message = event.item?.message as SlackMessage | undefined;
    const author = message && authorOf(message);
    if (!message || (author !== undefined && author === this.#botUserId)) return {};
    const { user, bot_id, ts, thread_ts } = message;
    return nestedOf([author && this.person(author)], { ...event, item: { ...event.item, message: { user, bot_id, ts, thread_ts } } });
  }

  async #translateMessageEvent(event: SlackRawEvent, at: number): Promise<Happening[]> {
    const channel = event.channel;
    const other = async () => [await this.#other(["message", event.subtype].filter(Boolean).join("."), event, at)];
    if (!channel) return other();
    switch (event.subtype) {
      case "message_changed": {
        const inner = { ...event.message, channel } as SlackMessage;
        const before = event.previous_message;
        if (!inner.ts) return other();
        const author = authorOf(inner);
        const huddle = await this.#huddleText(inner);
        const huddleChanged = huddle !== undefined && huddle !== (before ? await this.#huddleText({ ...before, channel }) : undefined);
        const textChanged = inner.text !== before?.text || inner.edited?.ts !== before?.edited?.ts;
        const common = {
          at: tsToMs((textChanged ? inner.edited?.ts : undefined) ?? event.event_ts ?? event.ts),
          place: await this.#placeInfo(channel),
          message: this.message(channel, inner.ts),
          ...(inner.thread_ts ? { thread: this.message(channel, inner.thread_ts) } : {}),
          fromMe: author === this.#botUserId,
          raw: inner,
          ...this.#nested(inner),
        };
        const person = author ? { person: await this.#personInfo(author, inner) } : {};
        if (inner.subtype === "tombstone") return [{ kind: "delete", ...common, ...person }];
        if (!textChanged && !huddleChanged) return [{ kind: "update", ...common, ...files(inner), ...previews(inner) }];
        const translated = await this.#sdk!.translate(inner);
        const text = huddle ?? markdownOf(translated);
        return [{ kind: "edit", ...common, ...person, text, mentionsMe: translated.isMention === true, mentions: this.#mentions(inner), ...files(inner), ...previews(inner) }];
      }
      case "message_deleted": {
        const before = event.previous_message;
        const ts = event.deleted_ts ?? before?.ts;
        if (!ts) return other();
        const author = before ? authorOf(before) : undefined;
        const nested = before ? this.#nested(before).nested : undefined;
        return [
          {
            kind: "delete",
            at,
            place: await this.#placeInfo(channel),
            message: this.message(channel, ts),
            ...(before?.thread_ts ? { thread: this.message(channel, before.thread_ts) } : {}),
            ...(author ? { person: await this.#personInfo(author, before) } : {}),
            fromMe: author === this.#botUserId,
            raw: event,
            ...(nested ? { nested: { ...nested, raw: { ...event, previous_message: nested.raw } } } : {}),
          },
        ];
      }
      case "message_replied": {
        const inner = event.message;
        if (!inner?.ts) return other();
        const author = authorOf(inner);
        return [
          {
            kind: "update",
            at,
            place: await this.#placeInfo(channel),
            message: this.message(channel, inner.ts),
            thread: this.message(channel, inner.thread_ts ?? inner.ts),
            fromMe: author === this.#botUserId,
            raw: inner,
          },
        ];
      }
      case JOIN_NOTICE:
        return [];
      default:
        return [await this.#messageHappening(event)];
    }
  }

  async #messageHappening(message: SlackMessage): Promise<Happening> {
    const channel = message.channel!;
    const ts = message.ts!;
    const translated = await this.#sdk!.translate(message);
    const author = authorOf(message);
    const thread = message.thread_ts ? this.message(channel, message.thread_ts) : undefined;
    const sendId = message.metadata?.event_type === SEND_EVENT_TYPE ? message.metadata.event_payload?.send_id : undefined;
    return {
      kind: "message",
      at: tsToMs(ts),
      place: await this.#placeInfo(channel),
      message: this.message(channel, ts),
      ...(thread ? { thread, threadRoot: thread } : {}),
      ...(thread && message.subtype === "thread_broadcast" ? { alsoInPlace: true } : {}),
      ...(author ? { person: await this.#personInfo(author, message) } : {}),
      fromMe: author === this.#botUserId,
      mentionsMe: translated.isMention === true,
      text: (await this.#huddleText(message)) ?? markdownOf(translated),
      mentions: this.#mentions(message),
      ...files(message),
      ...previews(message),
      ...(sendId ? { sendId } : {}),
      raw: message,
      ...this.#nested(message),
    };
  }

  #nested(message: SlackMessage): { nested?: NonNullable<Happening["nested"]> } {
    const root = message.root;
    const author = root ? authorOf(root) : undefined;
    if (!root || (author !== undefined && author === this.#botUserId)) return {};
    const { user, bot_id, ts, thread_ts } = root;
    return nestedOf([author && this.person(author)], { ...message, root: { user, bot_id, ts, thread_ts } });
  }

  async #interaction(raw: Interaction): Promise<Happening> {
    const { type, body } = raw;
    const at = raw.at ?? Date.now();
    const user: string | undefined = body.user?.id ?? body.user_id;
    const person = user ? { person: await this.#personInfo(user) } : {};
    if (type === "slash_commands") {
      const channel: string | undefined = body.channel_id;
      return {
        kind: "command",
        at,
        ...(channel ? { place: await this.#placeInfo(channel) } : {}),
        ...person,
        fromMe: false,
        text: `${body.command ?? ""} ${body.text ?? ""}`.trim(),
        raw: body,
      };
    }
    if (body.type === "view_submission" || body.type === "view_closed") {
      const opening = raw.opening;
      const where = opening ? await this.#openingPlace(opening) : {};
      return {
        kind: body.type === "view_submission" ? "form" : "interaction",
        at,
        ...where,
        ...person,
        fromMe: false,
        text: this.#viewText(body, opening),
        raw: { ...body, ...(opening ? { pots_form: opening } : {}) },
      };
    }
    const where = this.#whereOf(body);
    const place = where.place ? { place: await this.#placeInfo(this.#channelOf(where.place)) } : {};
    const actions = ((body.actions as Record<string, any>[] | undefined) ?? []).map((action) => this.#actionText(action));
    const form = raw.form;
    let text = actions.length ? actions.join("; ") : [body.type, body.callback_id].filter(Boolean).join(" ");
    if (form?.opened) text = `opened form ${form.name} for them: ${text}`;
    else if (form?.missing) text = `${text}, and no form opened: ${form.missing}`;
    return {
      kind: form?.opened ? "form_opened" : "interaction",
      at,
      ...place,
      ...(where.thread ? { thread: where.thread } : {}),
      ...(where.message ? { message: where.message } : {}),
      ...person,
      fromMe: false,
      text,
      raw: body,
    };
  }

  async #formFailed(raw: Extract<Raw, { source: "form-failed" }>): Promise<Happening> {
    const where = this.#whereOf(raw.body);
    const user: string | undefined = raw.body.user?.id;
    const action = ((raw.body.actions as Record<string, any>[] | undefined) ?? []).find((each) => each.action_id === raw.form.action_id);
    return {
      kind: "form",
      at: raw.at,
      ...(where.place ? { place: await this.#placeInfo(this.#channelOf(where.place)) } : {}),
      ...(where.thread ? { thread: where.thread } : {}),
      ...(where.message ? { message: where.message } : {}),
      ...(user ? { person: await this.#personInfo(user) } : {}),
      fromMe: false,
      text: `the form ${raw.form.name} did not open after they ${action ? this.#actionText(action) : `clicked ${raw.form.action_id}`}. Slack said: ${raw.error}`,
      raw: { ...raw.body, pots_form_error: raw.error },
    };
  }

  async #openingPlace(opening: FormOpening): Promise<Partial<Pick<Happening, "place" | "thread" | "message">>> {
    const ours = (address: Address | undefined) => (address && this.owns(address) ? address : undefined);
    const place = ours(opening.place);
    return {
      ...(place ? { place: await this.#placeInfo(this.#channelOf(place)) } : {}),
      ...(ours(opening.thread) ? { thread: opening.thread! } : {}),
      ...(ours(opening.message) ? { message: opening.message! } : {}),
    };
  }

  #channelOf(place: Address): string {
    const parsed = this.#parse(place);
    if (!("channel" in parsed)) throw new Error(`not a place: ${place}`);
    return parsed.channel;
  }

  #actionText(action: Record<string, any>): string {
    if (action.type === "button") {
      const label = action.text?.text;
      return `clicked button${label !== undefined ? ` "${label}"` : ""} (action_id ${onceId(action.action_id) ?? action.action_id}${action.value !== undefined ? `, value ${action.value}` : ""})`;
    }
    return `chose in ${action.type ?? "an element"} ${action.action_id}: ${this.#valueText(action)}`;
  }

  #viewText(body: Record<string, any>, opening: FormOpening | undefined): string {
    const view = body.view ?? {};
    const data = (opening?.data ?? {}) as OpeningData;
    const about = opening
      ? `form ${opening.form} (${[data.label !== undefined ? `button "${data.label}"` : undefined, data.action_id ? `action_id ${data.action_id}` : undefined, opening.extra !== undefined ? `extra: ${opening.extra}` : undefined]
          .filter(Boolean)
          .join(", ")})`
      : `a form${view.callback_id ? ` with callback_id ${view.callback_id}` : ""} (view ${view.id ?? "?"})`;
    const lines = [body.type === "view_closed" ? `closed ${about} without submitting it` : `submitted ${about}`];
    if (body.type === "view_submission") {
      const labels = new Map<string, string>();
      for (const block of (view.blocks as Record<string, any>[] | undefined) ?? []) {
        if (block.block_id && block.label?.text !== undefined) labels.set(block.block_id, block.label.text);
      }
      const values = (view.state?.values ?? {}) as Record<string, Record<string, Record<string, any>>>;
      const uses = new Map<string, number>();
      for (const actions of Object.values(values)) for (const actionId of Object.keys(actions)) uses.set(actionId, (uses.get(actionId) ?? 0) + 1);
      for (const [blockId, actions] of Object.entries(values)) {
        for (const [actionId, value] of Object.entries(actions)) {
          const id = (uses.get(actionId) ?? 0) > 1 ? `${blockId}.${actionId}` : actionId;
          const label = labels.get(blockId);
          lines.push(`${id}${label !== undefined ? ` ("${label}")` : ""}: ${this.#valueText(value).replace(/\r?\n/g, "\n  ")}`);
        }
      }
    }
    const metadata = opening ? data.private_metadata : view.private_metadata;
    if (metadata) lines.push(`private_metadata: ${metadata}`);
    return lines.join("\n");
  }

  #valueText(value: Record<string, any>): string {
    const none = "(none)";
    const list = (items: string[] | null | undefined, each: (item: string) => string) => (items ?? []).map(each).join(", ") || none;
    if (value.selected_option !== undefined) return optionText(value.selected_option);
    if (value.selected_options !== undefined) return (value.selected_options ?? []).map(optionText).join(", ") || none;
    if (value.selected_user !== undefined) return value.selected_user ? this.person(value.selected_user) : none;
    if (value.selected_users !== undefined) return list(value.selected_users, (user) => this.person(user));
    for (const key of ["selected_conversation", "selected_channel"]) if (value[key] !== undefined) return value[key] ? this.place(value[key]) : none;
    for (const key of ["selected_conversations", "selected_channels"]) if (value[key] !== undefined) return list(value[key], (channel) => this.place(channel));
    if (value.selected_date_time !== undefined) return value.selected_date_time ? new Date(value.selected_date_time * 1000).toISOString() : none;
    if (value.selected_date !== undefined) return value.selected_date ?? none;
    if (value.selected_time !== undefined) return value.selected_time ? `${value.selected_time}${value.timezone ? ` (${value.timezone})` : ""}` : none;
    if (value.rich_text_value !== undefined) return richText(value.rich_text_value) || "(empty)";
    if (value.files !== undefined) return ((value.files as { name?: string; id?: string }[] | null) ?? []).map((file) => file.name ?? file.id ?? "?").join(", ") || none;
    if ("value" in value) return value.value === null || value.value === undefined || value.value === "" ? "(empty)" : String(value.value);
    const { type: _type, action_id: _action, block_id: _block, action_ts: _ts, ...rest } = value;
    return JSON.stringify(rest);
  }

  #mentions(message: SlackMessage): Address[] {
    const users = new Set<string>();
    for (const match of (message.text ?? "").matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) users.add(match[1]!);
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        const node = value as Record<string, unknown>;
        if (node.type === "user" && typeof node.user_id === "string") users.add(node.user_id);
        Object.values(node).forEach(walk);
      }
    };
    walk(message.blocks);
    return [...users].map((user) => this.person(user));
  }

  async #personInfo(user: string, message?: SlackMessage): Promise<PersonInfo> {
    if (user === this.#botUserId) return this.me!;
    if (/^[UW]/.test(user)) {
      const info = await this.#sdk!.getUser(user);
      if (info) return { address: this.person(user), name: info.userName, realName: info.fullName, bot: info.isBot };
    }
    const name = message?.username ?? message?.bot_profile?.name;
    const bot = message?.bot_id !== undefined || message?.bot_profile !== undefined ? { bot: true } : {};
    return { address: this.person(user), ...(name ? { name } : {}), ...bot };
  }

  async #huddleText(message: SlackMessage): Promise<string | undefined> {
    const room = message.subtype === "huddle_thread" ? message.room : undefined;
    if (!room) return undefined;
    const name = async (user: string) => (await this.#personInfo(user)).name ?? user;
    const starter = room.created_by ? await name(room.created_by) : undefined;
    const people = await Promise.all((room.participant_history?.length ? room.participant_history : (room.participants ?? [])).map(name));
    const lines = [`A huddle${starter ? ` started by ${starter}` : ""}.`];
    if (people.length) lines.push(`In it: ${people.join(", ")}.`);
    if (room.has_ended && room.date_start && room.date_end) {
      const minutes = Math.max(1, Math.round((room.date_end - room.date_start) / 60));
      lines.push(`It ended after ${minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`}.`);
    }
    return lines.join(" ");
  }

  async #placeInfo(channel: string): Promise<PlaceInfo> {
    const cached = this.#places.get(channel);
    if (cached && Date.now() - cached.at < PLACE_TTL_MS) return cached.info;
    let info: PlaceInfo;
    try {
      const result = (await this.#client.conversations.info({ channel })).channel as
        | { name?: string; user?: string; is_im?: boolean; is_mpim?: boolean; purpose?: { value?: string }; topic?: { value?: string } }
        | undefined;
      const kind = result?.is_im ? "dm" : result?.is_mpim ? "group" : "channel";
      let name = result?.name;
      if (result?.is_im && result.user) name = (await this.#personInfo(result.user)).name ?? result.user;
      const description = kind === "dm" ? undefined : result?.purpose?.value || result?.topic?.value || "";
      info = { address: this.place(channel), kind, ...(name ? { name } : {}), ...(description !== undefined ? { description } : {}) };
    } catch (error) {
      this.#env.log("place lookup failed", { channel, error: String(error) });
      info = { address: this.place(channel), kind: channel.startsWith("D") ? "dm" : "channel" };
    }
    this.#places.set(channel, { info, at: Date.now() });
    return info;
  }

  async backfill(sink: ChannelSink, missed: MissedMessages): Promise<void> {
    if (!this.#botToken) throw new Error(`channel ${this.id} is not started`);
    const client = this.#separateClient(this.#botToken);
    const ask: Ask = async (question) => {
      for (;;) {
        missed.signal.throwIfAborted();
        try {
          return await question(client);
        } catch (error) {
          const { code, retryAfter = 1 } = error as { code?: string; retryAfter?: number };
          if (code !== ErrorCode.RateLimitedError) throw error;
          await sleep(retryAfter * 1_000, undefined, { signal: missed.signal });
        }
      }
    };
    for await (const conversation of paginate((cursor) =>
      ask(({ users }) => users.conversations({ types: "public_channel,private_channel,im,mpim", exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) })),
    )) {
      for (const { id } of (conversation as { channels?: { id?: string }[] }).channels ?? []) {
        if (!id) continue;
        await missed.read(this.place(id), async (since) => {
          try {
            await this.#backfillPlace(ask, sink, id, since);
          } catch (error) {
            if (!/channel_not_found|not_in_channel/.test(String(error))) throw error;
          }
        });
      }
    }
  }

  async #backfillPlace(ask: Ask, sink: ChannelSink, channel: string, sinceMs: number): Promise<void> {
    const since = ((sinceMs - 1) / 1000).toFixed(6);
    const known = (await sink.threads(this.place(channel))).flatMap((address) => (this.#parse(address) as { ts?: string }).ts ?? []).sort().reverse();
    const missed: SlackMessage[] = [];
    const answered = new Set<string>();
    for (let from: { latest: string; inclusive: boolean } | undefined; ; ) {
      const page = await ask(({ conversations }) => conversations.history({ channel, limit: HISTORY_PAGE, include_all_metadata: true, ...from }));
      const messages = (page.messages ?? []) as SlackMessage[];
      for (const message of messages) {
        if (!message.ts) continue;
        if (message.ts > since) missed.push(message);
        if (message.latest_reply && message.latest_reply > since) answered.add(message.ts);
      }
      const oldest = messages.at(-1)?.ts;
      if (!page.has_more || !oldest) break;
      const older = oldest > since ? undefined : known.find((thread) => thread < oldest);
      if (oldest <= since && older === undefined) break;
      from = older === undefined ? { latest: oldest, inclusive: false } : { latest: older, inclusive: true };
    }
    const store = (message: SlackMessage) => sink.receive(`history:${channel}:${message.ts}:${message.edited?.ts ?? ""}`, { source: "history", channel, message } satisfies Raw);
    for (const message of missed.reverse()) await store(message);
    for (const thread of [...answered].sort()) {
      try {
        for await (const page of paginate((cursor) =>
          ask(({ conversations }) => conversations.replies({ channel, ts: thread, oldest: since, inclusive: false, limit: 200, include_all_metadata: true, ...(cursor ? { cursor } : {}) })),
        )) {
          for (const message of (page as { messages?: SlackMessage[] }).messages ?? []) if (message.ts && message.ts !== thread && message.ts > since) await store(message);
        }
      } catch (error) {
        if (!/thread_not_found/.test(String(error))) throw error;
      }
    }
  }

  checkText(_to: Address, text: string): string | undefined {
    return refusal(this.#outgoing(text));
  }

  buttons(_to: Address, _text: string, choices: Choices): true | string {
    if (choices.length <= MAX_BUTTONS && choices.every((choice) => [...choice].length <= MAX_LABEL)) return true;
    return `Slack shows at most ${MAX_BUTTONS} buttons of at most ${MAX_LABEL} characters`;
  }

  send(to: Address, text: string, sendId: string, _line?: AutomaticLine, choices?: Choices): Promise<SentMessage> {
    return explained(this.#send(to, text, sendId, choices));
  }

  async #send(to: Address, text: string, sendId: string, choices?: Choices): Promise<SentMessage> {
    const markdown = this.#outgoing(text);
    const refused = refusal(markdown);
    if (refused) throw new NotSent(refused);
    if (!this.#sdk) throw new NotSent(`channel ${this.id} is not connected yet`);
    const { channel, threadTs } = await beforePost(() => explained(this.#target(to)));
    await this.#sink?.sending(this.place(channel));
    const posted = await this.#post(channel, threadTs, markdown, sendId, choices);
    if ("place" in posted) return posted;
    const response = posted.raw as { channel?: string; message?: SlackMessage };
    const message: SlackMessage = {
      metadata: { event_type: SEND_EVENT_TYPE, event_payload: { send_id: sendId } },
      ...(response.message ?? ({ type: "message", ts: posted.id, text, user: this.#botUserId } as SlackMessage)),
      ts: response.message?.ts ?? posted.id,
    };
    return { message: this.message(channel, message.ts!), place: this.place(channel), raw: { source: "sent", channel, message } satisfies Raw };
  }

  async #post(channel: string, threadTs: string | undefined, markdown: string, sendId: string, choices?: Choices) {
    const { retries = 10, factor = 2, minTimeout = 1_000, maxTimeout = Number.POSITIVE_INFINITY, maxRetryTime = Number.POSITIVE_INFINITY, randomize = false } =
      this.#requests.retryConfig;
    const started = Date.now();
    const look = () => this.#findSent(channel, threadTs, sendId, started);
    let unclear = false;
    for (let attempt = 1; ; attempt++) {
      try {
        if (unclear) {
          const found = await look();
          if (found) return found;
          unclear = false;
        }
        const threadId = this.#sdk!.threadIdFor(channel, threadTs);
        return await (choices ? this.#sdk!.postWithButtons(threadId, channel, threadTs, markdown, choices, sendId) : this.#sdk!.postWithSendId(threadId, markdown, sendId));
      } catch (error) {
        if (!unclear) {
          const code = (error as { code?: string } | undefined)?.code;
          if (code !== ErrorCode.RequestError && code !== ErrorCode.HTTPError) throw refusedBySlack(error) ? NotSent.from(slackError(error)) : error;
          unclear = true;
        }
        const left = maxRetryTime - (Date.now() - started);
        if (attempt > retries || left <= 0) {
          const found = await look().catch(() => undefined);
          if (found) return found;
          throw Object.assign(error as Error, { attemptNumber: attempt });
        }
        const random = randomize ? 1 + Math.random() : 1;
        await sleep(Math.min(Math.round(random * minTimeout * factor ** (attempt - 1)), maxTimeout, left));
      }
    }
  }

  async findSent(to: Address, sendId: string, since: number): Promise<SentMessage | undefined> {
    const { channel, threadTs } = await this.#target(to);
    return this.#findSent(channel, threadTs, sendId, since);
  }

  async #findSent(channel: string, threadTs: string | undefined, sendId: string, since: number): Promise<SentMessage | undefined> {
    if (!this.#botUserId) throw new Error(`channel ${this.id} does not know who the bot is yet`);
    const oldest = ((since - 60_000) / 1000).toFixed(6);
    const pages = threadTs
      ? paginate((cursor) => this.#client.conversations.replies({ channel, ts: threadTs, oldest, limit: 200, include_all_metadata: true, ...(cursor ? { cursor } : {}) }))
      : paginate((cursor) => this.#client.conversations.history({ channel, oldest, limit: 200, include_all_metadata: true, ...(cursor ? { cursor } : {}) }));
    for await (const page of pages) {
      for (const message of ((page as { messages?: SlackMessage[] }).messages ?? [])) {
        const mine = (message.user ?? message.bot_profile?.user_id) === this.#botUserId;
        if (mine && message.metadata?.event_type === SEND_EVENT_TYPE && message.metadata.event_payload?.send_id === sendId && message.ts) {
          return { message: this.message(channel, message.ts), place: this.place(channel), raw: { source: "history", channel, message } satisfies Raw };
        }
      }
    }
    return undefined;
  }

  readonly working: WorkingSign = {
    every: 5_000,
    show: (at, signal) => this.#status(at, "is working…", signal),
    stop: (at) => this.#status(at, ""),
  };

  readonly #statusIn = new Map<Address, { channel: string; threadTs?: string }>();

  async #status(at: Address, status: string, signal?: AbortSignal): Promise<void> {
    const parsed = this.#parse(at);
    if (!("channel" in parsed) || !parsed.ts) return;
    const client = this.#typingClient;
    if (!client) throw new Error(`channel ${this.id} is not started`);
    let thread = this.#statusIn.get(at);
    if (!thread) {
      const replies = await client.conversations.replies({ channel: parsed.channel, ts: parsed.ts, limit: 1 });
      const first = (replies.messages as SlackMessage[] | undefined)?.[0];
      thread = { channel: parsed.channel, threadTs: first?.thread_ts ?? parsed.ts };
      if (this.#statusIn.size >= 100) this.#statusIn.delete(this.#statusIn.keys().next().value!);
      this.#statusIn.set(at, thread);
      if (signal?.aborted) return;
    }
    if (!thread.threadTs) return;
    await client.assistant.threads.setStatus({ channel_id: thread.channel, thread_ts: thread.threadTs, status });
  }

  async #target(to: Address): Promise<{ channel: string; threadTs?: string }> {
    const parsed = this.#parse(to);
    if ("user" in parsed) {
      const opened = await this.#client.conversations.open({ users: parsed.user });
      const channel = (opened.channel as { id?: string } | undefined)?.id;
      if (!channel) throw new Error(`cannot open a DM with ${to}`);
      return { channel };
    }
    if (!parsed.ts) return { channel: parsed.channel };
    const logged = await this.#loggedThread(to, parsed.ts);
    if (logged) return { channel: parsed.channel, threadTs: logged };
    const replies = await this.#client.conversations.replies({ channel: parsed.channel, ts: parsed.ts, limit: 1 }).catch(() => undefined);
    const first = (replies?.messages as SlackMessage[] | undefined)?.[0];
    return { channel: parsed.channel, threadTs: first?.thread_ts ?? parsed.ts };
  }

  async #loggedThread(message: Address, ts: string): Promise<string | undefined> {
    const raws = ((await this.#sink?.logged(message)) ?? []) as { ts?: string; thread_ts?: string }[];
    const itself = raws.find((raw) => raw.ts === ts);
    return itself?.thread_ts ?? (raws.length > 0 ? ts : undefined);
  }

  #outgoing(text: string): string {
    const prefix = this.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentions = (markdown: string) =>
      markdown.replace(new RegExp(`<@?${prefix}:@([A-Z0-9]+)>`, "g"), "<@$1>").replace(new RegExp(`<@?${prefix}:#([A-Z0-9]+)>`, "g"), "<#$1>");
    const plain = mentions(text);
    const touches = (touch: UrlTouch) => touch.before || touch.after || /[^\x00-\x7f]/.test(touch.next);
    const linked = mentions(linkBareUrls(text, (url, touch) => (touches(touch) ? `<${url.replaceAll("|", "%7C").replaceAll(">", "%3E")}>` : undefined)));
    return [keepEmphasis(linked), linked, plain].find((markdown) => !refusal(markdown)) ?? linked;
  }

  react(message: Address, emoji: string, remove: boolean): Promise<void> {
    return explained(this.#react(message, emoji, remove));
  }

  async #react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("channel" in parsed) || !parsed.ts) throw new Error(`not a message address: ${message}`);
    const name = reactionName(emoji);
    try {
      if (remove) await this.#client.reactions.remove({ channel: parsed.channel, timestamp: parsed.ts, name });
      else await this.#client.reactions.add({ channel: parsed.channel, timestamp: parsed.ts, name });
    } catch (error) {
      if (!/already_reacted|no_reaction/.test(String(error))) throw error;
    }
  }

  async fetchFile(file: FileInfo, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    if (!this.#botToken) throw new Error(`channel ${this.id} is not started`);
    const url = new URL(file.url ?? "");
    const slack = url.protocol === "https:" && /(^|\.)(slack|slack-files)\.com$/.test(url.hostname);
    const fake = this.#apiUrl !== undefined && url.origin === new URL(this.#apiUrl).origin;
    if (!slack && !fake) throw new Error(`not a Slack file URL: ${url.origin}`);
    const response = await download("Slack", url, this.#requests.timeout, { headers: { authorization: `Bearer ${this.#botToken}` }, signal });
    if (!response.ok || !response.body) throw new Error(`Slack answered ${response.status} ${response.statusText}`);
    // Without files:read, Slack answers with an HTML page instead of the file: https://github.com/slackapi/node-slack-sdk/issues/308#issuecomment-782969739
    if (response.headers.get("content-type")?.startsWith("text/html") && !file.type?.startsWith("text/html")) {
      await response.body.cancel();
      throw new Error("Slack sent a web page instead of the file; the app may not have the files:read scope");
    }
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    return explained(this.#call(method, params));
  }

  async #call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const client = this.#client;
    const parts = method.split(".");
    let owner: any = client;
    for (const part of parts.slice(0, -1)) owner = owner?.[part];
    const helper = owner?.[parts.at(-1)!];
    const args = await withLocalFiles(params);
    if (Array.isArray(args.file_uploads)) {
      args.file_uploads = await Promise.all(args.file_uploads.map((upload: unknown) => (upload && typeof upload === "object" ? withLocalFiles(upload as Record<string, unknown>) : upload)));
    }
    const posted = method === "chat.postMessage" ? args.channel : method === "files.uploadV2" ? args.channel_id : undefined;
    if (typeof posted === "string" && /^[CDG][A-Z0-9]+$/.test(posted)) await this.#sink?.sending(this.place(posted));
    const sent = { left: false };
    return asPost(sent, () => (typeof helper === "function" ? helper.call(owner, args) : client.apiCall(method, args))).catch((error: unknown) => {
      throw sent.left && mayHaveGone(error) ? Unclear.from(slackError(error)) : error;
    });
  }
}

function slackError(error: unknown): Error {
  const data = (error as { data?: unknown } | undefined)?.data;
  if (!(error instanceof Error) || !data || typeof data !== "object") return error instanceof Error ? error : new Error(String(error));
  const { ok: _ok, ...answer } = data as Record<string, unknown>;
  // The Slack SDK adds an empty response_metadata when Slack sent none: https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/web-api/src/WebClient.ts#L930-L932
  if (answer.response_metadata && typeof answer.response_metadata === "object" && Object.keys(answer.response_metadata).length === 0) delete answer.response_metadata;
  return new Error(`${error.message}. Slack's answer: ${JSON.stringify(answer)}`, { cause: error });
}

function connectFailed(error: unknown): never {
  throw new Error(slackError(error).message, { cause: (error as { original?: unknown }).original ?? error });
}

function mayHaveGone(error: unknown): boolean {
  const { code } = error as { code?: string };
  return code === ErrorCode.RequestError || code === ErrorCode.HTTPError || (code === ErrorCode.PlatformError && !refusedBySlack(error));
}

/** With internal_error and fatal_error, "It's possible some aspect of the operation succeeded": https://docs.slack.dev/reference/methods/chat.postMessage#errors */
function refusedBySlack(error: unknown): boolean {
  const { code, data } = error as { code?: string; data?: { error?: string } };
  return code === ErrorCode.RateLimitedError || (code === ErrorCode.PlatformError && /^[a-z_]+$/.test(data?.error ?? "") && data?.error !== "internal_error" && data?.error !== "fatal_error");
}

async function explained<T>(work: Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await work;
  } catch (error) {
    const failed = slackError(error);
    const tries = (error as { attemptNumber?: unknown } | undefined)?.attemptNumber;
    if (typeof tries !== "number" || tries < 2) throw failed;
    throw new Error(`${failed.message}; tried for ${Math.round((Date.now() - started) / 1000)} s, then gave up`, { cause: error });
  }
}

async function withLocalFiles(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const file = params.file;
  if (typeof file !== "string" || !(isAbsolute(file) || file.startsWith("~/"))) return { ...params };
  return { ...params, file: await readFile(expandHome(file)) };
}

function optionText(option: { text?: { text?: string }; value?: string } | null | undefined): string {
  if (!option) return "(none)";
  const label = option.text?.text;
  return label !== undefined ? `"${label}" (value ${option.value ?? ""})` : `value ${option.value ?? ""}`;
}

function richText(value: unknown): string {
  const lines: string[] = [];
  let line = "";
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const item = node as Record<string, any>;
    if (typeof item.text === "string" && (item.type === "text" || item.type === "link")) line += item.text;
    else if (item.type === "link" && typeof item.url === "string") line += item.url;
    else if (item.type === "user" && item.user_id) line += `<@${item.user_id}>`;
    else if (item.type === "channel" && item.channel_id) line += `<#${item.channel_id}>`;
    else if (item.type === "emoji" && item.name) line += `:${item.name}:`;
    if (Array.isArray(item.elements)) {
      walk(item.elements);
      if (item.type !== "rich_text") {
        lines.push(line);
        line = "";
      }
    }
  };
  walk(value);
  if (line) lines.push(line);
  return lines.filter((each) => each !== "").join("\n");
}

function authorOf(message: SlackMessage): string | undefined {
  return message.user ?? message.bot_profile?.user_id ?? message.bot_id;
}

function files(message: SlackMessage): { files?: FileInfo[] } {
  if (!message.files?.length) return {};
  return {
    files: message.files.map((file) => ({
      ...(file.name ? { name: file.name } : {}),
      ...(file.mimetype ? { type: file.mimetype } : {}),
      ...(file.url_private ? { url: file.url_private } : {}),
      ...(typeof file.size === "number" ? { size: file.size } : {}),
    })),
  };
}

function previews(message: SlackMessage): { previews?: PreviewInfo[] } {
  if (!Array.isArray(message.attachments)) return {};
  return {
    previews: message.attachments.flatMap((a) => {
      const url = a.from_url ?? a.original_url;
      if (!url) return [];
      return [{ url, ...(a.service_name ? { site: a.service_name } : {}), ...(a.title ? { title: a.title } : {}), ...(a.text ? { text: a.text } : {}) }];
    }),
  };
}

function reactionName(emoji: string): string {
  const given = emoji.trim();
  const named = /^:?([\w+-]+(?:::skin-tone-[2-6])?):?$/.exec(given)?.[1];
  if (named) return named;
  const name = defaultEmojiResolver.toSlack(defaultEmojiResolver.fromGChat(given));
  if (!/^[\w+-]+$/.test(name)) throw new Error(`unknown emoji ${given}: give its Slack name, such as eyes or white_check_mark`);
  return name;
}

function markdownOf(message: Message<unknown>): string {
  return markdownOfAst(message.formatted).trimEnd();
}

function refusal(markdown: string): string | undefined {
  const length = [...convertEmojiPlaceholders(markdown, "slack")].length;
  return length > MAX_LENGTH ? `Slack allows at most ${MAX_LENGTH} characters in one message; this one has ${length}. Send it in parts.` : undefined;
}

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

function tsToMs(ts: string | undefined): number {
  const value = ts ? Number.parseFloat(ts) : Number.NaN;
  return Number.isFinite(value) ? Math.round(value * 1000) : Date.now();
}

async function* paginate<T extends { response_metadata?: { next_cursor?: string } }>(ask: (cursor?: string) => Promise<T>): AsyncGenerator<T> {
  let cursor: string | undefined;
  do {
    const page = await ask(cursor);
    yield page;
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
}

function singleUseButton(element: Record<string, any> | undefined): boolean {
  return element?.type === "button" && onceId(element.action_id) !== undefined;
}
