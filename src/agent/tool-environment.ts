import type { Models } from "@earendil-works/pi-ai";

// The toolEnvironment option pi-agy reads: https://github.com/Crokily/pi-agy/blob/00169a77ca88e7b84cc5dd73c09353f7510b12d4/src/runtime.ts#L44-L65
export interface ToolEnvironment {
  conversation: string;
  cwd: string;
  env: Record<string, string>;
  mask?: (text: string) => string;
  protect?: readonly string[];
  native: boolean;
}

export class ToolEnvironments {
  readonly #requests = new WeakMap<AbortSignal, ToolEnvironment>();

  request(signal: AbortSignal | undefined, environment: ToolEnvironment): void {
    if (signal) this.#requests.set(signal, environment);
  }

  wrap(models: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, context, options) => {
      const environment = options?.signal ? this.#requests.get(options.signal) : undefined;
      // pi-ai hands a provider every option a request names but transformHeaders: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/models.ts#L917-L926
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
