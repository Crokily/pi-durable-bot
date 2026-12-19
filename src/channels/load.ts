import type { ChannelAdapter, ChannelConfig, ChannelEnv, ChannelModule } from "../core/channel.ts";

const extension = import.meta.url.slice(import.meta.url.lastIndexOf("."));

async function channelModule(config: ChannelConfig): Promise<ChannelModule> {
  if (!/^[a-z0-9-]+$/.test(config.type)) throw new Error(`bad channel type ${JSON.stringify(config.type)}`);
  try {
    return (await import(new URL(`./${config.type}/index${extension}`, import.meta.url).href)) as ChannelModule;
  } catch (error) {
    throw new Error(`channel ${config.id}: cannot load type ${JSON.stringify(config.type)}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function loadChannel(config: ChannelConfig, env: ChannelEnv): Promise<ChannelAdapter> {
  return (await channelModule(config)).createChannel(config, env);
}

export async function validateChannel(config: ChannelConfig): Promise<void> {
  (await channelModule(config)).validateChannel?.(config);
}
