import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { ChannelAdapter, ChannelConfig, ChannelEnv } from "../../core/channel.ts";
import { expandHome } from "../../core/env-file.ts";
import { appendRecord, createChannel as createFileChannel, platformFile } from "../test/index.ts";

/**
 * The person who set the bot up, talking to it on the setup page in their browser (the chat page, /c/) or in their
 * terminal with `pots chat`. It needs no account, so a new bot can talk before it has joined any chat app. It is the
 * file channel of the test adapter with one DM: the page and `pots chat` append what the person types to
 * terminal/platform.jsonl in the bot folder and show what the bot sends there.
 *
 * One more platform method: ask-secret { text, file, keys } sends text that asks for secrets, such as a chat app's
 * tokens. The page, or `pots chat`, asks for each key without showing what is typed, writes them to that file in the
 * secrets folder and answers with a message that names the keys it wrote, never their values.
 */
export function createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter {
  const dir = channelDir(config, env.botDir);
  // pots chat accepts messages even before the bot has run once.
  const channel = createFileChannel({ ...config, dir, me: TERMINAL_BOT }, env, { readOnFirstStart: true });
  const call = channel.call.bind(channel);
  channel.call = async (method, params) => {
    if (method !== "ask-secret") return call(method, params);
    const secret = secretRequest(params);
    const record = { id: `m-${randomUUID()}`, type: "message", at: Date.now(), place: `dm-${terminalPerson()}`, person: TERMINAL_BOT, text: String(params.text ?? ""), secret };
    await appendRecord(platformFile(dir), record);
    return { message: `${config.id}:#${record.place}/${record.id}`, asked: secret };
  };
  return channel;
}

/** The bot as the terminal channel's file names it. */
export const TERMINAL_BOT = "bot";

export function terminalDir(botDir: string): string {
  return join(botDir, "terminal");
}

/** The folder a terminal channel uses: its "dir", or the terminal folder in the bot folder. */
function channelDir(config: { readonly dir?: unknown; readonly [key: string]: unknown }, botDir: string): string {
  return typeof config.dir === "string" ? expandHome(config.dir) : terminalDir(botDir);
}

/**
 * The bot's terminal channel in these channels of its bot.json: its ID and the folder it actually reads, which pots
 * chat and the chat page both use. undefined when the bot has none.
 */
export function terminalChannel(botDir: string, channels: readonly { id: string; type: string; dir?: unknown }[]): { id: string; dir: string } | undefined {
  const channel = channels.find((each) => each.type === "terminal");
  return channel && { id: channel.id, dir: channelDir(channel, botDir) };
}

/** The person at this terminal, as a test-channel name: the OS user name with only letters, digits, "_" and "-". */
export function terminalPerson(): string {
  return userInfo().username.toLowerCase().replace(/[^\w-]+/g, "-") || "you";
}

export interface SecretRequest {
  /** A file name in the secrets folder, such as slack.env. */
  file: string;
  /** The keys to ask for, such as SLACK_BOT_TOKEN. */
  keys: string[];
}

/** Check the file and keys of an ask-secret, so it can only write KEY=value lines to a file in the secrets folder. */
export function secretRequest(params: Record<string, unknown>): SecretRequest {
  const { file, keys } = params;
  if (typeof file !== "string" || !/^\w[\w.-]*$/.test(file)) throw new Error('ask-secret: "file" must be a file name in the secrets folder, such as "slack.env"');
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string" && /^[A-Za-z_]\w*$/.test(key))) {
    throw new Error('ask-secret: "keys" must be a list of names such as ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]');
  }
  return { file, keys: keys as string[] };
}
