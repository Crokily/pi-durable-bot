import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Api, AuthEvent, AuthInteraction, AuthPrompt, AuthType, Model, Models } from "@earendil-works/pi-ai";
import { type Context, Console, Effect, Redacted, Terminal } from "effect";
import { Prompt } from "effect/cli";
import { ADD_AGY, AGY, addLocalModel, aiChoices, LOCAL_SERVERS, localProblem, serverModels } from "../agent/ai-choices.ts";
import { runningGateway } from "../core/home.ts";
import { userError } from "./control.ts";
import { type Words, words } from "./words.ts";

// Step 1 of pots init, and pots login: give the bot an AI. Logins, keys and endpoints are pi's own (~/.pi/agent, or
// PI_CODING_AGENT_DIR), so the pi command line and every bot on this machine share them.

/** What a person chose in the first list: an AI that is ready, a subscription, the other subscriptions, a key or a server, or Done. */
type Choice = { ready: string; signedIn: boolean } | { subscription: string } | "more" | "keyOrLocal" | "done";

/** What one way of getting an AI gave: a model to think with, the judges of a provider that has only judges, or why it failed. */
type Outcome = { model: string } | { judges: string[] } | { failed: string };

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

/**
 * The first list: for pots init, the providers pi can use already, marked, then the subscriptions most people pay for,
 * the others, and a key or a local server; for pots login, the same without the ready ones, and Done.
 */
const chooseAI = (models: Models, offerReady: boolean, message: string) =>
  Effect.gen(function* () {
    const w = words();
    const offered = yield* Effect.promise(() => aiChoices(models, w, offerReady));
    const choices: { title: string; value: Choice; description?: string }[] = [
      ...offered.ready.map((item) => ({ title: item.signedIn ? w.signedIn(item.name) : w.setUp(item.name), value: { ready: item.id, signedIn: item.signedIn } })),
      ...offered.subscriptions.map((item) => ({ title: item.name, value: { subscription: item.id === ADD_AGY ? AGY : item.id }, ...(item.detail ? { description: item.detail } : {}) })),
      { title: w.more, value: "more" },
      { title: w.keyOrLocal, value: "keyOrLocal" },
    ];
    if (!offerReady) choices.push({ title: w.done, value: "done", description: w.doneAbout });
    return yield* Prompt.run(Prompt.Select<Choice>({ message, maxPerPage: 15, choices }));
  });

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
            choices: more.map((item) => ({ title: item.name, value: item.id, ...(item.detail ? { description: item.detail } : {}) })),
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
      const provider = yield* Prompt.run(Prompt.Select({ message: w.whichProvider, maxPerPage: 15, choices: apiKey.map((item) => ({ title: item.name, value: item.id })) }));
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

/** The models and judges pi can use on this computer: those whose provider has a login, a key or a local server. */
export const usable = (models: Models) =>
  Effect.promise(async () => ({
    // Not getAvailable(), which can answer from an older list (aiChoices says why).
    models: (await models.getAvailableOfType("chat")).map((model) => `${model.provider}/${model.id}`),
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
    const pi = yield* Effect.promise(piModels);
    const deviceId = yield* Effect.promise(() => pi.piDeviceId());
    // A typed API key is tried before pi gets it: one the provider refuses is never saved.
    const interaction =
      type === "api_key"
        ? pi.tryingKeys(models, providerId, terminalInteraction(terminal), yield* Effect.promise(() => pi.piDefaultModel(providerId).catch(() => undefined)), (model) => console.log(words().trying(model)))
        : terminalInteraction(terminal);
    const error = yield* Effect.promise(() =>
      models.login(providerId, type, interaction, { getDeviceId: () => deviceId }).then(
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
    if (error instanceof pi.KeyRefused) return words().providerRefusedKey;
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
 * as xdg-open does, a list of commands, which can have arguments, split by ":"; on Windows as one program. When none of
 * the commands in $BROWSER starts, it says why; the caller prints the link in any case.
 */
export function openBrowser(url: string): void {
  const { commands, own } = browserCommands(url);
  openWithFirst(commands, own ? (reason) => console.error(words().browserFailed(process.env.BROWSER!.trim(), reason)) : () => {});
}

/**
 * How a command is started: the program, its arguments, and whether Windows gets them as they are. missing: the program
 * that was looked for and not found, so nothing is started.
 */
export interface Launch {
  command: string;
  args: string[];
  verbatim?: boolean;
  missing?: string;
}

/** The commands that open the URL, the first that starts wins; own: they are the person's, from $BROWSER. */
export function browserCommands(url: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { commands: Launch[]; own: boolean } {
  const browser = env.BROWSER?.trim() ?? "";
  const listed =
    platform === "darwin"
      ? browser.split(":").map((entry) => entry.trim().split(/\s+/)).filter(([command]) => command)
      : platform === "win32" && browser ? [[browser]] : [];
  if (listed.length > 0) return { commands: listed.map(([command, ...args]) => launch(command!, [...args, url], env, platform)), own: true };
  if (platform === "win32") return { commands: [throughCmd(`start "" ${quoted(url)}`, env)], own: false };
  return { commands: [{ command: platform === "darwin" ? "open" : "xdg-open", args: [url] }], own: false };
}

/**
 * Node starts a .cmd or .bat file on Windows only through cmd.exe, which starts even when the file is not there and says
 * so only on its own screen: so the file is looked for first, where cmd.exe looks for it.
 */
function launch(command: string, args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Launch {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) return { command, args };
  const found = findProgram(command, env);
  if (found === undefined) return { command, args, missing: command };
  return throughCmd([found, ...args].map(quoted).join(" "), env);
}

/**
 * A command line for cmd.exe, given to it as it is: with /s it takes off only the outer quotes, and & and | inside a
 * word in double quotes stay part of the word.
 */
function throughCmd(line: string, env: NodeJS.ProcessEnv): Launch {
  return { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

const quoted = (word: string) => `"${word}"`;

/** A program as cmd.exe finds it: a path as it is, a bare name in the current folder and then in PATH. */
function findProgram(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (/[\\/]/.test(command)) return existsSync(command) ? command : undefined;
  const folders = [process.cwd(), ...(env.PATH ?? env.Path ?? "").split(";").filter(Boolean)];
  return folders.map((folder) => join(folder, command)).find((path) => existsSync(path));
}

/**
 * Run the first of the commands that starts. Node refuses some at once, by throwing, and says of others later that they
 * did not start: both go on to the next one, as one whose program is missing does, and failed gets the last reason.
 */
export function openWithFirst(commands: readonly Launch[], failed: (reason: string) => void): void {
  const [first, ...rest] = commands;
  if (!first) return;
  const next = (error: unknown) => (rest.length > 0 ? openWithFirst(rest, failed) : failed(error instanceof Error ? error.message : String(error)));
  if (first.missing !== undefined) return next(new Error(`${first.missing} was not found`));
  try {
    spawn(first.command, first.args, { stdio: "ignore", detached: true, ...(first.verbatim ? { windowsVerbatimArguments: true } : {}) })
      .on("error", next)
      .unref();
  } catch (error) {
    next(error);
  }
}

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
    const problem = localProblem({ baseUrl });
    if (problem) return yield* Effect.fail(userError(problem));
    const apiKey = yield* Prompt.run(Prompt.String({ message: w.serverKey, default: "none" }));
    const listed = yield* Effect.promise(() => serverModels(baseUrl, apiKey));
    if (!listed.ok && listed.code === "unauthorized") return yield* Effect.fail(userError(w.keyRefused(baseUrl)));
    const modelId = listed.ok
      ? yield* Prompt.run(Prompt.Select({ message: w.modelId, maxPerPage: 15, choices: listed.models.map((id) => ({ title: id, value: id })) }))
      : yield* Prompt.run(Prompt.String({ message: w.noModelList(baseUrl) }));
    const contextWindow = yield* Prompt.run(
      Prompt.Int({ message: w.contextWindow, min: 8_192, default: 32_768 } as Prompt.IntOptions),
    );
    const { provider, model: added } = yield* Effect.tryPromise({
      try: () => addLocalModel(models, { provider: server.provider, baseUrl, apiKey, modelId, contextWindow }),
      catch: (error) => userError(error instanceof Error ? error.message : String(error)),
    });
    const name = `${provider}/${modelId}`;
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
