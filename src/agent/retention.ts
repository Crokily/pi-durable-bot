import { type Api, type AssistantMessage, type CacheRetention, getPromptCacheTtlMs, type Model, type Models } from "@earendil-works/pi-ai";

export interface WrittenEntry {
  seq: number;
  at: number;
  model: Model<Api>;
  thinking: string;
  retention: CacheRetention | undefined;
  lifetimeMs: number | undefined;
  prompt: number;
  output: number;
  entryAtSend: number | undefined;
}

type Sent = Omit<WrittenEntry, "prompt" | "output">;

/**
 * pi-ai sends the long cache form to every Bedrock model and to most OpenAI-compatible endpoints, and
 * PI_CACHE_RETENTION=long gives the long entry to every request that names no retention:
 * https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/bedrock-converse-stream.ts#L984
 * https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/openai-completions.ts#L1628-L1634
 * https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/anthropic-messages.ts#L84-L92
 */
export class CacheRetentions {
  readonly #main: (conversation: string) => boolean;
  readonly #requests = new WeakMap<AbortSignal, { conversation: string; entryAtSend: number | undefined }>();
  readonly #sent = new WeakMap<AbortSignal, Sent>();
  #written: WrittenEntry | undefined;
  #seq = 0;

  constructor(main: (conversation: string) => boolean) {
    this.#main = main;
  }

  request(conversation: string, signal: AbortSignal | undefined, entryAtSend?: number): void {
    if (signal) this.#requests.set(signal, { conversation, entryAtSend });
  }

  answered(signal: AbortSignal | undefined, message: AssistantMessage): void {
    const sent = signal ? this.#sent.get(signal) : undefined;
    if (!sent) return;
    const { input, cacheRead, cacheWrite, output } = message.usage;
    if (input + cacheRead + cacheWrite === 0) return;
    if (this.#written && this.#written.seq > sent.seq) return;
    if (message.responseModel !== undefined && !sameModelOrSnapshot(message.responseModel, sent.model.id)) {
      this.#written = undefined;
      return;
    }
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    this.#written = { ...sent, prompt: input + cacheRead + cacheWrite, output: failed ? 0 : output };
  }

  warmed(signal: AbortSignal, at: number): void {
    const sent = this.#sent.get(signal);
    if (!sent || at <= sent.at) return;
    sent.at = at;
    if (this.#written?.seq === sent.seq) this.#written = { ...this.#written, at };
  }

  get written(): WrittenEntry | undefined {
    return this.#written;
  }

  retention(conversation: string | undefined, model: Model<Api>): CacheRetention | undefined {
    if (conversation === undefined || !this.#main(conversation)) return "short";
    return hasLongEntry(model) ? "long" : undefined;
  }

  wrap(models: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, context, options) => {
      const request = options?.signal ? this.#requests.get(options.signal) : undefined;
      const retention = options?.cacheRetention ?? this.retention(request?.conversation, model);
      const sent = retention === options?.cacheRetention ? options : { ...options, cacheRetention: retention };
      if (request && this.#main(request.conversation))
        this.#sent.set(options!.signal!, {
          seq: ++this.#seq,
          at: Date.now(),
          model,
          thinking: options?.reasoning ?? "off",
          retention,
          lifetimeMs: getPromptCacheTtlMs(model, sent),
          entryAtSend: request.entryAtSend,
        });
      return models.streamSimple(model, context, sent);
    };
    return new Proxy(models, {
      get(target, property) {
        if (property === "streamSimple") return streamSimple;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

function sameModelOrSnapshot(served: string, asked: string): boolean {
  return served === asked || (served.startsWith(`${asked}-`) && /^\d{4}-?\d{2}-?\d{2}$/.test(served.slice(asked.length + 1)));
}

function hasLongEntry(model: Model<Api>): boolean {
  const compat = model.compat as { supportsLongCacheRetention?: boolean } | undefined;
  return model.promptCache?.long !== undefined && compat?.supportsLongCacheRetention !== false;
}
