import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Api, AuthEvent, AuthInteraction, AuthPrompt, AuthType, Model, Models } from "@earendil-works/pi-ai";
import { type Context, Console, Effect, Redacted, Terminal } from "effect";
import { Prompt } from "effect/cli";
import { ADD_AGY, AGY, addLocalModel, aiChoices, LOCAL_SERVERS, localProblem, serverModels } from "../agent/ai-choices.ts";
import { runningGateway } from "../core/home.ts";
import { noConnection, setProxyCommand, shownProxy } from "../core/proxy.ts";
import { userError } from "./control.ts";
import { type Words, words } from "./words.ts";

type Choice = { ready: string; signedIn: boolean } | { subscription: string } | "more" | "keyOrLocal" | "done";

type Outcome = { model: string } | { judges: string[] } | { failed: string };

export const setUpModel = (models: Models) =>
  Effect.gen(function* () {
    const w = words();
    for (;;) {
      const choice = yield* chooseAI(models, true, w.whichAI);
      if (choice === "done") continue;
      const outcome = yield* setUp(models, choice);
      if ("model" in outcome) return outcome.model;
      yield* Console.log(`\n${"judges" in outcome ? w.judgeOnly(outcome.judges.join(", ")) : outcome.failed}\n`);
    }
  });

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

const signInTo = (models: Models, chosen: string, way: AuthType) =>
  Effect.gen(function* () {
    const w = words();
    let providerId = chosen;
    if (providerId === ADD_AGY) {
      const { addExtension, PI_AGY } = yield* Effect.promise(piModels);
      yield* Console.log(w.addingAgy(PI_AGY.source));
      const added = yield* Effect.tryPromise({ try: () => addExtension(models, PI_AGY.source), catch: (error) => userError(`pi-agy could not be added: ${error instanceof Error ? error.message : String(error)}`) });
      if (!added.includes(PI_AGY.provider)) return { failed: w.agyNoProvider(PI_AGY.provider) } satisfies Outcome;
      yield* Console.log(runningGateway() === undefined ? w.added : w.addedRunning);
      providerId = PI_AGY.provider;
    }
    const error = yield* tryLogin(models, providerId, way);
    if (error !== undefined) return { failed: w.signInFailed(error) } satisfies Outcome;
    const unread = (error: unknown) => userError(w.modelsUnread(way === "api_key", shownProblem(error instanceof Error ? error.message : String(error))));
    const chat = yield* Effect.tryPromise({ try: () => models.getAvailable(providerId), catch: unread });
    if (chat.length > 0) return { model: yield* chooseModel(models, chat, yield* Effect.promise(async () => (await piModels()).piDefaultModel(providerId))) } satisfies Outcome;
    const judges = (yield* Effect.tryPromise({ try: () => models.getAvailableOfType("classifier", providerId), catch: unread })).map((model) => `${model.provider}/${model.id}`);
    if (judges.length === 0) return { failed: w.nothingForLogin } satisfies Outcome;
    yield* Console.log(w.trying(judges[0]!));
    const judgeError = yield* tryJudge(models, judges[0]!);
    return (judgeError === undefined ? { judges } : { failed: w.judgeFailed(judges[0]!, judgeError) }) satisfies Outcome;
  });

const attempt = <R>(setUp: Effect.Effect<Outcome, Terminal.QuitError | ReturnType<typeof userError>, R>) =>
  setUp.pipe(
    Effect.catchTags({
      QuitError: () => Effect.succeed<Outcome>({ failed: words().cancelled }),
      UserError: (error) => Effect.succeed<Outcome>({ failed: error.message }),
    }),
  );

export const usable = (models: Models) =>
  Effect.tryPromise({
    try: async () => ({
      /*
       * pi's ModelRuntime.getAvailable() with no provider returns the list of its last refresh that was not overtaken:
       * https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L361
       * https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L508-L509
       */
      models: (await models.getAvailableOfType("chat")).map((model) => `${model.provider}/${model.id}`),
      judges: (await models.getAvailableOfType("classifier")).map((model) => `${model.provider}/${model.id}`),
    }),
    catch: (error) => userError(`Pots could not read the models that pi can use: ${shownProblem(error instanceof Error ? error.message : String(error))}`),
  });

export const checkModel = (models: Models, model: string) =>
  Effect.gen(function* () {
    const slash = model.indexOf("/");
    if (slash <= 0) return yield* Effect.fail(userError(`--model must be "provider/modelId", for example anthropic/claude-opus-5-6`));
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

const piModels = () => import("../agent/models.ts");

const shownProblem = (error: string, url?: string) => (noConnection(error, url) ? words().noConnection(shownProxy(), setProxyCommand()) : error);

const tryModel = (models: Models, model: Model<Api>) =>
  Effect.promise(async () => {
    const problem = await (await piModels()).modelProblem(models, model);
    return problem === undefined ? undefined : shownProblem(problem, model.baseUrl);
  });

const tryLogin = (models: Models, providerId: string, type: AuthType) =>
  Effect.gen(function* () {
    const terminal = yield* Effect.context<Prompt.Environment>();
    const pi = yield* Effect.promise(piModels);
    const deviceId = yield* Effect.promise(() => pi.piDeviceId());
    const { CredentialSynchronizationError } = yield* Effect.promise(() => import("@earendil-works/pi-coding-agent"));
    const interaction =
      type === "api_key"
        ? pi.tryingKeys(models, providerId, terminalInteraction(terminal), yield* Effect.promise(() => pi.piDefaultModel(providerId).catch(() => undefined)), (model) => console.log(words().trying(model)))
        : terminalInteraction(terminal);
    const error = yield* Effect.promise(() =>
      models.login(providerId, type, interaction, { getDeviceId: () => deviceId }).then(
        () => undefined,
        (error: unknown) => (error instanceof CredentialSynchronizationError ? undefined : error),
      ),
    );
    if (error === undefined) {
      yield* Console.log(words().signInDone);
      /*
       * After a login pi refreshes the provider's models with allowNetwork: false:
       * https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L880-L881
       * https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L615
       */
      yield* Effect.promise(() => models.refresh({ providers: [providerId] }).catch(() => undefined));
      return undefined;
    }
    if (Terminal.isQuitError(error)) return yield* Effect.fail(error);
    if (error instanceof pi.KeyRefused) return words().providerRefusedKey;
    return shownProblem(error instanceof Error ? error.message : String(error));
  });

export const checkJudge = (models: Models, judge: string, mainModel: string) =>
  Effect.gen(function* () {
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

const tryJudge = (models: Models, judge: string, mainModel = "") => Effect.promise(async () => (await piModels()).judgeProblem(models, judge, mainModel));

/**
 * Each effect Terminal switches raw mode off 10 ms after its own last key reader is done:
 * https://github.com/Effect-TS/effect/blob/effect@4.2.1/packages/platform/node-shared/src/NodeTerminal.ts#L101-L104
 */
const terminalInteraction = (terminal: Context.Context<Prompt.Environment>): AuthInteraction => ({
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
      /*
       * pi's key login saves the key as typed, even empty, and an empty stored key does not resolve:
       * https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/helpers.ts#L12-L22
       */
      return Prompt.Password({
        message: prompt.message,
        validate: (value) => (value.trim() === "" ? Effect.fail(words().emptyKey) : Effect.succeed(value)),
      }).pipe(Prompt.map(Redacted.value));
    default:
      return Prompt.String({ message: prompt.message });
  }
}

/**
 * xdg-open reads $BROWSER as a list of commands split by ":":
 * https://gitlab.freedesktop.org/xdg/xdg-utils/-/blob/v1.2.1/scripts/xdg-open.in#L428-455
 */
export function openBrowser(url: string): void {
  const { commands, own } = browserCommands(url);
  openWithFirst(commands, own ? (reason) => console.error(words().browserFailed(process.env.BROWSER!.trim(), reason)) : () => {});
}

export interface Launch {
  command: string;
  args: string[];
  verbatim?: boolean;
  missing?: string;
}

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
 * On Windows Node starts a .bat or .cmd file only through cmd.exe:
 * https://nodejs.org/docs/latest-v24.x/api/child_process.html#spawning-bat-and-cmd-files-on-windows
 */
function launch(command: string, args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Launch {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) return { command, args };
  const found = findProgram(command, env);
  if (found === undefined) return { command, args, missing: command };
  return throughCmd([found, ...args].map(quoted).join(" "), env);
}

/**
 * cmd /s strips only the first and last quotes of the command, and & and | in double quotes are plain text:
 * https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/cmd
 */
function throughCmd(line: string, env: NodeJS.ProcessEnv): Launch {
  return { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

const quoted = (word: string) => `"${word}"`;

/** cmd.exe looks in the current folder before PATH: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/path */
function findProgram(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (/[\\/]/.test(command)) return existsSync(command) ? command : undefined;
  const folders = [process.cwd(), ...(env.PATH ?? env.Path ?? "").split(";").filter(Boolean)];
  return folders.map((folder) => join(folder, command)).find((path) => existsSync(path));
}

/**
 * Node's spawn emits 'error' later for EACCES, EAGAIN, EMFILE, ENFILE and ENOENT, and throws any other error at once:
 * https://github.com/nodejs/node/blob/v24.22.1/lib/internal/child_process.js#L449-L487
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

const setUpLocal = (models: Models) =>
  Effect.gen(function* () {
    const w = words();
    const { getAgentDir } = yield* Effect.promise(() => import("@earendil-works/pi-coding-agent"));
    const modelsFile = join(getAgentDir(), "models.json");
    const server = yield* Prompt.run(Prompt.Select({ message: w.whichServer, choices: LOCAL_SERVERS.map((item) => ({ title: item.title, value: item })) }));
    const baseUrl = yield* Prompt.run(Prompt.String({ message: w.baseUrl, default: server.baseUrl }));
    const problem = localProblem({ baseUrl });
    if (problem) return yield* Effect.fail(userError(problem));
    const apiKey = yield* Prompt.run(Prompt.Password({ message: w.serverKey }).pipe(Prompt.map((key) => Redacted.value(key) || "none")));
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

export const confirmWords = (w: Words) => ({ label: { confirm: w.yes, deny: w.no } });
