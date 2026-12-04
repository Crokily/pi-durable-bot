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

/** Slack message metadata type on messages the bot sends. The payload holds the send ID. */
export const SEND_EVENT_TYPE = "pi_durable_bot_send";

/**
 * Markdown read and written as the Chat SDK does (remark with GFM), and with emphasis that touches Chinese, Japanese or
 * Korean punctuation, as Slack shows it: "*日立列出的问题：*车队" is bold in Slack, and CommonMark alone reads its
 * asterisks as text.
 */
const markdownReader = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);
const markdownWriter = unified().use(remarkStringify).use(remarkGfm).use(remarkCjkFriendly);

/** A message's formatted text as Markdown. */
export function markdownOfAst(ast: Message<unknown>["formatted"]): string {
  return markdownWriter.stringify(ast);
}

const pendingMetadata = new AsyncLocalStorage<{ event_type: string; event_payload: { send_id: string } }>();

type Ack = (response?: Record<string, unknown>) => Promise<void>;

/**
 * The Chat SDK Slack adapter, used only to translate between Slack and plain text.
 * Changes to its behavior:
 * - Socket events, interactions and slash commands go to `onSocketEvent`, which stores them, before the ack. The SDK
 *   acks first and routes through Chat handlers; this bot does neither.
 * - Posts made inside `postWithSendId` carry the send ID as message metadata, so a send can be found again. Such a post
 *   is not tried again when Slack's answer did not come (no answer, a broken connection, an HTTP error): Slack may have
 *   taken it. The channel looks for it by its send ID before it posts again. "Too many requests" is still tried again.
 * - Link previews are not awaited: the SDK waits for unfurls that only its own handlers would store.
 * - Slack's mrkdwn is read with emphasis next to CJK punctuation, as Slack shows it (markdownReader).
 * - A bare @name stays as written. The SDK makes it a Slack mention: of a person whose name it has seen, or else
 *   "<@name>", which Slack shows as that text when no person has that ID. The bot mentions people by address, which the
 *   channel turns into Slack mentions itself.
 */
export class GatewaySlackAdapter extends SlackAdapter {
  /** Every event, interaction and slash command, before the ack. */
  onSocketEvent?: (body: Record<string, unknown>, type: string) => Promise<void>;
  onSocketError?: (error: unknown) => void;

  constructor(config: ConstructorParameters<typeof SlackAdapter>[0]) {
    const retryConfig: RetryOptions = { ...(config?.webClientOptions?.retryConfig ?? retryPolicies.tenRetriesInAboutThirtyMinutes) };
    // p-retry stops trying when this throws. The Slack SDK passes its retryConfig to p-retry as it is.
    (retryConfig as { onFailedAttempt?: (error: { code?: string }) => void }).onFailedAttempt = (error) => {
      if (pendingMetadata.getStore() && (error.code === ErrorCode.RequestError || error.code === ErrorCode.HTTPError)) throw error;
    };
    super({ ...config, webClientOptions: { ...config?.webClientOptions, retryConfig } });
    // The SDK's last step before a post: bare @names to <@name>, then emoji placeholders. Only the emoji are kept.
    (this.formatConverter as unknown as { finalize(text: string): string }).finalize = (text) => convertEmojiPlaceholders(text, "slack");
    // The SDK's reading of a message: its mrkdwn as Markdown, then parsed; here with the CJK rules.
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
      // No ack: Slack delivers the event again.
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

  /** Post Markdown into a Chat SDK thread ID, with the send ID in the message metadata. */
  postWithSendId(threadId: string, markdown: string, sendId: string) {
    return pendingMetadata.run({ event_type: SEND_EVENT_TYPE, event_payload: { send_id: sendId } }, () => this.postMessage(threadId, { markdown }));
  }

  /** A Slack message as plain text: names, mentions and formatting resolved. */
  translate(event: SlackEvent): Promise<Message<unknown>> {
    return this.parseSlackMessage(event, this.encodeThreadId({ channel: event.channel ?? "", threadTs: event.thread_ts ?? event.ts ?? "" }));
  }

  threadIdFor(channel: string, threadTs?: string): string {
    return this.encodeThreadId({ channel, threadTs: threadTs ?? "" });
  }
}
