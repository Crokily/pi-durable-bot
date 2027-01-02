import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { COUNT_ABOUT, countSetting, lastCountDay } from "../core/count.ts";
import { POTS_HOME, runningGateway } from "../core/home.ts";
import { SETTINGS_FILE } from "../pages/settings.ts";
import { findShell } from "../windows/admin.ts";
import { checkJudge, checkModel, confirmWords, setUpModel } from "./ai.ts";
import { firstWake, idFor, makerOf, nameProblem } from "../bot/new-bot.ts";
import { createBot, waitForBot } from "./bots.ts";
import { chatInteractive } from "./chat.ts";
import { gatewayCall, listBots, userError, type GatewayAnswer } from "./control.ts";
import { hasDesktop, offerLan, onceDownloaded, openLink, qrCode } from "./page-link.ts";
import { VERSION } from "../core/version.ts";
import { language } from "../core/language.ts";
import { failIfNodeMisreads } from "./misread-folder.ts";
import { lingerCommand, lingers } from "../core/linger.ts";
import { GATEWAY_START_WAIT_MS, sayIfItStopsAtLogout, sayIfOnlyNow, Service, takeProxy } from "./service.ts";
import { words } from "./words.ts";

const named = (name: string) => {
  const problem = nameProblem(name.trim());
  return problem ? Effect.fail(problem) : Effect.succeed(name);
};

const step = (n: number, title: string) => Console.log(`\n${n}  ${title}`);

function gitBashMissing(): boolean {
  if (process.platform !== "win32") return false;
  try {
    findShell();
    return false;
  } catch {
    return !(process.env.PATH ?? "").split(";").some((dir) => existsSync(join(dir, "bash.exe")));
  }
}

export const initCommand = Command.make(
  "init",
  {
    name: Flag.String("name").pipe(Flag.optional, Flag.withDescription("The bot's name. Asked when not given.")),
    model: Flag.String("model").pipe(Flag.optional, Flag.withDescription('The model as "provider/modelId". Asked when not given.')),
    judge: Flag.String("judge").pipe(
      Flag.optional,
      Flag.withDescription(
        'Who decides whether a group message that does not mention the bot wakes it: "off" (the bot itself), "main" (its own model) or a judge model "provider/modelId", such as opencode/jev-1.13-free. Default: "off", and the bot sets it up with the person when it joins their chat app.',
      ),
    ),
    about: Flag.String("about").pipe(Flag.optional, Flag.withDescription("One sentence: what the bot is for. Not asked: the bot learns it from the person.")),
    yes: Flag.Boolean("yes").pipe(Flag.withDefault(false), Flag.withDescription("Accept that the bot gets full control of this computer.")),
    noService: Flag.Boolean("no-service").pipe(Flag.withDefault(false), Flag.withDescription("Do not install the background service; run pots start yourself.")),
    noChat: Flag.Boolean("no-chat").pipe(Flag.withDefault(false), Flag.withDescription("Do not open the chat at the end.")),
    system: Flag.Boolean("system").pipe(Flag.withDefault(false), Flag.withDescription("Linux: install a system service (needs sudo) instead of a user service.")),
    terminal: Flag.Boolean("terminal").pipe(Flag.withDefault(false), Flag.withDescription("Set up here in the terminal, not on the setup page.")),
    link: Flag.Boolean("link").pipe(Flag.withDefault(false), Flag.withDescription("Give a link to the setup page for your phone or another computer, without asking.")),
  },
  (input) =>
    Effect.gen(function* () {
      const w = words();
      const interactive = process.stdin.isTTY === true;
      const ask = <A>(prompt: Prompt.Prompt<A>, missing: string) => (interactive ? Prompt.run(prompt) : Effect.fail(userError(`${missing} (no terminal to ask in)`)));
      const user = userInfo().username;
      if (Option.isSome(input.name)) yield* named(input.name.value).pipe(Effect.mapError(userError));

      yield* Console.log(w.intro);
      if (countSetting(SETTINGS_FILE).on && lastCountDay(POTS_HOME) === undefined) yield* Console.log(w.countNotice(COUNT_ABOUT, SETTINGS_FILE));
      yield* failIfNodeMisreads;
      if (gitBashMissing()) return yield* Effect.fail(userError(w.gitBashMissing));
      yield* takeProxy(interactive && !input.yes && !input.link);
      const service = yield* Service;
      if (input.system && !input.noService && service.kind === "systemd --user" && (service.installed() || runningGateway() !== undefined)) yield* Console.log(w.systemIgnored);
      const scripted = input.yes || Option.isSome(input.name) || Option.isSome(input.model) || Option.isSome(input.judge) || Option.isSome(input.about) || input.noChat;
      let serviceProblem: string | undefined;
      if (!input.terminal && !scripted && (interactive || input.link)) {
        const page = input.noService && runningGateway() === undefined ? { reason: w.noServicePage } : yield* onPage({ ...input, interactive });
        if (page === true) return;
        if (page !== false) {
          if (!interactive) return yield* Effect.fail(userError(page.reason));
          yield* Console.log(w.noPage(page.reason));
          if (page.service) serviceProblem = page.reason;
        }
      }
      if (!input.yes) {
        const accepted = yield* ask(Prompt.Confirm({ message: w.permission(user), initial: false, ...confirmWords(w) }), "pass --yes to accept that the bot gets full control of this computer");
        if (!accepted) return;
      }
      const others = listBots();
      if (others.length > 0) yield* Console.log(w.otherBots(others));

      yield* step(1, w.stepAI);
      const given = Option.getOrUndefined(input.model);
      if (given === undefined && !interactive) return yield* Effect.fail(userError("pass --model"));
      const models = yield* Effect.promise(async () => (await import("../agent/models.ts")).openModels());
      const model = given === undefined ? yield* setUpModel(models) : yield* checkModel(models, given);

      yield* step(2, w.stepName);
      const name = Option.isSome(input.name) ? input.name.value : yield* ask(Prompt.String({ message: w.whatName, default: "Pots", validate: named }), "pass --name");
      const id = idFor(name);
      const judge = Option.isSome(input.judge) ? yield* checkJudge(models, input.judge.value, model) : "off";
      const started = yield* makeAndStart({ id, name, model, judge, about: Option.getOrUndefined(input.about)?.trim(), others, noService: input.noService, serviceProblem, system: input.system });
      if (started) yield* talk(id, name, !input.noChat && interactive);
    }),
).pipe(Command.withDescription("Set up your first bot (or another one) on this computer."));

type NoPage = { reason: string; service?: boolean };

const onPage = (input: { system: boolean; link: boolean; interactive: boolean }) =>
  Effect.gen(function* () {
    const problem = yield* pageGateway(input.system, input.interactive);
    if (problem === "terminal") return false;
    if (problem) return problem;
    const where = input.link ? "remote" : hasDesktop() ? "local" : yield* askWhere();
    if (where === "terminal") return false;
    const made = yield* setupLink(where);
    if (made === "terminal") return false;
    if (typeof made === "string") return { reason: made } satisfies NoPage;
    yield* showLink(made, where === "local");
    const w = words();
    const command = lingerCommand();
    yield* Console.log(`\n${command === undefined ? w.pageWaiting : `${w.pageWaitingOpen}\n${w.stopsAtLogout(command)}`}`);
    return yield* waitForPage(made.link, command !== undefined);
  });

const pageGateway = (system: boolean, interactive: boolean) =>
  Effect.gen(function* () {
    const w = words();
    const service = yield* Service;
    const startService = (start: Effect.Effect<void, { message: string }>) =>
      start.pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
        Effect.catchDefect((defect) => Effect.succeed(defect instanceof Error ? defect.message : String(defect))),
      );
    let startedService = runningGateway() === undefined;
    if (startedService) {
      yield* Console.log(w.serviceFirst(service.kind));
      const failed = yield* startService(service.installed() ? service.restart() : service.install({ system, admin: false }));
      if (failed) return { reason: failed, service: true } as NoPage;
    }
    let told = false;
    const tell = Effect.suspend(() => {
      if (told) return Effect.void;
      told = true;
      return Console.log(w.serviceStarting);
    });
    if (startedService) yield* tell;
    let since = Date.now();
    let restarted = false;
    for (;;) {
      const left = Math.max(0, since + GATEWAY_START_WAIT_MS - Date.now());
      const answer = Option.getOrElse(yield* gatewayCall("GET", "/setup/address").pipe(Effect.timeoutOption(left)), (): GatewayAnswer => ({ ok: false, why: "starting" }));
      if (answer.ok) {
        yield* sayIfOnlyNow(service);
        return undefined;
      }
      if (answer.why === "refused") return { reason: answer.error };
      if (answer.why === "old" && !restarted) {
        yield* Console.log(w.oldGateway(VERSION));
        if (!interactive) return { reason: w.restartOld };
        const choice = yield* Prompt.run(Prompt.Select({ message: w.whereSetUp, choices: [{ title: w.restartService, value: "restart" as const }, { title: w.inTerminal, value: "terminal" as const }] }));
        if (choice === "terminal") return "terminal";
        const failed = yield* startService(service.restart());
        if (failed) return { reason: failed, service: true } as NoPage;
        restarted = true;
        startedService = true;
        since = Date.now();
        yield* tell;
        continue;
      }
      if (answer.why === "old") return { reason: w.restartOld };
      const waited = Date.now() - since;
      if (answer.why === "not-running" && !startedService && waited > GONE_WAIT_MS) return { reason: w.gatewayGone, service: true } as NoPage;
      if (waited >= GATEWAY_START_WAIT_MS) {
        const seconds = GATEWAY_START_WAIT_MS / 1000;
        return { reason: answer.why === "not-running" ? (service.whyNothingRuns?.(seconds) ?? w.serviceDidNotStart(seconds)) : w.serviceDoesNotAnswer(seconds), service: true } as NoPage;
      }
      if (answer.why === "starting") yield* tell;
      yield* Effect.sleep("500 millis");
    }
  });

const GONE_WAIT_MS = 10_000;

type Where = "local" | "remote" | "lan" | "terminal";

const askWhere = () =>
  Effect.gen(function* () {
    const w = words();
    const addresses = yield* gatewayCall("GET", "/setup/address");
    const lan = addresses.ok && typeof (addresses.result as { lan?: unknown }).lan === "string";
    return yield* Prompt.run(
      Prompt.Select<Where>({
        message: w.whereSetUp,
        choices: [{ title: w.inBrowser, value: "remote" }, ...(lan ? [{ title: w.onLan, value: "lan" as const }] : []), { title: w.inTerminal, value: "terminal" }],
      }),
    );
  });

interface MadeLink {
  link: string;
  url: string;
  via: string;
  unconfirmed?: true;
}

const setupLink = (where: Exclude<Where, "terminal">) =>
  Effect.gen(function* () {
    const w = words();
    if (where === "remote") {
      const addresses = yield* gatewayCall("GET", "/setup/address");
      const facts = addresses.ok ? (addresses.result as { via?: string; address?: string; lan?: string }) : {};
      if (facts.via === "quick-tunnel") yield* Console.log(w.tunnelSetupNote);
      if (facts.via === "quick-tunnel" && !facts.address) yield* Console.log(w.tunnelStarting);
      const answer = yield* onceDownloaded(gatewayCall("POST", "/setup/link", { local: false, language: language() }));
      if (answer.ok) return answer.result as MadeLink;
      const error = answer.why === "refused" ? answer.error : answer.why;
      if (answer.why !== "refused" || answer.code !== "address") return error;
      const lan = yield* offerLan(facts.lan, error);
      if (lan === undefined) return error;
      if (!lan) return "terminal";
      return yield* linkHere(false);
    }
    return yield* linkHere(where === "local");
  });

const linkHere = (local: boolean) =>
  Effect.gen(function* () {
    const answer = yield* gatewayCall("POST", "/setup/link", { local, lan: !local, language: language() });
    if (answer.ok) return answer.result as MadeLink;
    return answer.why === "refused" ? answer.error : answer.why;
  });

const showLink = (made: MadeLink, local: boolean) =>
  Effect.gen(function* () {
    const w = words();
    if (local) {
      openLink(made.url);
      yield* Console.log(`${w.openingPage}\n${w.ifNotOpened(made.url)}`);
      return;
    }
    yield* Console.log(`\n${w.openOnDevice}\n  ${made.url}\n`);
    yield* Console.log(yield* Effect.promise(() => qrCode(made.url)));
    if (made.via === "lan") yield* Console.log(w.lanNote);
    if (made.unconfirmed) yield* Console.log(w.unconfirmedNote);
  });

const waitForPage = (link: string, stopsAtLogout: boolean) =>
  Effect.gen(function* () {
    const w = words();
    for (let unanswered = 0; ; ) {
      yield* Effect.sleep("2 seconds");
      if (stopsAtLogout && lingers()) {
        stopsAtLogout = false;
        yield* Console.log(w.staysOn);
      }
      const answer = yield* gatewayCall("POST", "/setup/state", { link });
      if (!answer.ok) {
        if (answer.why === "refused" || answer.why === "old" || ++unanswered > 30) {
          yield* Console.log(w.pageLost(answer.why === "refused" ? answer.error : answer.why));
          return true;
        }
        continue;
      }
      unanswered = 0;
      const state = answer.result as { state: string; bot?: { id: string; name: string } };
      if (state.state === "made" && state.bot) {
        yield* Console.log(w.pageMade(state.bot.name));
        return true;
      }
      if (state.state !== "open" && state.state !== "started") {
        yield* Console.log(w.pageEnded);
        return true;
      }
    }
  });

const makeAndStart = (bot: { id: string; name: string; model: string; judge: string; about?: string; others: readonly string[]; noService: boolean; serviceProblem?: string | undefined; system: boolean }) =>
  Effect.gen(function* () {
    const w = words();
    const { id, name, about } = bot;
    const dir = yield* createBot({
      id,
      name,
      model: bot.model,
      judge: bot.judge,
      ...(about ? { about } : {}),
      firstWake: firstWake({ id, ...(about ? { about } : {}) }, makerOf("pots init"), bot.others, { language: language() }),
    });
    yield* Console.log(w.created(dir));
    if (bot.noService || (bot.serviceProblem !== undefined && runningGateway() === undefined)) {
      if (bot.serviceProblem !== undefined) yield* Console.log(`\n${w.noServiceAfter}`);
      yield* Console.log(`\n${w.noService(name)}`);
      return false;
    }
    const service = yield* Service;
    const ran = runningGateway() !== undefined;
    if (ran) {
      yield* Console.log(w.gatewayRuns(name));
    } else if (service.installed()) {
      yield* Console.log(w.startingGateway(service.kind));
      yield* service.restart();
    } else {
      yield* Console.log(w.installingService(service.kind));
      yield* service.install({ system: bot.system });
    }
    yield* waitForBot(id, service);
    if (!ran) yield* sayIfOnlyNow(service);
    return true;
  });

const talk = (id: string, name: string, chat: boolean) =>
  Effect.gen(function* () {
    const w = words();
    yield* Console.log(`\n${chat ? w.setupLeft(name) : w.running(name)}`);
    yield* sayIfItStopsAtLogout;
    if (chat) {
      yield* Console.log(w.leave);
      yield* chatInteractive(id);
    }
  });
