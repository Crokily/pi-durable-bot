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
import { listBots, userError } from "./control.ts";
import { language } from "../core/language.ts";
import { Service } from "./service.ts";
import { words } from "./words.ts";

// pots init: 1 give the bot an AI, 2 name it, then talk to it in this terminal. The rest of the setup the bot does
// with the person: it checks the screen, joins their chat app and sets up who decides on group messages, asking only
// for what it cannot do itself, like signing in. It speaks the language of this computer, as pots init does.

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
  },
  (input) =>
    Effect.gen(function* () {
      const w = words();
      const interactive = process.stdin.isTTY === true;
      const ask = <A>(prompt: Prompt.Prompt<A>, missing: string) => (interactive ? Prompt.run(prompt) : Effect.fail(userError(`${missing} (no terminal to ask in)`)));
      const user = userInfo().username;

      yield* Console.log(w.intro);
      if (gitBashMissing()) return yield* Effect.fail(userError(w.gitBashMissing));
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
      const started = yield* makeAndStart({ id, name, model, judge, about: Option.getOrUndefined(input.about)?.trim(), others, noService: input.noService, system: input.system });
      if (started) yield* talk(id, name, !input.noChat && interactive);
    }),
).pipe(Command.withDescription("Set up your first bot (or another one) on this computer."));

/** Make the bot's folder, and start it: with the gateway that runs, or the service, installed when it is not. False with --no-service. */
const makeAndStart = (bot: { id: string; name: string; model: string; judge: string; about?: string; others: readonly string[]; noService: boolean; system: boolean }) =>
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
    if (bot.noService) {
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
