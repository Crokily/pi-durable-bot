import { type Address, type ChannelAdapter, type ChannelConfig, type ChannelEnv, type ChannelModule, NotSent } from "../core/channel.ts";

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

export class UnmadeChannel implements ChannelAdapter {
  readonly id: string;
  readonly me = undefined;
  readonly config: ChannelConfig;
  readonly #why: unknown;

  constructor(config: ChannelConfig, why: unknown) {
    this.id = config.id;
    this.config = config;
    this.#why = why;
  }

  async start(): Promise<never> {
    throw this.#why;
  }

  async stop(): Promise<void> {}

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(): undefined {}

  async translate(): Promise<never> {
    throw this.#why;
  }

  async send(): Promise<never> {
    throw NotSent.from(this.#why);
  }

  async react(): Promise<never> {
    throw this.#why;
  }

  async call(): Promise<never> {
    throw this.#why;
  }
}
