import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AnyModel, Api, AuthInteraction, Model, Models, Provider } from "@earendil-works/pi-ai";
import { type LazyStreamObserver, lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { type ClientIdentity, type ClientIdentityTarget, mergeClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { lock } from "proper-lockfile";
import { POTS_HOME } from "../core/home.ts";
import { hasLogin, tidyProxy } from "../core/proxy.ts";
import { localMinute } from "../core/time.ts";
import { readSettings, writeSetting } from "../pages/settings.ts";
import { unguarded } from "./availability.ts";
import { withCodexImages } from "./codex-images.ts";
import { oneOffSessionId } from "./session.ts";

// For a module that pi-coding-agent's package does not export: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/package.json#L14-L22
export const piModule = (path: string) => new URL(path, import.meta.resolve("@earendil-works/pi-coding-agent")).href;

export type Log = (message: string, data?: Record<string, unknown>) => void;

const featuresOff = new Set<string>();

export async function piFeatureOff(log: Log | undefined, feature: string, error: unknown): Promise<void> {
  if (!log || featuresOff.has(feature)) return;
  featuresOff.add(feature);
  const pi = await import("@earendil-works/pi-coding-agent").then(({ VERSION }) => VERSION, () => undefined);
  // Node adds a require stack with paths to the message of a module it cannot find: https://github.com/nodejs/node/blob/v24.22.1/lib/internal/modules/cjs/loader.js#L1574
  const text = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0];
  log(`${feature} is off: what it needs of pi was not found`, { pi, error: text });
}

export type OpenModels = Models & Pick<ModelRuntime, "dispose">;

export async function openModels(log?: Log): Promise<OpenModels> {
  const idleMs = await usePiNetwork();
  const { ModelRuntime: Runtime } = await import("@earendil-works/pi-coding-agent");
  const models = await Runtime.create();
  const llama: { createLlamaProvider(): { provider: Provider } } = await import(piModule("./extensions/llama/provider.js"));
  models.registerNativeProvider(llama.createLlamaProvider().provider);
  const codex = await piCodexProvider(log);
  if (codex) models.registerNativeProvider(withCodexImages(codex));
  await registerExtensionProviders(models);
  return withDefaults(await observeRequests(models, log), idleMs) as OpenModels;
}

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

const loadedSources = new Set<string>();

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

async function loadExtensionProviders(models: ModelRuntime, sources: readonly string[]): Promise<{ providers: string[]; problems: string[] }> {
  if (sources.length === 0) return { providers: [], problems: [] };
  const { DefaultResourceLoader: Loader, getAgentDir, SettingsManager } = await import("@earendil-works/pi-coding-agent");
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
  await oneInstallAtATime(getAgentDir(), () => loader.reload());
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

// pi installs the packages that all its processes load this way into one folder, with no lock: https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/src/core/package-manager.ts
async function oneInstallAtATime(agentDir: string, install: () => Promise<void>): Promise<void> {
  const folder = join(agentDir, "tmp");
  const release = await mkdir(folder, { recursive: true, mode: 0o700 })
    .then(() => lock(folder, { lockfilePath: join(folder, "pots-extensions.lock"), stale: 30_000, retries: { retries: 600, factor: 1, minTimeout: 1_000 }, onCompromised: () => {} }))
    .catch(() => undefined);
  try {
    await install();
  } finally {
    await release?.().catch(() => {});
  }
}

export const PI_AGY = { provider: "agy", source: process.env.POTS_PI_AGY ?? "npm:@pots/pi-agy" } as const;

// google-ai-ultra signs in with an app's own Google client; Google approves each app's client separately and does not allow one app to use another's: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/oauth/google-ai-ultra.ts#L15-L17
const LOGINS_NOT_OFFERED = new Set(["google-ai-ultra"]);

export const notOffered = (provider: string) => LOGINS_NOT_OFFERED.has(provider);

export const offersLogin = (provider: Provider) => provider.auth.oauth !== undefined && !notOffered(provider.id);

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

let extensionProviders: string[] = [];

export async function refreshExtensionModels(models: Models): Promise<ReadonlyMap<string, Error>> {
  if (extensionProviders.length === 0) return new Map();
  return (await models.refresh({ providers: extensionProviders })).errors;
}

function tryRegister(register: () => void): void {
  try {
    register();
  } catch {}
}

let network: Promise<number> | undefined;
export function usePiNetwork(): Promise<number> {
  network ??= (async () => {
    const [settings, http] = await Promise.all([piSettings(), import(piModule("./core/http-dispatcher.js"))]);
    const { applyHttpProxySettings, configureHttpDispatcher } = http as { applyHttpProxySettings(proxy: string | undefined): void; configureHttpDispatcher(timeoutMs?: number): void };
    applyHttpProxySettings(settings().getGlobalSettings().httpProxy);
    tidyProxy(process.env);
    const idleMs = settings().getHttpIdleTimeoutMs();
    configureHttpDispatcher(idleMs);
    return idleMs;
  })();
  return network;
}

export const POTS_IDENTITY: ClientIdentity = { attribution: { name: "Pots", url: "https://pots.sh" } };

const IDENTIFIED = new Set<PropertyKey>(["stream", "complete", "streamSimple", "completeSimple", "streamDeferred", "fetchDeferred", "cancelDeferred", "generateImages", "classify"]);
const STREAMED = new Set<PropertyKey>(["stream", "complete", "streamSimple", "completeSimple"]);
const STARTED = new Set<PropertyKey>([...STREAMED, "generateImages", "classify"]);

function withDefaults(models: Models, idleMs: number): Models {
  // Only timeoutMs ends a silent WebSocket, and pi's own app takes it from the same setting: https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/src/core/sdk.ts#L333-L338
  const timeoutMs = idleMs === 0 ? 2_147_483_647 : idleMs;
  return new Proxy(models, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!IDENTIFIED.has(property)) return value.bind(target);
      return (model: ClientIdentityTarget, input: unknown, options?: { identity?: ClientIdentity; sessionId?: string }) =>
        value.call(target, model, input, {
          ...(STARTED.has(property) && options?.sessionId === undefined ? oneOffSessionId(model) : {}),
          ...(STREAMED.has(property) ? { timeoutMs } : {}),
          ...options,
          identity: mergeClientIdentity(POTS_IDENTITY, options?.identity),
        });
    },
  });
}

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

// pi-ai's own Models makes these spans: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/models.ts#L945
async function observeRequests(models: ModelRuntime, log: Log | undefined): Promise<Models> {
  let observe: Observe;
  try {
    ({ observeModelRequest: observe } = (await import(new URL("./telemetry.js", import.meta.resolve("@earendil-works/pi-ai")).href)) as { observeModelRequest: Observe });
    if (typeof observe !== "function") throw new Error("pi-ai's telemetry.js has no observeModelRequest");
  } catch (error) {
    await piFeatureOff(log, "the spans of model requests", error);
    return models;
  }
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

export function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export function modelRef(model: string): { provider: string; modelId: string } {
  const [provider, ...rest] = model.split("/");
  return { provider: provider!, modelId: rest.join("/") };
}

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

/**
 * pi has both models of each pair, and its default is still the older one: https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/src/core/model-resolver.ts#L20-L40
 * The newer one costs no more. DeepSeek V4 Pro and GLM-5.3 take no images: https://api-docs.deepseek.com/quick_start/pricing, https://docs.z.ai/guides/llm/glm-5.3
 */
const NEWER: Readonly<Record<string, string>> = {
  "claude-opus-5-5": "claude-opus-5-6",
  "deepseek-v4-pro": "deepseek-flash",
  "glm-5.3": "glm-5.4",
};

export async function piDefaultModel(providerId: string): Promise<string | undefined> {
  const { defaultModelPerProvider } = (await import(piModule("./core/model-resolver.js"))) as { defaultModelPerProvider: Record<string, string> };
  const id = defaultModelPerProvider[providerId];
  return id && (NEWER[id] ?? id);
}

export async function piDeviceId(): Promise<string> {
  const { SettingsManager: Settings } = await import("@earendil-works/pi-coding-agent");
  const settings = Settings.create(process.cwd());
  const id = settings.getOrCreateDeviceId();
  await settings.flush();
  return id;
}

interface PiStorage {
  withLock(scope: "global", change: (current: string | undefined) => string | undefined): void;
}

type PiProxySave =
  | { file: string; outcome: "kept" | "invalid-json" | "access-denied" }
  | { file: string; outcome: "unavailable"; code?: string };

export async function keepPiProxy(httpProxy: string): Promise<PiProxySave | undefined> {
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const { FileSettingsStorage } = (await import(piModule("./core/settings-manager.js"))) as { FileSettingsStorage: new (cwd: string, agentDir: string) => PiStorage };
  const agentDir = getAgentDir();
  const file = join(agentDir, "settings.json");
  let result: PiProxySave | undefined;
  try {
    new FileSettingsStorage(process.cwd(), agentDir).withLock("global", (current) => {
      let settings: { httpProxy?: unknown } | undefined;
      try {
        settings = current?.trim() ? JSON.parse(current.replace(/^\uFEFF/, "")) : {};
      } catch {}
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        result = { file, outcome: "invalid-json" };
        return undefined;
      }
      if (settings.httpProxy === httpProxy) return undefined;
      if (hasLogin(httpProxy)) {
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(file, current ?? "", { mode: 0o600 });
        chmodSync(file, 0o600);
      }
      result = { file, outcome: "kept" };
      return `${JSON.stringify({ ...settings, httpProxy }, null, 2)}\n`;
    });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return { file, outcome: "access-denied" };
    return { file, outcome: "unavailable", code };
  }
  return result;
}

const SETTINGS_MS = 5_000;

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

export const refusesKey = (problem: string | undefined) => problem !== undefined && /\b(?:401|403)\b/.test(problem);

export class KeyRefused extends Error {
  constructor() {
    super("The provider refused this key.");
    this.name = "KeyRefused";
  }
}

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
      if (refusesKey(await modelProblem(unguarded(models), model, answer, interaction.signal))) throw new KeyRefused();
      return answer;
    },
  };
}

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
