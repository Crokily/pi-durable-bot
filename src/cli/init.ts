import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { runningGateway } from "../core/home.ts";
import { findShell } from "../windows/admin.ts";
import { checkJudge, checkModel, confirmWords, setUpModel } from "./ai.ts";
import { firstWake, idFor, makerOf } from "../bot/new-bot.ts";
import { createBot, waitForBot } from "./bots.ts";
import { chatInteractive } from "./chat.ts";
import { gatewayCall, listBots, userError, type GatewayAnswer } from "./control.ts";
import { hasDesktop, openLink, qrCode } from "./page-link.ts";
import { VERSION } from "../core/version.ts";
import { language } from "../core/language.ts";
import { GATEWAY_START_WAIT_MS, Service } from "./service.ts";
import { words } from "./words.ts";

// pots init: the setup page first, served by the gateway, which pots init starts as a background service: opened at
// once in this computer's browser when the person sits at it, else a link for their phone or another computer. There
// they agree, give the bot an AI and a name, and talk with it. In the terminal instead (--terminal, the flags of
// scripts, or when no page is possible): 1 give the bot an AI, 2 name it, then talk to it in this terminal. The rest of
// the setup the bot does with the person: it checks the screen, joins their chat app and sets up who decides on group
// messages, asking only for what it cannot do itself, like signing in. It speaks the language of this computer, as
// pots init does.

const step = (n: number, title: string) => Console.log(`\n${n}  ${title}`);

/** pi runs bash commands; on Windows that is Git Bash, found as pi finds it, or another bash on PATH. */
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

      yield* Console.log(w.intro);
      if (gitBashMissing()) return yield* Effect.fail(userError(w.gitBashMissing));
      // The flags of scripts and AI agents keep the terminal's questions, as does --terminal: the page has no place for
      // --judge or --about. --link alone asks nothing, so it needs no terminal to ask in.
      const scripted = input.yes || Option.isSome(input.name) || Option.isSome(input.model) || Option.isSome(input.judge) || Option.isSome(input.about) || input.noChat;
      /** Why the service could not be installed or started, when the page could not be had for it. */
      let serviceProblem: string | undefined;
      if (!input.terminal && !scripted && (interactive || input.link)) {
        // --no-service installs nothing; a gateway that runs already serves the page.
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
      const name = Option.isSome(input.name) ? input.name.value : yield* ask(Prompt.String({ message: w.whatName, default: "Pots" }), "pass --name");
      const id = idFor(name);
      const judge = Option.isSome(input.judge) ? yield* checkJudge(models, input.judge.value, model) : "off";
      const started = yield* makeAndStart({ id, name, model, judge, about: Option.getOrUndefined(input.about)?.trim(), others, noService: input.noService, serviceProblem, system: input.system });
      if (started) yield* talk(id, name, !input.noChat && interactive);
    }),
).pipe(Command.withDescription("Set up your first bot (or another one) on this computer."));

/** Why there is no setup page; service: the background service could not be installed or started. */
type NoPage = { reason: string; service?: boolean };

/**
 * The setup on the page: the service first, then a link, opened here or printed for another device; then wait and say
 * what happens. True once the page took the setup; false when the person chose the terminal; else why no page is
 * possible: the setup goes on in the terminal, when there is one.
 */
const onPage = (input: { system: boolean; link: boolean; interactive: boolean }) =>
  Effect.gen(function* () {
    const problem = yield* pageGateway(input.system, input.interactive);
    if (problem === "terminal") return false;
    if (problem) return problem;
    const where = input.link ? "remote" : hasDesktop() ? "local" : yield* askWhere();
    if (where === "terminal") return false;
    const made = yield* setupLink(where, input.interactive);
    if (made === "terminal") return false;
    if (typeof made === "string") return { reason: made } satisfies NoPage;
    yield* showLink(made, where === "local");
    yield* Console.log(`\n${words().pageWaiting}`);
    return yield* waitForPage(made.link);
  });

/**
 * The gateway that serves the setup page: the one that runs, else the service, started or installed now. One that this
 * command starts is waited for as long as pots service waits for it, saying at once that it is starting; one that ran
 * and is gone, with no start of this command to wait for, fails soon. Why not, or "terminal".
 */
const pageGateway = (system: boolean, interactive: boolean) =>
  Effect.gen(function* () {
    const w = words();
    const service = yield* Service;
    /**
     * Why the service could not be installed or (re)started, or undefined. Also an error that the service's code did not
     * expect, such as a folder it may not write in: the setup goes on in the terminal, with the reason.
     */
    const startService = (start: Effect.Effect<void, { message: string }>) =>
      start.pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
        Effect.catchDefect((defect) => Effect.succeed(defect instanceof Error ? defect.message : String(defect))),
      );
    /** This command started the service: until it runs, no gateway runs for a while, then one that does not answer yet. */
    let launched = runningGateway() === undefined;
    if (launched) {
      yield* Console.log(w.serviceFirst(service.kind));
      // Windows' prompt for pots admin waits: the person has not agreed yet that the bot gets full control.
      const failed = yield* startService(service.installed() ? service.restart() : service.install({ system, admin: false }));
      if (failed) return { reason: failed, service: true } as NoPage;
    }
    let told = false;
    const tell = Effect.suspend(() => {
      if (told) return Effect.void;
      told = true;
      return Console.log(w.serviceStarting);
    });
    if (launched) yield* tell;
    let since = Date.now();
    let restarted = false;
    for (;;) {
      // Each request ends by the deadline too: a gateway that takes it and does not answer is not waited for longer.
      const left = Math.max(0, since + GATEWAY_START_WAIT_MS - Date.now());
      const answer = Option.getOrElse(yield* gatewayCall("GET", "/setup/address").pipe(Effect.timeoutOption(left)), (): GatewayAnswer => ({ ok: false, why: "starting" }));
      if (answer.ok) return undefined;
      if (answer.why === "refused") return { reason: answer.error };
      if (answer.why === "old" && !restarted) {
        // The service that runs is from before this pots command: it has no setup page until it restarts.
        yield* Console.log(w.oldGateway(VERSION));
        if (!interactive) return { reason: w.restartOld };
        const choice = yield* Prompt.run(Prompt.Select({ message: w.whereSetUp, choices: [{ title: w.restartService, value: "restart" as const }, { title: w.inTerminal, value: "terminal" as const }] }));
        if (choice === "terminal") return "terminal";
        const failed = yield* startService(service.restart());
        if (failed) return { reason: failed, service: true } as NoPage;
        restarted = true;
        launched = true;
        since = Date.now();
        yield* tell;
        continue;
      }
      if (answer.why === "old") return { reason: w.restartOld };
      const waited = Date.now() - since;
      // A gateway that ran when this command began, such as one started in a terminal, and is gone: nothing of this
      // command starts it again, so only a short while for a service that does.
      if (answer.why === "not-running" && !launched && waited > GONE_WAIT_MS) return { reason: w.gatewayGone, service: true } as NoPage;
      if (waited >= GATEWAY_START_WAIT_MS) {
        const seconds = GATEWAY_START_WAIT_MS / 1000;
        return { reason: answer.why === "not-running" ? w.serviceDidNotStart(seconds) : w.serviceDoesNotAnswer(seconds), service: true } as NoPage;
      }
      if (answer.why === "starting") yield* tell;
      yield* Effect.sleep("500 millis");
    }
  });

/** How long pots init waits for a gateway that ran and is gone, when it did not start the service itself. */
const GONE_WAIT_MS = 10_000;

type Where = "local" | "remote" | "lan" | "terminal";

/** One question, where nothing says where the person sits: a browser on their phone or a computer, this network, or here. */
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
}

/**
 * A setup link from the gateway. For another device: the Quick Tunnel's note first, and what happens while it starts;
 * this network on the person's choice when no public address can be had (and only then).
 */
const setupLink = (where: Exclude<Where, "terminal">, interactive: boolean) =>
  Effect.gen(function* () {
    const w = words();
    if (where === "remote") {
      const addresses = yield* gatewayCall("GET", "/setup/address");
      const facts = addresses.ok ? (addresses.result as { via?: string; address?: string; lan?: string }) : {};
      if (facts.via === "quick-tunnel") yield* Console.log(w.tunnelSetupNote);
      if (facts.via === "quick-tunnel" && !facts.address) yield* Console.log(w.tunnelStarting);
      const answer = yield* gatewayCall("POST", "/setup/link", { local: false, language: language() });
      if (answer.ok) return answer.result as MadeLink;
      const error = answer.why === "refused" ? answer.error : answer.why;
      // The reason is printed once: here before the question, else where the setup goes on in the terminal.
      if (!facts.lan || answer.why !== "refused" || answer.code !== "address" || !interactive) return error;
      yield* Console.log(w.linkFailed(error));
      const lan = yield* Prompt.run(Prompt.Confirm({ message: w.useLan, initial: false, ...confirmWords(w) }));
      if (!lan) return "terminal";
      return yield* linkHere(false);
    }
    return yield* linkHere(where === "local");
  });

/** A setup link for this computer's browser, or over the local network. */
const linkHere = (local: boolean) =>
  Effect.gen(function* () {
    const answer = yield* gatewayCall("POST", "/setup/link", { local, lan: !local, language: language() });
    if (answer.ok) return answer.result as MadeLink;
    return answer.why === "refused" ? answer.error : answer.why;
  });

/** The link: opened in this computer's browser, or printed with a QR code for another device, with its note. */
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
  });

/** Say what happens on the page until the bot is made or the link ends. The page does not need this terminal. */
const waitForPage = (link: string) =>
  Effect.gen(function* () {
    const w = words();
    for (let unanswered = 0; ; ) {
      yield* Effect.sleep("2 seconds");
      const answer = yield* gatewayCall("POST", "/setup/state", { link });
      if (!answer.ok) {
        // The gateway said why (the link is gone): that does not pass. A gateway that restarts answers again soon.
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

/** Make the bot's folder, and start it: with the gateway that runs, or the service, installed when it is not. False with --no-service. */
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
    // Without the service: no install now, or not again after it failed a moment ago.
    if (bot.noService || (bot.serviceProblem !== undefined && runningGateway() === undefined)) {
      if (bot.serviceProblem !== undefined) yield* Console.log(`\n${w.noServiceAfter(bot.serviceProblem)}`);
      yield* Console.log(`\n${w.noService(name)}`);
      return false;
    }
    const service = yield* Service;
    if (runningGateway() !== undefined) {
      yield* Console.log(w.gatewayRuns(name));
    } else if (service.installed()) {
      yield* Console.log(w.startingGateway(service.kind));
      yield* service.restart();
    } else {
      yield* Console.log(w.installingService(service.kind));
      yield* service.install({ system: bot.system });
    }
    yield* waitForBot(id);
    return true;
  });

/** What comes next, and the chat in this terminal when there is one to talk in. */
const talk = (id: string, name: string, chat: boolean) =>
  Effect.gen(function* () {
    const w = words();
    yield* Console.log(`\n${chat ? w.setupLeft(name) : w.running(name)}`);
    if (chat) {
      yield* Console.log(w.leave);
      yield* chatInteractive(id);
    }
  });
