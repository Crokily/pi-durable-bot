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

export const SEND_EVENT_TYPE = "pi_durable_bot_send";

const markdownReader = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);
const markdownWriter = unified().use(remarkStringify).use(remarkGfm).use(remarkCjkFriendly);

export function markdownOfAst(ast: Message<unknown>["formatted"]): string {
  return markdownWriter.stringify(ast);
}

interface MarkdownNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
}

/**
 * Slack reads markdown_text by CommonMark's rules for * and _ runs (https://spec.commonmark.org/0.31.2/#left-flanking-delimiter-run),
 * but counts only ASCII punctuation as punctuation: to it the 。 in **"x"**。 is a letter, so the run does not close (https://github.com/Crokily/pi-durable-bot/pull/318).
 * Such a neighbour goes as a character reference, as mdast-util-to-markdown sends a letter that keeps a run from forming (https://github.com/syntax-tree/mdast-util-to-markdown/blob/2.2.0/lib/util/encode-info.js).
 */
export function keepEmphasis(markdown: string): string {
  if (!/[*_]/.test(markdown) || !/[^\x00-\x7f]/.test(markdown)) return markdown;
  const encode = new Set<number>();
  const past = (from: number, step: 1 | -1) => {
    let at = from;
    while (markdown[at] === markdown[from]) at += step;
    return at;
  };
  const look = (outer: number, inner: number, marker: string) => {
    if (/[\udc00-\udfff]/.test(markdown[outer] ?? "")) outer--;
    const character = String.fromCodePoint(markdown.codePointAt(outer) ?? 0x20);
    const letter = character > "\x7f" && !/\s/u.test(character);
    if (letter && (marker === "_" || /[!-/:-@[-`{-~]/.test(markdown[inner] ?? ""))) encode.add(outer);
  };
  const visit = (node: MarkdownNode) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if ((node.type === "emphasis" || node.type === "strong") && start !== undefined && end !== undefined) {
      look(past(start, -1), past(start, 1), markdown[start]!);
      look(past(end - 1, 1), past(end - 1, -1), markdown[start]!);
    }
    node.children?.forEach(visit);
  };
  visit(markdownReader.parse(markdown) as MarkdownNode);
  let out = "";
  let at = 0;
  for (const offset of [...encode].sort((a, b) => a - b)) {
    const code = markdown.codePointAt(offset)!;
    out += `${markdown.slice(at, offset)}&#x${code.toString(16).toUpperCase()};`;
    at = offset + String.fromCodePoint(code).length;
  }
  return out + markdown.slice(at);
}

const pendingMetadata = new AsyncLocalStorage<{ event_type: string; event_payload: { send_id: string } }>();

type Ack = (response?: Record<string, unknown>) => Promise<void>;

export class GatewaySlackAdapter extends SlackAdapter {
  onSocketEvent?: (body: Record<string, unknown>, type: string) => Promise<void>;
  onSocketError?: (error: unknown) => void;

  constructor(config: ConstructorParameters<typeof SlackAdapter>[0]) {
    const retryConfig: RetryOptions = { ...(config?.webClientOptions?.retryConfig ?? retryPolicies.tenRetriesInAboutThirtyMinutes) };
    /*
     * p-retry stops trying when onFailedAttempt throws (https://github.com/sindresorhus/p-retry/blob/v4.6.2/index.js#L66-L71),
     * and the Slack SDK passes its retryConfig to p-retry as it is (https://github.com/slackapi/node-slack-sdk/blob/b0e335b68e92c22a5195fe8ce6d05d3862690531/packages/web-api/src/WebClient.ts#L773).
     */
    (retryConfig as { onFailedAttempt?: (error: { code?: string }) => void }).onFailedAttempt = (error) => {
      if (pendingMetadata.getStore() && (error.code === ErrorCode.RequestError || error.code === ErrorCode.HTTPError)) throw error;
    };
    super({ ...config, webClientOptions: { ...config?.webClientOptions, retryConfig } });
    // The SDK's finalize turns bare @names into <@name>, then emoji placeholders: https://github.com/vercel/chat/blob/a8a5e71f338eb31a1439ecbcd6287ad48be95b43/packages/adapter-slack/src/markdown.ts#L346-L348
    (this.formatConverter as unknown as { finalize(text: string): string }).finalize = (text) => convertEmojiPlaceholders(text, "slack");
    // The SDK reads a message's mrkdwn as Markdown, then parses it: https://github.com/vercel/chat/blob/a8a5e71f338eb31a1439ecbcd6287ad48be95b43/packages/adapter-slack/src/markdown.ts#L225-L227
    (this.formatConverter as unknown as { toAst(mrkdwn: string): Message<unknown>["formatted"] }).toAst = (mrkdwn) =>
      markdownReader.parse(slackMrkdwnToMarkdown(mrkdwn)) as Message<unknown>["formatted"];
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
    return pendingMetadata.run({ event_type: SEND_EVENT_TYPE, event_payload: { send_id: sendId } }, () => this.postMessage(threadId, { markdown }));
  }

  translate(event: SlackEvent): Promise<Message<unknown>> {
    return this.parseSlackMessage(event, this.encodeThreadId({ channel: event.channel ?? "", threadTs: event.thread_ts ?? event.ts ?? "" }));
  }

  threadIdFor(channel: string, threadTs?: string): string {
    return this.encodeThreadId({ channel, threadTs: threadTs ?? "" });
  }
}
