import type { Models } from "@earendil-works/pi-ai";

/**
 * Where a conversation's tools run, for a provider that runs tools itself, such as an agent CLI behind ACP (pi-agy):
 * its own tools then run where Pots' would, with the same environment, the same masking of known secrets, and away from
 * the secrets' files. Every model request of the bot carries it as the option `toolEnvironment`; providers that do not
 * run tools ignore it.
 */
export interface ToolEnvironment {
  /** The conversation the request is for: a memory pass's fork shares its session ID with the main conversation. */
  conversation: string;
  /** The working folder of the bot's commands. */
  cwd: string;
  /** The environment of the bot's commands: a child's has POTS_CHILD. */
  env: Record<string, string>;
  /** Known secrets in a text become [secret]. */
  mask?: (text: string) => string;
  /** The files and folders of known secrets, which the provider's own tools must not read or change. */
  protect?: readonly string[];
  /**
   * false: the provider may not use tools of its own for files and commands, only Pots' tools, whose rules then apply,
   * such as a memory pass's or a host's tool policy.
   */
  native: boolean;
}

/** The tool environment of each model request, by the abort signal of its task, as CacheRetentions finds conversations. */
export class ToolEnvironments {
  readonly #requests = new WeakMap<AbortSignal, ToolEnvironment>();

  /** A request of a conversation goes out next, with the abort signal of its task. */
  request(signal: AbortSignal | undefined, environment: ToolEnvironment): void {
    if (signal) this.#requests.set(signal, environment);
  }

  /** The models for pi-durable: a request gets its conversation's tool environment. */
  wrap(models: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, context, options) => {
      const environment = options?.signal ? this.#requests.get(options.signal) : undefined;
      // An option of its own: pi-ai hands a provider every option a request names.
      return models.streamSimple(model, context, environment ? ({ ...options, toolEnvironment: environment } as typeof options) : options);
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
