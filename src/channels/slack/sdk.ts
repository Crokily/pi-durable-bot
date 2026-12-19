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

const pendingMetadata = new AsyncLocalStorage<{ event_type: string; event_payload: { send_id: string } }>();

type Ack = (response?: Record<string, unknown>) => Promise<void>;

export class GatewaySlackAdapter extends SlackAdapter {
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
