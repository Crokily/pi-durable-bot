import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, AuthEvent, AuthInteraction, AuthPrompt, AuthType, Model, Models, Provider } from "@earendil-works/pi-ai";
import { type Context, Console, Effect, Redacted, Terminal } from "effect";
import { Prompt } from "effect/cli";
import { runningGateway } from "../core/home.ts";
import { userError } from "./control.ts";
import { type Words, words } from "./words.ts";

// Step 1 of pots init, and pots login: give the bot an AI. Logins, keys and endpoints are pi's own (~/.pi/agent, or
// PI_CODING_AGENT_DIR), so the pi command line and every bot on this machine share them.

/** What a person chose in the first list: an AI that is ready, a subscription, the other subscriptions, a key or a server, or Done. */
type Choice = { ready: string; signedIn: boolean } | { subscription: string } | "more" | "keyOrLocal" | "done";

/** What one way of getting an AI gave: a model to think with, the judges of a provider that has only judges, or why it failed. */
type Outcome = { model: string } | { judges: string[] } | { failed: string };

/** Pi's provider of a Google AI subscription, which pi-agy adds. */
const AGY = "agy";

/** The subscriptions most people pay for, first in the list, in the words of the person's language. */
const MAIN = (w: Words) => [
  { id: "openai-codex", title: w.chatgpt, description: w.chatgptImages },
  { id: "anthropic", title: w.claude },
  { id: AGY, title: w.googleAI },
];

/**
 * Ask which AI the bot thinks with, set that up, and return the chosen model as "provider/modelId". The AIs pi can use
 * already come first. When it fails, say why and ask again.
 */
export const setUpModel = (models: Models) =>
  Effect.gen(function* () {
    const w = words();
    for (;;) {
      const choice = yield* chooseAI(models, true, w.whichAI);
      // Not offered here: the bot needs a model.
      if (choice === "done") continue;
      const outcome = yield* setUp(models, choice);
      if ("model" in outcome) return outcome.model;
      yield* Console.log(`\n${"judges" in outcome ? w.judgeOnly(outcome.judges.join(", ")) : outcome.failed}\n`);
    }
  });

/**
 * pots login: sign in with subscriptions, add API keys or local servers, one after another, until the person chooses
 * Done. After each, say what can be used with it, or why it failed: a model, chosen and tried as pots init does, or
 * the judges of a provider that has only judges, such as TypeSafe's Jev, tried with one message.
 */
export const signIn = (models: Models) =>
  Effect.gen(function* () {
    const w = words();
    for (let first = true; ; first = false) {
      const choice = yield* chooseAI(models, false, first ? w.whichAI : w.whatNext);
      if (choice === "done") return;
      const outcome = yield* setUp(models, choice);
      if ("model" in outcome) yield* Console.log(`\n${w.readyModel(outcome.model)}\n`);
      else if ("judges" in outcome) yield* Console.log(`\n${w.readyJudge(outcome.judges.join(", "), outcome.judges[0]!)}\n`);
      else yield* Console.log(`\n${outcome.failed}\n`);
    }
  });

/** A provider's name for people: its sign-in label without "Sign in with", or its name. */
function nameOf(provider: Provider): string {
  const label = provider.auth.oauth?.loginLabel?.replace(/^Sign in with\s+/i, "");
  return label || provider.auth.oauth?.name || provider.name;
}

/** One AI a person can choose, as pots init and pots init --browser offer it. */
interface AIChoice {
  id: string;
  title: string;
  description?: string;
}

/**
 * What pots init offers, in its order: the providers pi can use already (marked signed in or set up), the subscriptions
 * most people pay for, the other subscriptions, the providers that take an API key, and the local servers. The
 * terminal and the setup page show the same list. offerReady: false for pots login, which offers no ready ones.
 */
export async function aiChoices(models: Models, w: Words, offerReady = true) {
  const providers = models.getProviders();
  const main = MAIN(w);
  const { notOffered, offersLogin } = await piModels();
  const readyIds = offerReady ? [...new Set((await models.getAvailable()).map((model) => model.provider))].filter((id) => !notOffered(id)) : [];
  const rank = (id: string) => (main.some((item) => item.id === id) ? main.findIndex((item) => item.id === id) : main.length);
  readyIds.sort((a, b) => rank(a) - rank(b));
  // Signed in to the subscription, or set up with a key: a provider such as Anthropic can be either, and a person
  // with a key in the environment can still choose to sign in with their subscription.
  const signedIn = new Set<string>();
  for (const id of readyIds) if ((await models.checkAuth(id).catch(() => undefined))?.type === "oauth") signedIn.add(id);
  const ready = readyIds.map((id) => {
    const provider = providers.find((item) => item.id === id);
    const title = signedIn.has(id) ? w.signedIn(main.find((item) => item.id === id)?.title ?? (provider ? nameOf(provider) : id)) : w.setUp(provider?.name ?? id);
    return { id, title, signedIn: signedIn.has(id) };
  });
  const subscriptions: AIChoice[] = main
    // Google AI's provider comes with pi-agy, which Pots adds when it is chosen.
    .filter((item) => !signedIn.has(item.id) && (item.id === AGY || providers.some((provider) => provider.id === item.id && provider.auth.oauth)))
    .map((item) => ({ id: item.id === AGY && !models.getProvider(AGY) ? ADD_AGY : item.id, title: item.title, ...(item.description ? { description: item.description } : {}) }));
  const named = (id: string) => (NAMED.includes(id) ? NAMED.indexOf(id) : id === "openai" ? NAMED.length + 1 : NAMED.length);
  const more: AIChoice[] = providers
    .filter((provider) => offersLogin(provider) && !main.some((item) => item.id === provider.id))
    .sort((a, b) => named(a.id) - named(b.id))
    .map((item) => (item.id === "openai" ? { id: item.id, title: w.otherChatGPT, description: w.otherChatGPTNoImages } : { id: item.id, title: nameOf(item) }));
  const apiKey: AIChoice[] = providers.filter((item) => item.auth.apiKey?.login).map((item) => ({ id: item.id, title: item.name }));
  return { ready, subscriptions, more, apiKey, local: LOCAL_SERVERS.map((server) => ({ id: server.provider, title: server.title, baseUrl: server.baseUrl })) };
}

/**
 * The first list: for pots init, the providers pi can use already, marked, then the subscriptions most people pay for,
 * the others, and a key or a local server; for pots login, the same without the ready ones, and Done.
 */
const chooseAI = (models: Models, offerReady: boolean, message: string) =>
  Effect.gen(function* () {
    const w = words();
    const offered = yield* Effect.promise(() => aiChoices(models, w, offerReady));
    const choices: { title: string; value: Choice; description?: string }[] = [
      ...offered.ready.map((item) => ({ title: item.title, value: { ready: item.id, signedIn: item.signedIn } })),
      ...offered.subscriptions.map((item) => ({ title: item.title, value: { subscription: item.id === ADD_AGY ? AGY : item.id }, ...(item.description ? { description: item.description } : {}) })),
      { title: w.more, value: "more" },
      { title: w.keyOrLocal, value: "keyOrLocal" },
    ];
    if (!offerReady) choices.push({ title: w.done, value: "done", description: w.doneAbout });
    return yield* Prompt.run(Prompt.Select<Choice>({ message, maxPerPage: 15, choices }));
  });

/** The order of the other subscriptions: those the first list names, then pi's order, and the other ChatGPT sign-in last. */
const NAMED = ["github-copilot", "xai", "kimi-coding"];

/**
 * Set up what was chosen in the first list, asking what more it needs: which other subscription, or a key or a server.
 * A failure is told, not an end, and so is Ctrl+C in one of its prompts: the person chooses again.
 */
const setUp = (models: Models, choice: Exclude<Choice, "done">) =>
  attempt(
    Effect.gen(function* () {
      const w = words();
      if (typeof choice === "object" && "ready" in choice) {
        const available = yield* Effect.promise(() => models.getAvailable(choice.ready));
        const chosen = yield* chooseModel(models, available, yield* Effect.promise(async () => (await piModels()).piDefaultModel(choice.ready))).pipe(
          Effect.catchTag("UserError", (error) => Effect.succeed({ failed: error.message })),
        );
        if (typeof chosen === "string") return { model: chosen };
        // A sign-in that expired or lost its access: sign in again.
        if (!choice.signedIn) return chosen;
        yield* Console.log(`${chosen.failed} ${w.signInAgain}`);
        return yield* signInTo(models, choice.ready, "oauth");
      }
      if (typeof choice === "object") return yield* signInTo(models, choice.subscription === AGY && !models.getProvider(AGY) ? ADD_AGY : choice.subscription, "oauth");
      if (choice === "more") {
        const { more } = yield* Effect.promise(() => aiChoices(models, w, false));
        const provider = yield* Prompt.run(
          Prompt.Select({
            message: w.whichOne,
            maxPerPage: 15,
            choices: more.map((item) => ({ title: item.title, value: item.id, ...(item.description ? { description: item.description } : {}) })),
          }),
        );
        return yield* signInTo(models, provider, "oauth");
      }
      const way = yield* Prompt.run(
        Prompt.Select<"api_key" | "local">({
          message: w.keyOrLocal,
          choices: [
            { title: w.apiKey, value: "api_key", description: w.apiKeyAbout },
            { title: w.local, value: "local", description: w.localAbout },
          ],
        }),
      );
      if (way === "local") return { model: yield* setUpLocal(models) };
      const { apiKey } = yield* Effect.promise(() => aiChoices(models, w, false));
      const provider = yield* Prompt.run(Prompt.Select({ message: w.whichProvider, maxPerPage: 15, choices: apiKey.map((item) => ({ title: item.title, value: item.id })) }));
      return yield* signInTo(models, provider, "api_key");
    }),
  );

/**
 * Sign in to a provider, or take its API key, and name what can be used with it: a model, chosen and tried, or the
 * judges of a provider that has only judges, the first one tried.
 */
const signInTo = (models: Models, chosen: string, way: AuthType) =>
  Effect.gen(function* () {
    const w = words();
    let providerId = chosen;
    if (providerId === ADD_AGY) {
      const { addExtension, PI_AGY } = yield* Effect.promise(piModels);
      yield* Console.log(w.addingAgy(PI_AGY.source));
      const added = yield* Effect.tryPromise({ try: () => addExtension(models, PI_AGY.source), catch: (error) => userError(`pi-agy could not be added: ${error instanceof Error ? error.message : String(error)}`) });
      if (!added.includes(PI_AGY.provider)) return { failed: w.agyNoProvider(PI_AGY.provider) } satisfies Outcome;
      // A gateway that runs loads it from settings.json by itself; one that starts later loads it at its start.
      yield* Console.log(runningGateway() === undefined ? w.added : w.addedRunning);
      providerId = PI_AGY.provider;
    }
    const error = yield* tryLogin(models, providerId, way);
    if (error !== undefined) return { failed: w.signInFailed(error) } satisfies Outcome;
    const chat = yield* Effect.promise(() => models.getAvailable(providerId));
    if (chat.length > 0) return { model: yield* chooseModel(models, chat, yield* Effect.promise(async () => (await piModels()).piDefaultModel(providerId))) } satisfies Outcome;
    const judges = (yield* Effect.promise(() => models.getAvailableOfType("classifier", providerId))).map((model) => `${model.provider}/${model.id}`);
    if (judges.length === 0) return { failed: w.nothingForLogin } satisfies Outcome;
    // As with a model: better to learn here than on the bot's first group message that the key is wrong.
    yield* Console.log(w.trying(judges[0]!));
    const judgeError = yield* tryJudge(models, judges[0]!);
    return (judgeError === undefined ? { judges } : { failed: w.judgeFailed(judges[0]!, judgeError) }) satisfies Outcome;
  });

/** An outcome for each way it can end: Ctrl+C in a prompt, or an error meant for the person, is a failure with its reason. */
const attempt = <R>(setUp: Effect.Effect<Outcome, Terminal.QuitError | ReturnType<typeof userError>, R>) =>
  setUp.pipe(
    Effect.catchTags({
      QuitError: () => Effect.succeed<Outcome>({ failed: words().cancelled }),
      UserError: (error) => Effect.succeed<Outcome>({ failed: error.message }),
    }),
  );

/** The choice that adds pi-agy first: a Google AI subscription's models come through it, and Pots does not bundle it. */
export const ADD_AGY = "+pi-agy";

/** The models and judges pi can use on this computer: those whose provider has a login, a key or a local server. */
export const usable = (models: Models) =>
  Effect.promise(async () => ({
    models: (await models.getAvailable()).map((model) => `${model.provider}/${model.id}`),
    judges: (await models.getAvailableOfType("classifier")).map((model) => `${model.provider}/${model.id}`),
  }));

/** Fail unless pi can use this model on this computer, so a bot is never made with a model it cannot use. */
export const checkModel = (models: Models, model: string) =>
  Effect.gen(function* () {
    const slash = model.indexOf("/");
    if (slash <= 0) return yield* Effect.fail(userError(`--model must be "provider/modelId", for example anthropic/claude-opus-5-5`));
    const provider = model.slice(0, slash);
    const id = model.slice(slash + 1);
    const available = yield* Effect.promise(() => models.getAvailable(provider));
    const found = available.find((item) => item.id === id);
    if (found) {
      const error = yield* tryModel(models, found);
      return error === undefined ? model : yield* Effect.fail(userError(`${model} cannot be used with this login: ${error}`));
    }
    if (available.length === 0) {
      if ((yield* Effect.promise(piModels)).notOffered(provider)) return yield* Effect.fail(userError(`${model} cannot be used: pi has no login for "${provider}" on this computer, and Pots does not offer it.`));
      return yield* Effect.fail(userError(`${model} cannot be used: pi has no login or key for "${provider}" on this computer. Run pots login in a terminal to sign in or add a key.`));
    }
    const ids = available.map((item) => item.id);
    return yield* Effect.fail(userError(`${model} cannot be used: "${provider}" has no model "${id}". It has: ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ", …" : ""}`));
  });

/**
 * Ask for one of these models, and try the chosen one: a login does not unlock every model of its provider (a ChatGPT
 * account cannot use every OpenAI model), and it is better to learn that here than on the bot's first wake. pi's
 * default model for the provider comes first, marked recommended, when it answers with this login.
 */
const chooseModel = (models: Models, available: readonly Model<Api>[], piDefault?: string) =>
  Effect.gen(function* () {
    const w = words();
    const name = (model: Model<Api>) => `${model.provider}/${model.id}`;
    let left = [...available];
    let recommended = left.find((model) => model.id === piDefault);
    if (recommended && (yield* tryModel(models, recommended)) !== undefined) {
      left = left.filter((model) => model !== recommended);
      recommended = undefined;
    }
    for (;;) {
      if (left.length === 0) return yield* Effect.fail(userError(w.noModel));
      const chosen = yield* Prompt.run(
        Prompt.Select({
          message: w.whichModel,
          maxPerPage: 15,
          choices: [...left.filter((model) => model === recommended), ...left.filter((model) => model !== recommended)].map((model) => ({
            title: `${name(model)}${model === recommended ? ` (${w.recommended})` : ""}`,
            value: model,
            description: model.name,
          })),
        }),
      );
      if (chosen === recommended) return name(chosen);
      yield* Console.log(w.trying(name(chosen)));
      const error = yield* tryModel(models, chosen);
      if (error === undefined) return name(chosen);
      yield* Console.log(w.modelFailed(name(chosen), error));
      left = left.filter((model) => model !== chosen);
    }
  });

/** pi's model layer, loaded when it is needed, so pots starts fast. */
const piModels = () => import("../agent/models.ts");

/** Ask the model for a word. The reason it cannot answer, or undefined when it can. */
const tryModel = (models: Models, model: Model<Api>) => Effect.promise(async () => (await piModels()).modelProblem(models, model));

/**
 * Run pi's login flow for a provider in this terminal. Why it failed, or undefined when it worked; Ctrl+C in one of its
 * prompts fails with the prompt's QuitError.
 */
const tryLogin = (models: Models, providerId: string, type: AuthType) =>
  Effect.gen(function* () {
    const terminal = yield* Effect.context<Prompt.Environment>();
    const deviceId = yield* Effect.promise(async () => (await piModels()).piDeviceId());
    const error = yield* Effect.promise(() =>
      models.login(providerId, type, terminalInteraction(terminal), { getDeviceId: () => deviceId }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
    if (error === undefined) {
      yield* Console.log(words().signInDone);
      // pi updates the provider's stored model list only; a provider that learns its models from the new login, such as
      // the models of the account, gives them now.
      yield* Effect.promise(() => models.refresh({ providers: [providerId] }).catch(() => undefined));
      return undefined;
    }
    if (Terminal.isQuitError(error)) return yield* Effect.fail(error);
    return error instanceof Error ? error.message : String(error);
  });

/** Fail unless the judge given with --judge can answer, so a bot is never made with a judge it cannot use. */
export const checkJudge = (models: Models, judge: string, mainModel: string) =>
  Effect.gen(function* () {
    // main is the bot's model, which checkModel has tried.
    if (judge === "off" || judge === "main") return judge;
    if (judge.indexOf("/") <= 0) return yield* Effect.fail(userError(`--judge must be "off", "main" or "provider/modelId", for example typesafe/jev-latest`));
    const provider = judge.slice(0, judge.indexOf("/"));
    const known = models.getProviders().some((item) => item.id === provider);
    if (known && (yield* Effect.promise(() => models.getAvailableOfType("classifier", provider))).length === 0) {
      return yield* Effect.fail(userError(`${judge} cannot be used as the judge: pi has no key for "${provider}" on this computer. Run pots login in a terminal to add one.`));
    }
    const error = yield* tryJudge(models, judge, mainModel);
    return error === undefined ? judge : yield* Effect.fail(userError(`${judge} cannot be used as the judge: ${error}`));
  });

/** Ask the judge about one message. The reason it cannot answer, or undefined when it can. mainModel: the bot's, for "main". */
const tryJudge = (models: Models, judge: string, mainModel = "") => Effect.promise(async () => (await piModels()).judgeProblem(models, judge, mainModel));

/**
 * pi's login callbacks, answered with prompts in this terminal. They use the same terminal as the other prompts: a
 * second one would let the first switch raw mode off a moment later, and the arrow keys would print as ^[[B.
 */
const terminalInteraction = (terminal: Context.Context<Prompt.Environment>): AuthInteraction => ({
  // The login can withdraw a prompt, such as "paste the redirect URL" once the browser has called back.
  prompt: (prompt: AuthPrompt) =>
    Effect.runPromiseWith(terminal)(
      Prompt.run(toPrompt(prompt)).pipe(Effect.onInterrupt(() => Console.log(""))),
      { signal: prompt.signal },
    ),
  notify: (event: AuthEvent) => {
    if (event.type === "auth_url") {
      console.log(`\n${words().openPage(event.instructions)}\n  ${event.url}\n`);
      openBrowser(event.url);
    } else if (event.type === "device_code") {
      console.log(`\n${words().deviceCode(event.verificationUri, event.userCode)}\n`);
      openBrowser(event.verificationUri);
    } else {
      console.log(event.message);
      if (event.type === "info") for (const link of event.links ?? []) console.log(`  ${link.label ?? ""} ${link.url}`);
    }
  },
});

function toPrompt(prompt: AuthPrompt): Prompt.Prompt<string> {
  switch (prompt.type) {
    case "select":
      return Prompt.Select({ message: prompt.message, choices: prompt.options.map((option) => ({ title: option.label, value: option.id, description: option.description })) });
    case "secret":
      // pi saves an empty key as it is, over the key it had, and then counts the provider as not signed in.
      return Prompt.Password({
        message: prompt.message,
        validate: (value) => (value.trim() === "" ? Effect.fail(words().emptyKey) : Effect.succeed(value)),
      }).pipe(Prompt.map(Redacted.value));
    default:
      return Prompt.String({ message: prompt.message });
  }
}

/**
 * Open a page. xdg-open reads $BROWSER itself; macOS's open and Windows's start do not, so there pots reads it: on macOS
 * as xdg-open does, a list of commands, which can have arguments, split by ":"; on Windows as one program.
 */
export function openBrowser(url: string): void {
  const browser = process.env.BROWSER?.trim() ?? "";
  const listed =
    process.platform === "darwin"
      ? browser.split(":").map((entry) => entry.trim().split(/\s+/)).filter(([command]) => command)
      : process.platform === "win32" && browser ? [[browser]] : [];
  const system = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
  openWithFirst(listed.length > 0 ? listed : [system], url);
}

/** Run the first of the commands that starts, with the URL as its last argument. */
function openWithFirst(commands: string[][], url: string): void {
  const [[command, ...args] = [], ...rest] = commands;
  if (!command) return;
  spawn(command, [...args, url], { stdio: "ignore", detached: true })
    .on("error", () => openWithFirst(rest, url))
    .unref();
}

export const LOCAL_SERVERS = [
  { title: "Ollama", provider: "ollama", baseUrl: "http://localhost:11434/v1" },
  { title: "LM Studio", provider: "lmstudio", baseUrl: "http://localhost:1234/v1" },
  { title: "llama.cpp server", provider: "llama-server", baseUrl: "http://localhost:8080/v1" },
  { title: "Another OpenAI-compatible server", provider: "local", baseUrl: "http://localhost:8000/v1" },
] as const;

/**
 * Add an OpenAI-compatible endpoint to pi's models.json, the same file the pi command line reads, in the format pi
 * documents. pi itself has no prompts for this; its documentation has people write the file.
 */
const setUpLocal = (models: Models) =>
  Effect.gen(function* () {
    const w = words();
    const { getAgentDir } = yield* Effect.promise(() => import("@earendil-works/pi-coding-agent"));
    const modelsFile = join(getAgentDir(), "models.json");
    const server = yield* Prompt.run(Prompt.Select({ message: w.whichServer, choices: LOCAL_SERVERS.map((item) => ({ title: item.title, value: item })) }));
    const baseUrl = yield* Prompt.run(Prompt.String({ message: w.baseUrl, default: server.baseUrl }));
    const apiKey = yield* Prompt.run(Prompt.String({ message: w.serverKey, default: "none" }));
    const listed = yield* Effect.promise(() => serverModels(baseUrl, apiKey));
    const modelId =
      listed.length > 0
        ? yield* Prompt.run(Prompt.Select({ message: w.modelId, maxPerPage: 15, choices: listed.map((id) => ({ title: id, value: id })) }))
        : yield* Prompt.run(Prompt.String({ message: w.noModelList(baseUrl) }));
    const contextWindow = yield* Prompt.run(
      Prompt.Int({ message: w.contextWindow, min: 8_192, default: 32_768 } as Prompt.IntOptions),
    );
    const added = yield* Effect.promise(() => addLocalModel(models, { provider: server.provider, baseUrl, apiKey, modelId, contextWindow }));
    const name = `${server.provider}/${modelId}`;
    yield* Console.log(w.addedTo(name, modelsFile));
    // As with a login: better to learn here than on the bot's first wake that the server is not running.
    if (!added) return yield* Effect.fail(userError(w.notFoundIn(name, modelsFile)));
    for (;;) {
      yield* Console.log(w.trying(name));
      const error = yield* tryModel(models, added);
      if (error === undefined) return name;
      yield* Console.log(w.doesNotAnswer(name, error));
      const again = yield* Prompt.run(Prompt.Confirm({ message: w.tryAgain, initial: true, ...confirmWords(w) }));
      if (!again) return yield* Effect.fail(userError(w.staysIn(name, modelsFile)));
    }
  });

/** The labels of a yes-or-no question in the person's language; the keys stay y and n. */
export const confirmWords = (w: Words) => ({ label: { confirm: w.yes, deny: w.no } });

/** The models an OpenAI-compatible server lists, or none when it does not answer within 5 seconds. */
export async function serverModels(baseUrl: string, apiKey: string): Promise<string[]> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5_000) });
    const body = (await response.json()) as { data?: { id: string }[] };
    return (body.data ?? []).map((item) => item.id).filter((id) => typeof id === "string");
  } catch {
    return [];
  }
}

/** Add a model of an OpenAI-compatible server to pi's models.json, and return it as pi now knows it. */
export async function addLocalModel(models: Models, server: { provider: string; baseUrl: string; apiKey: string; modelId: string; contextWindow: number }): Promise<Model<Api> | undefined> {
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const modelsFile = join(getAgentDir(), "models.json");
  const file = existsSync(modelsFile) ? (JSON.parse(readFileSync(modelsFile, "utf8")) as { providers?: Record<string, { models?: { id: string }[] }> }) : {};
  const providers = file.providers ?? {};
  const existing = providers[server.provider]?.models?.filter((model) => model.id !== server.modelId) ?? [];
  providers[server.provider] = {
    baseUrl: server.baseUrl,
    api: "openai-completions",
    apiKey: server.apiKey,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    models: [...existing, { id: server.modelId, contextWindow: server.contextWindow }],
  } as (typeof providers)[string];
  mkdirSync(dirname(modelsFile), { recursive: true });
  writeFileSync(modelsFile, `${JSON.stringify({ ...file, providers }, null, 2)}\n`);
  await models.refresh();
  return models.getModel(server.provider, server.modelId);
}
