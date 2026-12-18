import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, Models, Provider } from "@earendil-works/pi-ai";
import { writePrivateFile } from "../core/env-file.ts";

// The AIs Pots offers, the same in pots init, pots login and on the setup page: pi's providers that are ready, the
// subscriptions most people pay for, the others, the providers that take an API key, and the local servers; and how a
// local server is added to pi. Each choice has structured fields, its ID and its name, so no one reads data from a
// translated label.

/** Pi's provider of a Google AI subscription, which pi-agy adds. */
export const AGY = "agy";
/** The choice that adds pi-agy first: a Google AI subscription's models come through it, and Pots does not bundle it. */
export const ADD_AGY = "+pi-agy";

/** The words the list needs in the person's language: the names of the main subscriptions. */
export interface ChoiceWords {
  readonly chatgpt: string;
  readonly chatgptImages: string;
  readonly claude: string;
  readonly googleAI: string;
  readonly otherChatGPT: string;
  readonly otherChatGPTNoImages: string;
}

/** One AI a person can choose. icon: a file name in kit/init/icons, without .svg, when Pots has one. */
interface AIChoice {
  readonly id: string;
  readonly name: string;
  readonly detail?: string;
  readonly icon?: string;
}

interface ReadyChoice extends AIChoice {
  /** Signed in to the subscription; else set up with a key or a local server. */
  readonly signedIn: boolean;
}

interface LocalChoice extends AIChoice {
  readonly baseUrl: string;
  /** The server may need no key. pi has no word on it for these servers, so it is optional for each. */
  readonly keyOptional: true;
}

export interface AIChoices {
  readonly ready: ReadyChoice[];
  readonly subscriptions: AIChoice[];
  readonly more: AIChoice[];
  readonly apiKey: AIChoice[];
  readonly local: LocalChoice[];
}

/** The subscriptions most people pay for, first in the list. */
const MAIN = (w: ChoiceWords) => [
  { id: "openai-codex", name: w.chatgpt, detail: w.chatgptImages },
  { id: "anthropic", name: w.claude },
  { id: AGY, name: w.googleAI },
];

/** The order of the other subscriptions: those the first list names, then pi's order, and the other ChatGPT sign-in last. */
const NAMED = ["github-copilot", "xai", "kimi-coding"];

export const LOCAL_SERVERS = [
  { title: "Ollama", provider: "ollama", baseUrl: "http://localhost:11434/v1" },
  { title: "LM Studio", provider: "lmstudio", baseUrl: "http://localhost:1234/v1" },
  { title: "llama.cpp server", provider: "llama-server", baseUrl: "http://localhost:8080/v1" },
  { title: "Another OpenAI-compatible server", provider: "local", baseUrl: "http://localhost:8000/v1" },
] as const;

/** Each provider's icon in kit/init/icons (Lobe Icons, MIT), by pi's provider ID. */
const ICONS: Record<string, string> = {
  anthropic: "claude-color",
  "github-copilot": "githubcopilot",
  "kimi-coding": "kimi-color",
  meta: "meta-color",
  openai: "openai",
  "openai-codex": "openai",
  openrouter: "openrouter-color",
  xai: "grok",
  [ADD_AGY]: "antigravity-color",
  [AGY]: "antigravity-color",
  "amazon-bedrock": "bedrock-color",
  "ant-ling": "ling-color",
  azure: "azure-color",
  baseten: "baseten",
  cerebras: "cerebras-color",
  "cloudflare-ai-gateway": "cloudflare-color",
  "cloudflare-workers-ai": "cloudflare-color",
  deepseek: "deepseek-color",
  fireworks: "fireworks-color",
  google: "gemini-color",
  "google-vertex": "googlecloud-color",
  groq: "groq",
  huggingface: "huggingface-color",
  minimax: "minimax-color",
  "minimax-cn": "minimax-color",
  mistral: "mistral-color",
  moonshotai: "moonshot",
  "moonshotai-cn": "moonshot",
  nvidia: "nvidia-color",
  opencode: "opencode",
  "opencode-go": "opencode",
  together: "together-color",
  typesafe: "typesafeai",
  "vercel-ai-gateway": "vercel",
  zai: "zai",
  "zai-coding-cn": "zai",
  ollama: "ollama",
  lmstudio: "lmstudio",
  local: "vllm-color",
};

/** A provider's icon in kit/init/icons, by pi's provider ID (a numbered one, such as ollama-2, as its first). */
const iconOf = (id: string): string | undefined => ICONS[id.replace(/-\d+$/, "")] ?? (/^qwen/.test(id) ? "qwen-color" : /^xiaomi/.test(id) ? "xiaomimimo" : undefined);
const withIcon = <T extends { id: string }>(item: T): T & { icon?: string } => {
  const icon = iconOf(item.id);
  return icon ? { ...item, icon } : item;
};

/** A provider's name for people: its sign-in label without "Sign in with", or its name. */
function nameOf(provider: Provider): string {
  const label = provider.auth.oauth?.loginLabel?.replace(/^Sign in with\s+/i, "");
  return label || provider.auth.oauth?.name || provider.name;
}

/** The local server a provider ID was added for (ollama, ollama-2, …), or undefined. */
const localServerOf = (id: string) => LOCAL_SERVERS.find((server) => server.provider === id.replace(/-\d+$/, ""));

/**
 * A ready local server for people: the server's name (the address's host for another OpenAI-compatible server), and its
 * models as the detail, never the provider ID pi keeps it under.
 */
async function localReady(models: Models, id: string): Promise<{ name: string; detail?: string } | undefined> {
  const server = localServerOf(id);
  if (!server) return undefined;
  const listed = await models.getAvailable(id).catch(() => [] as readonly Model<Api>[]);
  const address = listed[0]?.baseUrl;
  const host = address && URL.canParse(address) ? new URL(address).host : undefined;
  const name = server.provider === "local" ? (host ?? server.title) : id === server.provider || !host ? server.title : `${server.title} · ${host}`;
  const detail = listed.map((model) => model.name || model.id).join(", ");
  return { name, ...(detail ? { detail } : {}) };
}

/** pi's model layer, loaded when it is needed, so pots starts fast. */
const piModels = () => import("./models.ts");

/**
 * What pots init offers, in its order: the providers pi can use already (signed in or set up), the subscriptions most
 * people pay for, the other subscriptions, the providers that take an API key, and the local servers. The terminal and
 * the setup page show the same list. offerReady: false for pots login, which offers no ready ones.
 */
export async function aiChoices(models: Models, w: ChoiceWords, offerReady = true): Promise<AIChoices> {
  const providers = models.getProviders();
  const main = MAIN(w);
  const { notOffered, offersLogin } = await piModels();
  // Not getAvailable(): pi's ModelRuntime answers that, without a provider, with the list of its last refresh that was
  // not overtaken. While a newer refresh runs, as pi starts one for each provider registered, that list can be old, or
  // empty.
  const readyIds = offerReady ? [...new Set((await models.getAvailableOfType("chat")).map((model) => model.provider))].filter((id) => !notOffered(id)) : [];
  const rank = (id: string) => (main.some((item) => item.id === id) ? main.findIndex((item) => item.id === id) : main.length);
  readyIds.sort((a, b) => rank(a) - rank(b));
  // Signed in to the subscription, or set up with a key: a provider such as Anthropic can be either, and a person
  // with a key in the environment can still choose to sign in with their subscription.
  const signedIn = new Set<string>();
  for (const id of readyIds) if ((await models.checkAuth(id).catch(() => undefined))?.type === "oauth") signedIn.add(id);
  const ready: ReadyChoice[] = [];
  for (const id of readyIds) {
    const provider = providers.find((item) => item.id === id);
    const local = signedIn.has(id) ? undefined : await localReady(models, id);
    const name = signedIn.has(id) ? (main.find((item) => item.id === id)?.name ?? (provider ? nameOf(provider) : id)) : (local?.name ?? provider?.name ?? id);
    ready.push(withIcon({ id, name, ...(local?.detail ? { detail: local.detail } : {}), signedIn: signedIn.has(id) }));
  }
  const subscriptions: AIChoice[] = main
    // Google AI's provider comes with pi-agy, which Pots adds when it is chosen.
    .filter((item) => !signedIn.has(item.id) && (item.id === AGY || providers.some((provider) => provider.id === item.id && provider.auth.oauth)))
    .map((item) => withIcon({ id: item.id === AGY && !models.getProvider(AGY) ? ADD_AGY : item.id, name: item.name, ...(item.detail ? { detail: item.detail } : {}) }));
  const named = (id: string) => (NAMED.includes(id) ? NAMED.indexOf(id) : id === "openai" ? NAMED.length + 1 : NAMED.length);
  const more: AIChoice[] = providers
    .filter((provider) => offersLogin(provider) && !main.some((item) => item.id === provider.id))
    .sort((a, b) => named(a.id) - named(b.id))
    .map((item) => withIcon(item.id === "openai" ? { id: item.id, name: w.otherChatGPT, detail: w.otherChatGPTNoImages } : { id: item.id, name: nameOf(item) }));
  const apiKey: AIChoice[] = providers.filter((item) => item.auth.apiKey?.login).map((item) => withIcon({ id: item.id, name: item.name }));
  const local: LocalChoice[] = LOCAL_SERVERS.map((server) => withIcon({ id: server.provider, name: server.title, baseUrl: server.baseUrl, keyOptional: true as const }));
  return { ready, subscriptions, more, apiKey, local };
}

/**
 * A key as pi stores it so that pi reads it back as it is. pi reads "$$" as "$" and "$!" as "!", and runs a value that
 * starts with "!" as a command; with every "$" and "!" written so, a key never runs a command or takes a variable.
 */
export const literalKey = (key: string) => key.replace(/[$!]/g, (char) => `$${char}`);

/** The longest values a local server's fields take: a longer one is refused with this reason, never cut. */
const LIMITS = { baseUrl: 2_048, apiKey: 8_192, modelId: 256 } as const;

/** Why a local server's fields cannot be used, or undefined. */
export function localProblem(server: { baseUrl: string; apiKey?: string; modelId?: string; contextWindow?: number }): string | undefined {
  if (server.baseUrl.length > LIMITS.baseUrl) return `The address is longer than ${LIMITS.baseUrl} characters.`;
  if (!URL.canParse(server.baseUrl) || !/^https?:$/.test(new URL(server.baseUrl).protocol)) return "The address must start with http:// or https://.";
  if ((server.apiKey ?? "").length > LIMITS.apiKey) return `The key is longer than ${LIMITS.apiKey} characters.`;
  if (server.modelId !== undefined) {
    if (!server.modelId.trim()) return "Give the model's ID.";
    if (server.modelId.length > LIMITS.modelId) return `The model ID is longer than ${LIMITS.modelId} characters.`;
  }
  for (const value of [server.baseUrl, server.apiKey ?? "", server.modelId ?? ""]) if (/[\u0000-\u001f\u007f]/.test(value)) return "A value has a line break or another control character.";
  if (server.contextWindow !== undefined && (!Number.isInteger(server.contextWindow) || server.contextWindow < 8_192 || server.contextWindow > 100_000_000)) {
    return "The context window must be a whole number of tokens from 8192 up.";
  }
  return undefined;
}

/** The most of a server's model list that is read. */
const MAX_LIST_BYTES = 1024 * 1024;

export type ServerList = { ok: true; models: string[] } | { ok: false; code: "unreachable" | "unauthorized" | "no-list" };

/**
 * The models an OpenAI-compatible server lists, within 5 seconds: no redirect is followed and at most 1 MB is read.
 * "unauthorized" when the server refuses the key (401 or 403), "unreachable" when it does not answer, "no-list" when it
 * answers without a list.
 */
export async function serverModels(baseUrl: string, apiKey: string): Promise<ServerList> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${apiKey}` }, redirect: "manual", signal: AbortSignal.timeout(5_000) });
  } catch {
    return { ok: false, code: "unreachable" };
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, code: "unauthorized" };
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, code: "no-list" };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_LIST_BYTES) return { ok: false, code: "no-list" };
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data?: { id?: unknown }[] };
    const ids = (Array.isArray(body.data) ? body.data : []).map((item) => item?.id).filter((id): id is string => typeof id === "string" && id.length <= LIMITS.modelId);
    return ids.length > 0 ? { ok: true, models: ids } : { ok: false, code: "no-list" };
  } catch {
    return { ok: false, code: "no-list" };
  }
}

interface ProviderEntry {
  baseUrl?: string;
  apiKey?: string;
  models?: { id: string; contextWindow?: number }[];
  [field: string]: unknown;
}

/**
 * Add a model of an OpenAI-compatible server to pi's models.json, the file the pi command line reads, in the format pi
 * documents, and return it as pi now knows it, with the provider ID it got. A provider that other bots may use is never
 * changed under them: a new address, or a different key for the same address, gets a provider ID of its own (ollama,
 * then ollama-2); replace: the person chose to point that provider at the new address and key. At the same address,
 * no key typed keeps the provider's key, and a model it lists already keeps its settings (contextWindow only when one
 * is given). What else the file and the provider have stays. The key is stored as it was typed. The file is written
 * whole, readable only by this user.
 */
export async function addLocalModel(
  models: Models,
  server: { provider: string; baseUrl: string; apiKey: string; modelId: string; contextWindow?: number; replace?: boolean },
): Promise<{ provider: string; model: Model<Api> | undefined }> {
  const problem = localProblem(server);
  if (problem) throw new Error(problem);
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const modelsFile = join(getAgentDir(), "models.json");
  const file = existsSync(modelsFile) ? (JSON.parse(readFileSync(modelsFile, "utf8")) as { providers?: Record<string, ProviderEntry> }) : {};
  const providers = file.providers ?? {};
  const key = server.apiKey ? literalKey(server.apiKey) : undefined;
  const sameAddress = (entry: ProviderEntry | undefined) => entry?.baseUrl?.replace(/\/$/, "") === server.baseUrl.replace(/\/$/, "");
  // The same server as this provider: its address, and no other key than it has.
  const same = (entry: ProviderEntry | undefined) => sameAddress(entry) && (key === undefined || entry?.apiKey === key);
  let provider = server.provider;
  if (!server.replace) {
    for (let n = 2; providers[provider] && !same(providers[provider]); n++) provider = `${server.provider}-${n}`;
  }
  const before = providers[provider] ?? {};
  const listed = (before.models ?? []).find((model) => model.id === server.modelId);
  const kept = (before.models ?? []).filter((model) => model.id !== server.modelId);
  const model = { ...listed, id: server.modelId, ...(server.contextWindow !== undefined ? { contextWindow: server.contextWindow } : listed ? {} : { contextWindow: DEFAULT_CONTEXT }) };
  providers[provider] = {
    api: "openai-completions",
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    ...before,
    baseUrl: server.baseUrl,
    apiKey: key ?? (server.replace || before.apiKey === undefined ? "none" : before.apiKey),
    models: [...kept, model],
  };
  writePrivateFile(modelsFile, `${JSON.stringify({ ...file, providers }, null, 2)}\n`);
  await models.refresh();
  return { provider, model: models.getModel(provider, server.modelId) };
}

/** A local model's context window when the person gives none. */
const DEFAULT_CONTEXT = 32_768;
