import type { AnyModel, Api, AuthInteraction, Model, Models, Provider } from "@earendil-works/pi-ai";
import { type LazyStreamObserver, lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { type ClientIdentity, type ClientIdentityTarget, mergeClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { POTS_HOME } from "../core/home.ts";
import { localMinute } from "../core/time.ts";
import { readSettings, writeSetting } from "../pages/settings.ts";
import { withCodexImages } from "./codex-images.ts";
import { oneOffSessionId } from "./session.ts";

/**
 * A module of pi-coding-agent that its package does not export. Only for what is not in its public entry; check each
 * one when pi is upgraded.
 */
export const piModule = (path: string) => new URL(path, import.meta.resolve("@earendil-works/pi-coding-agent")).href;

/** The gateway's output: one line, with its data. */
export type Log = (message: string, data?: Record<string, unknown>) => void;

/** The features already said to be off in this process. */
const featuresOff = new Set<string>();

/**
 * Say once per process that a feature is off because a module of pi that the package does not export, or something in it,
 * was not found: as when a pi upgrade moved it. Pots goes on without the feature.
 */
export async function piFeatureOff(log: Log | undefined, feature: string, error: unknown): Promise<void> {
  if (!log || featuresOff.has(feature)) return;
  featuresOff.add(feature);
  const pi = await import("@earendil-works/pi-coding-agent").then(({ VERSION }) => VERSION, () => undefined);
  // The first line only: Node puts a require stack with paths into the message of some import errors.
  const text = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0];
  log(`${feature} is off: what it needs of pi was not found`, { pi, error: text });
}

/**
 * pi's own model layer, shared with the pi CLI: subscription logins and API keys in `~/.pi/agent/auth.json`,
 * OpenAI-compatible and local endpoints (Ollama, LM Studio, vLLM, proxies) in `~/.pi/agent/models.json`,
 * and the llama.cpp router after `pi /login llama.cpp`. Every model pi can use, the bot can use.
 * One per process; all bots share it.
 */
export async function openModels(log?: Log): Promise<Models> {
  await usePiNetwork();
  // From pi's public entry. It also loads pi's terminal interface, which the bot does not use: about 0.3 seconds and
  // 20 MB more, once, when the gateway starts.
  const { ModelRuntime: Runtime } = await import("@earendil-works/pi-coding-agent");
  const models = await Runtime.create();
  // pi registers llama.cpp from a built-in extension. It brings the router's chat models and its classifiers (decision
  // models through /v1/systemone, chat models through next-token probabilities).
  const llama: { createLlamaProvider(): { provider: Provider } } = await import(piModule("./extensions/llama/provider.js"));
  models.registerNativeProvider(llama.createLlamaProvider().provider);
  const codex = await piCodexProvider(log);
  if (codex) models.registerNativeProvider(withCodexImages(codex));
  await registerExtensionProviders(models);
  return identify(await observeRequests(models, log));
}

/**
 * The providers of the pi extensions in POTS_HOME/settings.json's "extensions", such as pi-claude-code's claude-code (a
 * Claude subscription through the Claude Code CLI), registered as a pi session registers them. Never the extensions pi
 * itself has installed, and only their providers: their tools, commands and events are for pi's own sessions. An
 * extension that fails to load is skipped, as pi skips it. When settings.json cannot be read, no extension is loaded and
 * Pots starts as it would without them; the error goes to the log.
 */
async function registerExtensionProviders(models: ModelRuntime): Promise<void> {
  let sources: string[];
  try {
    sources = readSettings().extensions ?? [];
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}; no pi extensions are loaded`);
    return;
  }
  for (const source of sources) loadedSources.add(source);
  extensionProviders = (await loadExtensionProviders(models, sources)).providers;
}

/** The extension sources this process has loaded, or tried to: each once, so a broken one is not tried again until a restart. */
const loadedSources = new Set<string>();

/**
 * Load the extensions added to POTS_HOME/settings.json's "extensions" since this process loaded them, such as pi-agy
 * after `pots login`, so the gateway can use their providers without a restart. Returns each added source with the
 * providers it brought, or why it could not be loaded; throws when settings.json cannot be read. An extension taken out
 * of the list, or changed, stays as it was loaded until the process restarts.
 */
export async function loadAddedExtensions(models: Models): Promise<{ source: string; providers: string[]; error?: string }[]> {
  const added = (readSettings().extensions ?? []).filter((source) => !loadedSources.has(source));
  const loaded: { source: string; providers: string[]; error?: string }[] = [];
  for (const source of added) {
    loadedSources.add(source);
    try {
      const { providers, problems } = await loadExtensionProviders(models as unknown as ModelRuntime, [source]);
      extensionProviders = [...new Set([...extensionProviders, ...providers])];
      loaded.push({ source, providers, ...(providers.length === 0 && problems.length > 0 ? { error: problems.join("; ") } : {}) });
    } catch (error) {
      loaded.push({ source, providers: [], error: error instanceof Error ? error.message : String(error) });
    }
  }
  return loaded;
}

/**
 * Load pi extensions and register their providers. Returns the IDs of the providers they brought, and what pi said
 * went wrong, such as a package that could not be installed: pi skips such an extension and goes on.
 */
async function loadExtensionProviders(models: ModelRuntime, sources: readonly string[]): Promise<{ providers: string[]; problems: string[] }> {
  if (sources.length === 0) return { providers: [], problems: [] };
  const { DefaultResourceLoader: Loader, getAgentDir, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  // POTS_HOME as the working directory, so relative paths are relative to it.
  const loader = new Loader({
    cwd: POTS_HOME,
    agentDir: getAgentDir(),
    settingsManager: SettingsManager.create(POTS_HOME, getAgentDir()),
    noExtensions: true,
    additionalExtensionPaths: [...sources],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { runtime, errors, warnings } = loader.getExtensions();
  for (const { name, config } of runtime.pendingProviderRegistrations) tryRegister(() => models.registerProvider(name, config));
  for (const { provider } of runtime.pendingNativeProviderRegistrations) tryRegister(() => models.registerNativeProvider(provider));
  for (const { definition } of runtime.pendingVirtualModelRegistrations) tryRegister(() => models.registerVirtualModel(definition));
  await models.refresh({ allowNetwork: false });
  return {
    providers: [...runtime.pendingProviderRegistrations.map(({ name }) => name), ...runtime.pendingNativeProviderRegistrations.map(({ provider }) => provider.id)],
    problems: [...errors.map(({ error }) => error), ...(warnings ?? []).map(({ warning }) => warning)],
  };
}

/**
 * pi-agy: the models of a Google AI subscription (Gemini, and what else Google's Antigravity gives the account) through
 * Google's own Antigravity CLI. Not part of Pots: `pots login` adds it when someone chooses it. POTS_PI_AGY names
 * another source, such as a local checkout, for development.
 */
export const PI_AGY = { provider: "agy", source: process.env.POTS_PI_AGY ?? "npm:@pots/pi-agy" } as const;

/**
 * pi's subscription logins that Pots does not offer. google-ai-ultra signs in with pi's own Google client, which Google
 * approved for pi only, and Google allows the Ultra plan only in the apps it lists: Pots is not one of them, and Google
 * may take the plan's access in other apps away for good. Gemini on a Google AI subscription goes through pi-agy.
 */
const LOGINS_NOT_OFFERED = new Set(["google-ai-ultra"]);

/**
 * Whether Pots leaves a provider out of what it offers: its login in pots init, pots login and the login page, and its
 * models in Pots' notes. A login made with the pi command line still works in bot.json.
 */
export const notOffered = (provider: string) => LOGINS_NOT_OFFERED.has(provider);

/** Whether Pots offers a provider's subscription login: pi's, but for those above. */
export const offersLogin = (provider: Provider) => provider.auth.oauth !== undefined && !notOffered(provider.id);

/**
 * Load a pi extension's providers into these models now, then add it to settings.json, for every bot of this computer.
 * Returns the IDs of the providers it brought. A running gateway loads it from the list within seconds; by then this
 * load has installed its package, so the gateway does not install it a second time at once. One that brings no provider,
 * such as a package that could not be installed, is not added, and the error says what pi said.
 */
export async function addExtension(models: Models, source: string): Promise<string[]> {
  readSettings();
  const { providers, problems } = await loadExtensionProviders(models as unknown as ModelRuntime, [source]);
  if (providers.length === 0) throw new Error(problems.length > 0 ? problems.join("; ") : "it brought no model provider");
  loadedSources.add(source);
  extensionProviders = [...new Set([...extensionProviders, ...providers])];
  const extensions = readSettings().extensions ?? [];
  if (!extensions.includes(source)) await writeSetting("extensions", [...extensions, source]);
  return providers;
}

/** The providers the pi extensions of settings.json brought, at the last openModels. */
let extensionProviders: string[] = [];

/**
 * Let the providers of pi extensions publish the models they learn at run time, such as the models an account has:
 * pi asks every provider for its models only from its stored list when it starts. Errors are each provider's own and
 * are returned, not thrown.
 */
export async function refreshExtensionModels(models: Models): Promise<ReadonlyMap<string, Error>> {
  if (extensionProviders.length === 0) return new Map();
  return (await models.refresh({ providers: extensionProviders })).errors;
}

function tryRegister(register: () => void): void {
  try {
    register();
  } catch {
    // pi reports it as a diagnostic of the extension and goes on without it.
  }
}

/**
 * The network as the pi CLI sets it up when it starts: a proxy from HTTP_PROXY, HTTPS_PROXY and NO_PROXY, or from pi's
 * setting httpProxy; pi's setting httpIdleTimeoutMs (5 minutes by default); and 2 seconds for each address of a host to
 * connect, not Node's 250 ms, which far routes miss. For every fetch of the process: model requests, MCP servers over
 * HTTP, and the channels that use fetch. Once per process.
 */
let network: Promise<void> | undefined;
export function usePiNetwork(): Promise<void> {
  network ??= (async () => {
    const [settings, http] = await Promise.all([piSettings(), import(piModule("./core/http-dispatcher.js"))]);
    const { applyHttpProxySettings, configureHttpDispatcher } = http as { applyHttpProxySettings(proxy: string | undefined): void; configureHttpDispatcher(timeoutMs?: number): void };
    applyHttpProxySettings(settings().getGlobalSettings().httpProxy);
    configureHttpDispatcher(settings().getHttpIdleTimeoutMs());
  })();
  return network;
}

/**
 * Who Pots' model requests come from, for the providers that show it: OpenRouter's app rankings, NVIDIA NIM and
 * OpenCode. pi-ai names pi unless the app names itself; subscription logins send nothing of it.
 */
export const POTS_IDENTITY: ClientIdentity = { attribution: { name: "Pots", url: "https://pots.sh" } };

/** The requests that pi-ai identifies to providers. */
const IDENTIFIED = new Set<PropertyKey>(["stream", "complete", "streamSimple", "completeSimple", "streamDeferred", "fetchDeferred", "cancelDeferred", "generateImages", "classify"]);
/** The requests that start a new answer, and may come from outside a conversation: the judge, a login's check, a ping. */
const STARTED = new Set<PropertyKey>(["stream", "complete", "streamSimple", "completeSimple", "generateImages", "classify"]);

/**
 * Every request names Pots, unless it names another app itself. One without a session gets the session ID OpenCode
 * requires. Everything else is pi's ModelRuntime as it is.
 */
function identify(models: Models): Models {
  return new Proxy(models, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!IDENTIFIED.has(property)) return value.bind(target);
      return (model: ClientIdentityTarget, input: unknown, options?: { identity?: ClientIdentity; sessionId?: string }) =>
        value.call(target, model, input, {
          ...(STARTED.has(property) && options?.sessionId === undefined ? oneOffSessionId(model) : {}),
          ...options,
          identity: mergeClientIdentity(POTS_IDENTITY, options?.identity),
        });
    },
  });
}

/**
 * pi's built-in openai-codex provider, made as ModelRuntime.create makes it: with the pi.dev catalog over the shipped
 * one. Undefined when pi's modules have moved; the bot then works without ChatGPT images, and log says so once.
 */
export async function piCodexProvider(log?: Log): Promise<Provider | undefined> {
  try {
    const { openaiCodexProvider } = await import("@earendil-works/pi-ai/providers/openai-codex");
    const { getBuiltinModelDataGeneratedAt } = await import("@earendil-works/pi-ai/providers/all");
    const catalog: { withRemoteCatalog(provider: Provider, catalogBaseUrl?: string, localGeneratedAt?: number): Provider } = await import(piModule("./core/remote-catalog-provider.js"));
    return catalog.withRemoteCatalog(openaiCodexProvider(), undefined, getBuiltinModelDataGeneratedAt());
  } catch (error) {
    await piFeatureOff(log, "ChatGPT images (the openai-codex provider)", error);
    return undefined;
  }
}

type Observe = (model: Parameters<Models["streamSimple"]>[0], options: { telemetry?: TelemetrySpan; reasoning?: unknown } | undefined, poll: boolean) => LazyStreamObserver;

/**
 * Model requests as spans (pi.ai.request: provider, model, tokens, cost; no content), under the span the request
 * options name, which pi-durable sets to the agent's task phase. pi-ai's own Models does this; pi's ModelRuntime does
 * not yet, so the same observer from pi-ai is added around it. pi-ai does not export it; when it cannot be found, the
 * models work as they are, and log says so once.
 */
async function observeRequests(models: ModelRuntime, log: Log | undefined): Promise<Models> {
  let observe: Observe;
  try {
    ({ observeModelRequest: observe } = (await import(new URL("./telemetry.js", import.meta.resolve("@earendil-works/pi-ai")).href)) as { observeModelRequest: Observe });
    if (typeof observe !== "function") throw new Error("pi-ai's telemetry.js has no observeModelRequest");
  } catch (error) {
    await piFeatureOff(log, "the spans of model requests", error);
    return models;
  }
  // pi-durable's generations stream, compaction and the judge complete; both go through streamSimple.
  const streamSimple: Models["streamSimple"] = (model, context, options) =>
    lazyStream(model, async () => models.streamSimple(model, context, options), observe(model, options, false));
  const completeSimple: Models["completeSimple"] = (model, context, options) => streamSimple(model, context, options).result();
  return new Proxy(models, {
    get(target, property) {
      if (property === "streamSimple") return streamSimple;
      if (property === "completeSimple") return completeSimple;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export /** The promise's value, or undefined once ms have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** "provider/modelId" → its parts. The model ID may contain slashes. */
export function modelRef(model: string): { provider: string; modelId: string } {
  const [provider, ...rest] = model.split("/");
  return { provider: provider!, modelId: rest.join("/") };
}

/** Find a chat or classifier model, refreshing the catalogs once (models.json, dynamic catalogs) when it is not known yet. */
export async function requireModel<T extends AnyModel>(
  models: Models,
  model: string,
  find: (provider: string, modelId: string) => T | undefined,
  signal?: AbortSignal,
): Promise<T> {
  const ref = modelRef(model);
  const found = find(ref.provider, ref.modelId);
  if (found) return found;
  await models.refresh(signal ? { signal } : undefined);
  const refreshed = find(ref.provider, ref.modelId);
  if (!refreshed) throw new Error(`unknown model ${model}`);
  return refreshed;
}

/** The model pi itself picks after a login to this provider. */
export async function piDefaultModel(providerId: string): Promise<string | undefined> {
  const { defaultModelPerProvider } = (await import(piModule("./core/model-resolver.js"))) as { defaultModelPerProvider: Record<string, string> };
  return defaultModelPerProvider[providerId];
}

/**
 * This installation's ID in pi's settings, as the pi command line keeps it. Some logins send it: Sign in with ChatGPT
 * fails without one.
 */
export async function piDeviceId(): Promise<string> {
  const { SettingsManager: Settings } = await import("@earendil-works/pi-coding-agent");
  const settings = Settings.create(process.cwd());
  const id = settings.getOrCreateDeviceId();
  await settings.flush();
  return id;
}

/** How often pi's settings are read again at most. */
const SETTINGS_MS = 5_000;

/**
 * pi's settings (`~/.pi/agent/settings.json`, and the working directory's `.pi/settings.json`), as the pi CLI reads them,
 * read again when they are older than a few seconds: a change made in the pi CLI counts soon, without a restart.
 */
export async function piSettings(): Promise<() => SettingsManager> {
  const { SettingsManager: Settings } = await import("@earendil-works/pi-coding-agent");
  let settings: SettingsManager | undefined;
  let readAt = 0;
  return () => {
    if (!settings || Date.now() - readAt >= SETTINGS_MS) {
      settings = Settings.create(process.cwd());
      readAt = Date.now();
    }
    return settings;
  };
}

/**
 * Ask the model for a word. The reason it cannot answer, or undefined when it can. apiKey: try this key, not the one
 * pi has; signal: the try is not needed any more.
 */
export async function modelProblem(models: Models, model: Model<Api>, apiKey?: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const timeout = AbortSignal.timeout(60_000);
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "Say OK.", timestamp: Date.now() }] },
      { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, ...(apiKey !== undefined ? { apiKey } : {}) },
    );
    return reply.stopReason === "error" || reply.stopReason === "aborted" ? (reply.errorMessage ?? reply.stopReason) : undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A try's problem that says the provider refused the credential: HTTP 401 or 403. */
export const refusesKey = (problem: string | undefined) => problem !== undefined && /\b(?:401|403)\b/.test(problem);

/** The provider refused the key that was typed: pi's login fails with it, so pi saves nothing. */
export class KeyRefused extends Error {
  constructor() {
    super("The provider refused this key.");
    this.name = "KeyRefused";
  }
}

/**
 * pi's interaction for an API key login, which tries each key typed before pi gets it: with pi's default model of the
 * provider, else the first model pi lists for it. A key the provider refuses (401, 403) fails the login, and pi saves
 * nothing. Another problem (the network, a limit, a model that is not there) lets the key through, as does a provider
 * with no model to try before its login: then pi saves it, as pots login does, and the try after the login says more.
 * trying: told the model, before the try.
 */
export function tryingKeys(models: Models, provider: string, interaction: AuthInteraction, defaultModel: string | undefined, trying?: (model: string) => void): AuthInteraction {
  return {
    ...interaction,
    prompt: async (prompt) => {
      const answer = await interaction.prompt(prompt);
      if (prompt.type !== "secret" || answer.trim() === "") return answer;
      const listed = models.getModels(provider);
      const model = listed.find((item) => item.id === defaultModel) ?? listed[0];
      if (!model) return answer;
      trying?.(`${model.provider}/${model.id}`);
      if (refusesKey(await modelProblem(models, model, answer, interaction.signal))) throw new KeyRefused();
      return answer;
    },
  };
}

/** Ask the judge about one message. The reason it cannot answer, or undefined when it can. mainModel: the bot's, for "main". */
export async function judgeProblem(models: Models, judge: string, mainModel = ""): Promise<string | undefined> {
  const { createJudge } = await import("./judge.ts");
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("no answer within 60 seconds")), 60_000)));
  try {
    const time = localMinute(Date.now());
    const asked = createJudge(judge, models, () => mainModel)?.judge({
      name: "Pots",
      responsibilities: "The team's releases.",
      now: time,
      place: { name: "general", kind: "channel" },
      placeView: [{ id: "m1", new: true, time, author: "alice", authorIs: "person", text: "Is the build green?" }],
      events: [{ what: "message", message: "m1", where: "place view", author: "alice", time }],
    });
    await Promise.race([asked, timeout]);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
  }
}

/** What a login page needs of pi, beyond its models: its device ID, its default models, and a try of a model or judge. */
export const piLoginHelpers = {
  deviceId: piDeviceId,
  defaultModel: piDefaultModel,
  tryModel: async (models: Models, name: string) => {
    const { provider, modelId } = modelRef(name);
    const model = models.getModel(provider, modelId);
    return model ? modelProblem(models, model) : `pi does not know ${name}`;
  },
  tryJudge: (models: Models, judge: string) => judgeProblem(models, judge),
};
