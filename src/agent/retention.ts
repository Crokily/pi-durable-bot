import { type Api, type AssistantMessage, type CacheRetention, getPromptCacheTtlMs, type Model, type Models } from "@earendil-works/pi-ai";

/**
 * The provider's prompt cache entry that the main conversation's last request the provider counted wrote, as this
 * process saw the request go out: nothing is read back afterwards, and a restart starts with none.
 */
export interface WrittenEntry {
  /** When the request, or a later warm of it, went out (Unix ms): the entry lasts from about then. */
  at: number;
  model: Model<Api>;
  /** The retention the request asked for, as pi-ai got it: undefined for the provider's default. */
  retention: CacheRetention | undefined;
  /** How long the entry lasts, by pi for that request and retention; undefined when pi does not know. */
  lifetimeMs: number | undefined;
  /** The prompt's tokens as the provider counted them: what the entry holds. */
  prompt: number;
  /** The answer's tokens, which the next request sends after the prompt. */
  output: number;
  /** The newest journal entry of the conversation when the request went out: a page turn or a compaction after it is newer. */
  after: number | undefined;
}

type Sent = Omit<WrittenEntry, "prompt" | "output">;

/**
 * The prompt cache retention of each conversation's requests. The main agent is woken minutes to an hour apart, and with
 * the short entry (5 minutes at Anthropic) each wake writes its whole context again; a child's requests rarely pause, so
 * the dearer long entry would not pay for itself there, nor for a memory pass or the judge, which run once.
 *
 * The main conversation asks pi-ai for "long" only on a model whose pi model data gives the long entry a lifetime
 * (`promptCache.long`) and does not turn it off (`compat.supportsLongCacheRetention`): pi-ai also sends its long form to
 * models and endpoints that refuse it (a Bedrock model with only the 5-minute entry, an OpenAI-compatible endpoint that
 * rejects `prompt_cache_retention`), and pi's warming needs that lifetime to time a warm. A model pi knows no such
 * lifetime for keeps the provider's default, as before. A models.json entry can give one.
 *
 * Every other request asks for "short" by name, so PI_CACHE_RETENTION=long does not give children, memory passes or the
 * judge the long entry. A retention the request already names, as pi's own compaction does, stays.
 */
export class CacheRetentions {
  readonly #main: (conversation: string) => boolean;
  /** The conversation of a request that is about to go out, by its task's abort signal, and the newest journal entry then. */
  readonly #requests = new WeakMap<AbortSignal, { conversation: string; after: number | undefined }>();
  /** The main conversation's requests that went out, by their task's abort signal, until their answer. */
  readonly #sent = new WeakMap<AbortSignal, Sent>();
  #written: WrittenEntry | undefined;

  /** main: whether a conversation is the one that keeps the long entry where the model has it. */
  constructor(main: (conversation: string) => boolean) {
    this.#main = main;
  }

  /** A request of the conversation goes out next, with the abort signal of its task. after: the newest journal entry now. */
  request(conversation: string, signal: AbortSignal | undefined, after?: number): void {
    if (signal) this.#requests.set(signal, { conversation, after });
  }

  /**
   * A request's answer came, also a failed one. One the provider counted (it reported the prompt's tokens) wrote or read
   * the main conversation's entry, and the entry lasts from when it went out; one it did not count changed nothing.
   */
  answered(signal: AbortSignal | undefined, message: AssistantMessage): void {
    const sent = signal ? this.#sent.get(signal) : undefined;
    if (!sent) return;
    const { input, cacheRead, cacheWrite, output } = message.usage;
    if (input + cacheRead + cacheWrite === 0) return;
    if (this.#written && this.#written.at > sent.at) return;
    this.#written = { ...sent, prompt: input + cacheRead + cacheWrite, output };
  }

  /** A warm of the main conversation's last request that went out at this time worked: the entry lasts from then. */
  warmed(at: number): void {
    if (this.#written && at > this.#written.at) this.#written = { ...this.#written, at };
  }

  /** The main conversation's entry as this process saw its last counted request, or a warm of it, write it. */
  get written(): WrittenEntry | undefined {
    return this.#written;
  }

  /** The retention a request of this conversation to this model asks for: undefined for the provider's default. */
  retention(conversation: string | undefined, model: Model<Api>): CacheRetention | undefined {
    if (conversation === undefined || !this.#main(conversation)) return "short";
    return hasLongEntry(model) ? "long" : undefined;
  }

  /** The models for pi-durable: a request gets its conversation's retention, "short" when `request` did not announce it. */
  wrap(models: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, context, options) => {
      const request = options?.signal ? this.#requests.get(options.signal) : undefined;
      const retention = options?.cacheRetention ?? this.retention(request?.conversation, model);
      const sent = retention === options?.cacheRetention ? options : { ...options, cacheRetention: retention };
      if (request && this.#main(request.conversation))
        this.#sent.set(options!.signal!, { at: Date.now(), model, retention, lifetimeMs: getPromptCacheTtlMs(model, sent), after: request.after });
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

/** Whether pi's model data says the model keeps a long prompt cache entry, and for how long. */
function hasLongEntry(model: Model<Api>): boolean {
  const compat = model.compat as { supportsLongCacheRetention?: boolean } | undefined;
  return model.promptCache?.long !== undefined && compat?.supportsLongCacheRetention !== false;
}
