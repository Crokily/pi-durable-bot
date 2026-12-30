import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { ChannelAdapter, ChannelConfig, ChannelEnv } from "../../core/channel.ts";
import { expandHome } from "../../core/env-file.ts";
import { appendRecord, createChannel as createFileChannel, platformFile } from "../test/index.ts";

export function createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter {
  const dir = channelDir(config, env.botDir);
  const channel = createFileChannel({ ...config, dir, me: TERMINAL_BOT, buttons: false }, env, { readOnFirstStart: true });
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

export const TERMINAL_BOT = "bot";

export function terminalDir(botDir: string): string {
  return join(botDir, "terminal");
}

function channelDir(config: { readonly dir?: unknown; readonly [key: string]: unknown }, botDir: string): string {
  return typeof config.dir === "string" ? expandHome(config.dir) : terminalDir(botDir);
}

export function terminalChannel(botDir: string, channels: readonly { id: string; type: string; dir?: unknown }[]): { id: string; dir: string } | undefined {
  const channel = channels.find((each) => each.type === "terminal");
  return channel && { id: channel.id, dir: channelDir(channel, botDir) };
}

export function terminalPerson(): string {
  return userInfo().username.toLowerCase().replace(/[^\w-]+/g, "-") || "you";
}

export interface SecretRequest {
  file: string;
  keys: string[];
}

export function secretRequest(params: Record<string, unknown>): SecretRequest {
  const { file, keys } = params;
  if (typeof file !== "string" || !/^\w[\w.-]*$/.test(file)) throw new Error('ask-secret: "file" must be a file name in the secrets folder, such as "slack.env"');
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string" && /^[A-Za-z_]\w*$/.test(key))) {
    throw new Error('ask-secret: "keys" must be a list of names such as ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]');
  }
  return { file, keys: keys as string[] };
}
