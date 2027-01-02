import { AsyncLocalStorage } from "node:async_hooks";
import { SlackAdapter, type SlackEvent } from "@chat-adapter/slack";
import { slackMrkdwnToMarkdown } from "@chat-adapter/slack/format";
import { ErrorCode, type RetryOptions, retryPolicies } from "@slack/web-api";
import { convertEmojiPlaceholders, type Message } from "chat";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import type { ConnectionChange } from "../../core/channel.ts";
import { type Choices, choiceId } from "../../core/choices.ts";
import { notConnected } from "../../core/not-connected.ts";
import { FLOW, type MarkdownNode } from "../markdown.ts";

export const SEND_EVENT_TYPE = "pi_durable_bot_send";

const markdownReader = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);
const markdownWriter = unified().use(remarkStringify).use(remarkGfm).use(remarkCjkFriendly);

export function markdownOfAst(ast: Message<unknown>["formatted"]): string {
  return markdownWriter.stringify(ast);
}

/**
 * A quote in Slack ends with its line (https://docs.slack.dev/messaging/formatting-message-text/#quotes),
 * but in Markdown the next line goes on in it, unless a blank line comes between (https://spec.commonmark.org/0.31.2/#paragraph-continuation-text).
 */
const LAST_LINE_OF_QUOTE = /^(?!(?:&gt;|>){3})((?:&gt;|>).*\n)(?=[^\n])(?!&gt;|>)/gm;
const endQuotes = (mrkdwn: string): string =>
  mrkdwn
    .split("```")
    .map((text, i) => (i % 2 ? text : text.replace(LAST_LINE_OF_QUOTE, "$1\n")))
    .join("```");

interface ParsedNode {
  type: string;
  ordered?: boolean;
  start?: number | null;
  spread?: boolean;
  position?: { start: { line: number; offset?: number }; end: { line: number } };
  children?: ParsedNode[];
}

/**
 * Slack's mrkdwn has no lists, so a number in it is text, shown as written (https://docs.slack.dev/messaging/formatting-message-text/).
 * A Markdown list numbers its items on from the first one's (https://spec.commonmark.org/0.31.2/#start-number), so an item whose number does not follow goes in a new list.
 */
function keepNumbers(node: ParsedNode, source: string): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    keepNumbers(child, source);
    return child.type === "list" && child.ordered ? listsByNumber(child, source) : [child];
  });
}

function listsByNumber(list: ParsedNode, source: string): ParsedNode[] {
  const items = list.children ?? [];
  const numbers = items.map((item) => Number(/^\d+/.exec(source.slice(item.position?.start.offset ?? source.length))?.[0]));
  if (numbers.some(Number.isNaN)) return [list];
  const lists: ParsedNode[] = [];
  items.forEach((item, i) => {
    const last = lists.at(-1);
    if (last && numbers[i] === numbers[i - 1]! + 1) last.children!.push(item);
    else lists.push({ ...list, start: numbers[i]!, children: [item] });
  });
  if (lists.length === 1) return [list];
  for (const each of lists) {
    const kept = each.children!;
    each.spread = kept.some((item, i) => item.spread || (i > 0 && item.position!.start.line > kept[i - 1]!.position!.end.line + 1));
  }
  return lists;
}

interface RunSide {
  marker: string;
  opens: boolean;
  inner: number;
  outer: number;
}

/**
 * Slack reads markdown_text by CommonMark's rules for * and _ runs (https://spec.commonmark.org/0.31.2/#left-flanking-delimiter-run),
 * but counts only ASCII punctuation as punctuation: to it the 。 in **"x"**。 is a letter, so the run does not close (https://github.com/Crokily/pi-durable-bot/pull/318).
 * Such a neighbour goes as a character reference, as mdast-util-to-markdown sends a letter that keeps a run from forming (https://github.com/syntax-tree/mdast-util-to-markdown/blob/2.2.0/lib/util/encode-info.js).
 */
export function keepEmphasis(markdown: string): string {
  if (!/[*_]/.test(markdown) || !/[^\x00-\x7f]/.test(markdown)) return markdown;
  // micromark reads the text after a leading byte order mark: https://github.com/micromark/micromark/blob/4.0.3/packages/micromark/dev/lib/preprocess.js#L50-L54
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const written = markdownReader.parse(source) as MarkdownNode;
  const sides: RunSide[] = [];
  const codePointAt = (at: number) => (/[\udc00-\udfff]/.test(source[at] ?? "") ? at - 1 : at);
  const past = (from: number, step: 1 | -1) => {
    let at = from;
    while (source[at] === source[from]) at += step;
    return at;
  };
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if ((node.type === "emphasis" || node.type === "strong") && start !== undefined && end !== undefined) {
      sides.push({ marker: source[start]!, opens: true, inner: past(start, 1), outer: codePointAt(past(start, -1)) });
      sides.push({ marker: source[start]!, opens: false, inner: codePointAt(past(end - 1, -1)), outer: past(end - 1, 1) });
    }
    node.children?.forEach(visit);
  };
  visit(written);
  const encoded = new Set<number>();
  const slackClass = (at: number): "space" | "punctuation" | "other" => {
    if (encoded.has(at)) return "punctuation";
    const code = source.codePointAt(at);
    if (code === undefined || /\s/u.test(String.fromCodePoint(code))) return "space";
    return /[!-/:-@[-`{-~]/.test(String.fromCodePoint(code)) ? "punctuation" : "other";
  };
  const slackForms = ({ marker, opens, inner, outer }: RunSide) => {
    const [before, after] = opens ? [slackClass(outer), slackClass(inner)] : [slackClass(inner), slackClass(outer)];
    const left = after !== "space" && (after !== "punctuation" || before !== "other");
    const right = before !== "space" && (before !== "punctuation" || after !== "other");
    if (marker === "*") return opens ? left : right;
    return opens ? left && (!right || before === "punctuation") : right && (!left || after === "punctuation");
  };
  for (let added = true; added; ) {
    added = false;
    for (const side of sides) {
      if (slackForms(side) || slackClass(side.outer) !== "other") continue;
      encoded.add(side.outer);
      added = true;
    }
  }
  if (!encoded.size) return markdown;
  const withReferences = (offsets: number[]) => {
    let out = "";
    let at = 0;
    for (const offset of offsets.sort((a, b) => a - b)) {
      const code = source.codePointAt(offset)!;
      out += `${source.slice(at, offset)}&#x${code.toString(16).toUpperCase()};`;
      at = offset + String.fromCodePoint(code).length;
    }
    return out + source.slice(at);
  };
  const reading = (node: MarkdownNode) => JSON.stringify(node, (key, value) => (key === "position" ? undefined : value));
  const misread: [number, number][] = [];
  const compare = (writtenNode: MarkdownNode, sentNode: MarkdownNode) => {
    if (reading(writtenNode) === reading(sentNode)) return;
    if (FLOW.has(writtenNode.type) && writtenNode.children?.length === sentNode.children?.length) {
      writtenNode.children!.forEach((child, i) => compare(child, sentNode.children![i]!));
    } else misread.push([writtenNode.position?.start.offset ?? 0, writtenNode.position?.end.offset ?? source.length]);
  };
  const all = withReferences([...encoded]);
  compare(written, markdownReader.parse(all) as MarkdownNode);
  if (!misread.length) return bom + all;
  const sent = withReferences([...encoded].filter((offset) => !misread.some(([from, to]) => offset >= from && offset < to)));
  return reading(markdownReader.parse(sent) as MarkdownNode) === reading(written) ? bom + sent : markdown;
}

const BESIDE_THE_TEXT = new Set(["actions", "context"]);
const NO_ITEMS = { type: "rich_text", elements: [{ type: "rich_text_list", elements: [] }] };

/**
 * Slack keeps the text of a message posted with blocks with its line breaks as spaces, and its rich_text as shown (https://github.com/Crokily/pi-durable-bot/pull/444).
 * The SDK reads rich_text only with a list in it, else the text: https://github.com/vercel/chat/blob/ae7c5ccb897cbd5e853883a3faaf928a4713c914/packages/adapter-slack/src/rich-text.ts#L79-L97
 */
function bodyInRichText(event: SlackEvent): SlackEvent {
  const blocks = event.blocks ?? [];
  const rich = blocks.filter((block) => block.type === "rich_text");
  if (!rich.length || rich.length === blocks.length || !blocks.every((block) => block.type === "rich_text" || BESIDE_THE_TEXT.has(block.type))) return event;
  return { ...event, blocks: [...rich, NO_ITEMS] };
}

const pendingMetadata = new AsyncLocalStorage<{ event_type: string; event_payload: { send_id: string } }>();
const posting = new AsyncLocalStorage<{ sent: { left: boolean }; started: boolean }>();

/**
 * Slack's methods that post a message; files.uploadV2 posts with files.completeUploadExternal, the last of its three requests: https://docs.slack.dev/reference/methods/files.completeUploadExternal
 * files.remote.share posts a remote file in channels: https://docs.slack.dev/reference/methods/files.remote.share
 */
const POSTS = /\/(?:chat\.(?:postMessage|postEphemeral|scheduleMessage|meMessage|startStream)|files\.(?:completeUploadExternal|remote\.share))$/;

export const asPost = <T>(sent: { left: boolean }, work: () => Promise<T>): Promise<T> => posting.run({ sent, started: false }, work);

type Ack = (response?: Record<string, unknown>) => Promise<void>;

interface SocketClient {
  start(): Promise<unknown>;
  disconnect(): Promise<void>;
  on(event: "connecting" | "connected" | "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "ws_message", listener: (data: unknown) => void): void;
}

interface SocketSide {
  socketClient: SocketClient | null;
  socketTransportOptions(): { clientOptions?: Record<string, unknown> };
}

export class GatewaySlackAdapter extends SlackAdapter {
  onSocketEvent?: (body: Record<string, unknown>, type: string) => Promise<void>;
  onSocketError?: (error: unknown) => void;
  onConnection?: (change: ConnectionChange) => void;
  #stopped = false;

  constructor(config: ConstructorParameters<typeof SlackAdapter>[0]) {
    const retryConfig: RetryOptions = { ...(config?.webClientOptions?.retryConfig ?? retryPolicies.tenRetriesInAboutThirtyMinutes) };
    /*
     * p-retry stops trying when onFailedAttempt throws (https://github.com/sindresorhus/p-retry/blob/v4.6.2/index.js#L66-L71),
     * and the Slack SDK passes its retryConfig to p-retry as it is (https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/web-api/src/WebClient.ts#L773).
     */
    (retryConfig as { onFailedAttempt?: (error: { code?: string; original?: unknown }) => void }).onFailedAttempt = (error) => {
      const post = posting.getStore();
      // A request error holds the error of the HTTP client as original: https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/web-api/src/errors.ts#L80-L88
      if (!post?.started || !(error.code === ErrorCode.HTTPError || (error.code === ErrorCode.RequestError && !notConnected(error.original)))) return;
      post.sent.left = true;
      throw error;
    };
    super({ ...config, webClientOptions: { ...config?.webClientOptions, retryConfig } });
    /*
     * The SDK posts with its _client, and call uses the client of the bot token (https://github.com/vercel/chat/blob/a8a5e71f338eb31a1439ecbcd6287ad48be95b43/packages/adapter-slack/src/index.ts).
     * Each sends a request, with its URL, through this.makeRequest, which tries it again (https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/web-api/src/WebClient.ts).
     */
    for (const client of [this._client, this.client] as unknown as { makeRequest(url: string, ...rest: unknown[]): Promise<unknown> }[]) {
      const makeRequest = client.makeRequest.bind(client);
      client.makeRequest = async (url, ...rest) => {
        const post = posting.getStore();
        if (!post || !POSTS.test(url)) return makeRequest(url, ...rest);
        post.started = true;
        const answer = await makeRequest(url, ...rest);
        post.sent.left = true;
        return answer;
      };
    }
    // The SDK's finalize turns bare @names into <@name>, then emoji placeholders: https://github.com/vercel/chat/blob/a8a5e71f338eb31a1439ecbcd6287ad48be95b43/packages/adapter-slack/src/markdown.ts#L346-L348
    (this.formatConverter as unknown as { finalize(text: string): string }).finalize = (text) => convertEmojiPlaceholders(text, "slack");
    // The SDK reads a message's mrkdwn as Markdown, then parses it: https://github.com/vercel/chat/blob/a8a5e71f338eb31a1439ecbcd6287ad48be95b43/packages/adapter-slack/src/markdown.ts#L225-L227
    (this.formatConverter as unknown as { toAst(mrkdwn: string): Message<unknown>["formatted"] }).toAst = (mrkdwn) => {
      const markdown = slackMrkdwnToMarkdown(endQuotes(mrkdwn));
      const ast = markdownReader.parse(markdown);
      keepNumbers(ast as ParsedNode, markdown);
      return ast as Message<unknown>["formatted"];
    };
    const side = this as unknown as SocketSide;
    const transport = side.socketTransportOptions.bind(this);
    side.socketTransportOptions = () => ({ clientOptions: { ...transport().clientOptions, timeout: config?.webClientOptions?.timeout, retryConfig: { retries: 0 } } });
  }

  protected override async startSocketMode(): Promise<void> {
    const starting = super.startSocketMode();
    const client = (this as unknown as SocketSide).socketClient;
    if (!client) return starting;
    const gaveUp = Promise.withResolvers<never>();
    let connected = false;
    let dropped = false;
    let reason: string | undefined;
    const start = client.start.bind(client);
    // After a close the SDK starts again, and nothing catches that start when it fails: https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/socket-mode/src/SocketModeClient.ts
    client.start = () =>
      start().catch((error: Error) => {
        if (connected && !this.#stopped) this.onConnection?.({ state: "gave up", reason: error.message });
        gaveUp.reject(error);
        return new Promise(() => {});
      });
    client.on("connecting", () => {
      if (this.#stopped) queueMicrotask(() => void client.disconnect());
    });
    client.on("error", (error) => void (reason = error.message));
    client.on("ws_message", (data) => {
      const text = String(data);
      if (/"type":\s*"disconnect"/.test(text)) reason = `Slack said ${/"reason":\s*"([^"]+)"/.exec(text)?.[1] ?? "disconnect"}`;
    });
    client.on("close", () => {
      if (!this.#stopped) this.onConnection?.({ state: "dropped", reason: reason ?? "the connection closed" });
      dropped = true;
      reason = undefined;
    });
    client.on("connected", () => {
      if (connected || dropped) this.onConnection?.({ state: "back", replayed: false });
      connected = true;
    });
    await Promise.race([starting, gaveUp.promise]);
  }

  override async disconnect(): Promise<void> {
    this.#stopped = true;
    await super.disconnect();
  }

  protected override async routeSocketEvent(
    body: Record<string, unknown>,
    eventType: string,
    ack: Ack,
    options?: Parameters<SlackAdapter["routeSocketEvent"]>[3],
    retryNum?: number,
  ): Promise<void> {
    if (!this.onSocketEvent || !["events_api", "interactive", "slash_commands"].includes(eventType)) {
      return super.routeSocketEvent(body, eventType, ack, options, retryNum);
    }
    try {
      await this.onSocketEvent(body, eventType);
    } catch (error) {
      // Without an ack, Slack sends the event again: https://docs.slack.dev/apis/events-api/using-socket-mode#events
      this.onSocketError?.(error);
      return;
    }
    await ack();
  }

  protected override async withToken<T extends Record<string, any>>(options: T): Promise<T & { token: string }> {
    const result = await super.withToken(options);
    const metadata = pendingMetadata.getStore();
    if (metadata && "channel" in options && ("text" in options || "markdown_text" in options || "blocks" in options)) {
      return { ...result, metadata };
    }
    return result;
  }

  protected override async resolveOutgoingMentions(text: string): Promise<string> {
    return text;
  }

  protected override async enrichLinks(links: Parameters<SlackAdapter["enrichLinks"]>[0]): ReturnType<SlackAdapter["enrichLinks"]> {
    return links;
  }

  postWithSendId(threadId: string, markdown: string, sendId: string) {
    return asPost({ left: false }, () => pendingMetadata.run({ event_type: SEND_EVENT_TYPE, event_payload: { send_id: sendId } }, () => this.postMessage(threadId, { markdown })));
  }

  /** Slack takes markdown_text without blocks only, so the text goes in a markdown block: https://docs.slack.dev/reference/block-kit/blocks/markdown-block */
  postWithButtons(threadId: string, channel: string, threadTs: string | undefined, markdown: string, choices: Choices, sendId: string) {
    const blocks = [
      { type: "markdown", text: convertEmojiPlaceholders(markdown, "slack") },
      { type: "actions", elements: choices.map((label, index) => ({ type: "button", action_id: choiceId(index), text: { type: "plain_text", text: label, emoji: true } })) },
    ];
    const text = this.formatConverter.toResponseUrlText({ markdown });
    return asPost({ left: false }, () =>
      pendingMetadata.run({ event_type: SEND_EVENT_TYPE, event_payload: { send_id: sendId } }, async () => {
        const options = { channel, ...(threadTs ? { thread_ts: threadTs } : {}), text, blocks, unfurl_links: false, unfurl_media: false };
        const result = await this._client.chat.postMessage(await this.withToken(options));
        return { id: result.ts!, threadId, raw: result };
      }),
    );
  }

  translate(event: SlackEvent): Promise<Message<unknown>> {
    return this.parseSlackMessage(bodyInRichText(event), this.encodeThreadId({ channel: event.channel ?? "", threadTs: event.thread_ts ?? event.ts ?? "" }));
  }

  threadIdFor(channel: string, threadTs?: string): string {
    return this.encodeThreadId({ channel, threadTs: threadTs ?? "" });
  }
}
