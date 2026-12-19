import { TelegramAdapter, TelegramFormatConverter, type TelegramMessage } from "@chat-adapter/telegram";
import type { Logger, Message } from "chat";

export class GatewayTelegramAdapter extends TelegramAdapter {
  constructor(token: string, me: { id: number; username: string }, logger: Logger) {
    super({ botToken: token, userName: me.username, mentionOnReply: true, logger });
    this._botUserId = String(me.id);
  }

  /** The SDK's parseMessage caches the message it parses (https://github.com/vercel/chat/blob/%40chat-adapter/telegram%404.47.0/packages/adapter-telegram/src/index.ts#L2853-L2859). */
  translate(message: TelegramMessage): Message<TelegramMessage> {
    return this.parseTelegramMessage(message, this.encodeThreadId({ chatId: String(message.chat.id), messageThreadId: message.message_thread_id }));
  }
}

const converter = new TelegramFormatConverter();

export function markdownV2(markdown: string): string {
  return converter.fromMarkdown(markdown);
}
