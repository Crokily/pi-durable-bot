import type { Api, AssistantMessage, Context as ModelContext, Model, Models, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { type Log, piFeatureOff, piModule } from "./models.ts";

export type CacheWarmingMode = "off" | "streaming" | "idle";

interface PiCacheWarmer {
  start(request: { model: Model<Api>; context: ModelContext; options: SimpleStreamOptions }, isCurrent: () => boolean): void;
  onAgentSettled(): void;
  cancel(): void;
}

interface WarmerSession {
  getBranch(): { type: "message"; message: { role: "assistant"; usage: Usage } }[];
  appendUsage(kind: string, provider: string, model: string, usage: Usage): unknown;
}

type CacheWarmerClass = new (models: Models, session: WarmerSession, getMode: () => CacheWarmingMode) => PiCacheWarmer;

interface Warmed {
  warmer: PiCacheWarmer;
  usage?: Usage;
  repeats?: AbortSignal;
  warm?: { at: number; of: AbortSignal | undefined };
}

export class CacheWarming {
  readonly #Warmer: CacheWarmerClass;
  readonly #models: Models;
  readonly #mode: () => CacheWarmingMode;
  readonly #warmable: (conversation: string) => boolean;
  readonly #warmed = new Map<string, Warmed>();
  readonly #requests = new WeakMap<AbortSignal, string>();
  onWarmed: ((conversation: string, request: AbortSignal, at: number) => void) | undefined;

  private constructor(Warmer: CacheWarmerClass, models: Models, mode: () => CacheWarmingMode, warmable: (conversation: string) => boolean) {
    this.#Warmer = Warmer;
    this.#models = models;
    this.#mode = mode;
    this.#warmable = warmable;
  }

  static async open(
    models: Models,
    mode: () => CacheWarmingMode,
    warmable: (conversation: string) => boolean,
    log: Log,
    load: () => Promise<unknown> = () => import(piModule("./core/cache-warmer.js")),
  ): Promise<CacheWarming | undefined> {
    try {
      const { CacheWarmer } = (await load()) as { CacheWarmer?: CacheWarmerClass };
      if (typeof CacheWarmer !== "function") throw new Error("pi's core/cache-warmer.js has no CacheWarmer");
      return new CacheWarming(CacheWarmer, models, mode, warmable);
    } catch (error) {
      await piFeatureOff(log, "prompt cache warming", error);
      return undefined;
    }
  }

  wrap(models: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, context, options) => {
      const conversation = options?.signal ? this.#requests.get(options.signal) : undefined;
      if (conversation !== undefined && options) {
        this.#requests.delete(options.signal!);
        // pi-durable's onPayload runs the request's beforeProviderRequest hooks, which fail once its task ended: a warm
        // then sends the body as pi-ai built it. The bot's hooks leave the body as it is.
        const { onPayload, telemetry } = options;
        const warm: SimpleStreamOptions = { ...options };
        if (onPayload) warm.onPayload = (payload, model) => Promise.resolve(onPayload(payload, model)).catch(() => undefined);
        // A warm's span is a child of the request's span, which has ended by then and takes no children: the warm's
        // parent is named by its trace context instead, so the warm is in the same trace.
        const propagation = telemetry?.propagation;
        const carrier = propagation?.inject(telemetry!);
        if (propagation && carrier) warm.telemetry = propagation.extract(carrier) as TelemetrySpan;
        const warmer = this.#warmer(conversation);
        this.#warmed.get(conversation)!.repeats = options.signal;
        warmer.start({ model, context, options: warm }, () => this.#warmable(conversation));
      }
      return models.streamSimple(model, context, options);
    };
    return new Proxy(models, {
      get(target, property) {
        if (property === "streamSimple") return streamSimple;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  request(conversation: string, signal: AbortSignal | undefined): void {
    if (signal && this.#warmable(conversation)) this.#requests.set(signal, conversation);
  }

  response(conversation: string, message: AssistantMessage): void {
    const warmed = this.#warmed.get(conversation);
    if (!warmed) return;
    // As in pi's session, the last answer counts even when it failed: a failure reports no usage, so no prompt size, and
    // pi then stops warming instead of sending the failed request again.
    warmed.usage = message.usage;
    if (message.stopReason !== "toolUse") warmed.warmer.onAgentSettled();
  }

  cancel(conversation?: string): void {
    for (const [key, warmed] of this.#warmed) {
      if (conversation !== undefined && key !== conversation) continue;
      warmed.warmer.cancel();
      this.#warmed.delete(key);
    }
  }

  #warmer(conversation: string): PiCacheWarmer {
    let warmed = this.#warmed.get(conversation);
    if (!warmed) {
      const session: WarmerSession = {
        getBranch: () => (warmed?.usage ? [{ type: "message", message: { role: "assistant", usage: warmed.usage } }] : []),
        // pi's warmer appends a warm's usage when the warm worked.
        appendUsage: () => {
          if (warmed?.warm?.of) this.onWarmed?.(conversation, warmed.warm.of, warmed.warm.at);
          return undefined;
        },
      };
      const models = this.#models;
      const streamSimple: Models["streamSimple"] = (model, context, options) => {
        if (warmed) warmed.warm = { at: Date.now(), of: warmed.repeats };
        return models.streamSimple(model, context, options);
      };
      const warmerModels = new Proxy(models, {
        get(target, property) {
          if (property === "streamSimple") return streamSimple;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      warmed = { warmer: new this.#Warmer(warmerModels, session, this.#mode) };
      this.#warmed.set(conversation, warmed);
    }
    return warmed.warmer;
  }
}
