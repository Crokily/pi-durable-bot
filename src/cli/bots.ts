import { join } from "node:path";
import { Console, Effect, Exit, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { DEFAULT_JUDGE, DEFAULT_MODEL, readDefinition } from "../bot/definition.ts";
import { createBot as writeBot, firstWake, idFor, makerOf, type NewBot } from "../bot/new-bot.ts";
import { runningGateway } from "../core/home.ts";
import { language } from "../core/language.ts";
import { botDir, botError, control, listBots, userError } from "./control.ts";
import { GATEWAY_START_WAIT_MS, type ServiceManager } from "./service.ts";

export const createBot = (bot: NewBot) =>
  Effect.try({ try: () => writeBot(bot), catch: (error) => userError(error instanceof Error ? error.message : String(error)) });

export const waitForBot = (id: string, service?: ServiceManager) =>
  Effect.gen(function* () {
    for (;;) {
      if (Exit.isSuccess(yield* Effect.exit(control(id, "GET", "/status")))) return;
      const error = botError(id);
      if (error.mark !== undefined) return yield* Effect.fail(userError(`${id} did not start: ${error.reason}`));
      yield* Effect.sleep("1 second");
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: GATEWAY_START_WAIT_MS,
      orElse: () => Effect.fail(userError(service?.whyNothingRuns?.(GATEWAY_START_WAIT_MS / 1000) ?? `${id} did not start within ${GATEWAY_START_WAIT_MS / 1000} seconds; see pots service logs`)),
    }),
  );

const create = Command.make(
  "new",
  {
    name: Argument.String("name").pipe(Argument.withDescription("What people call it.")),
    id: Flag.String("id").pipe(Flag.optional, Flag.withDescription("The folder name. Default: from the name.")),
    model: Flag.String("model").pipe(Flag.withDefault(DEFAULT_MODEL), Flag.withDescription('Any pi model as "provider/modelId".')),
    judge: Flag.String("judge").pipe(Flag.withDefault(DEFAULT_JUDGE), Flag.withDescription('"off" (every message comes to the bot), a classifier "provider/modelId", or "main" (the bot\'s own model judges).')),
    about: Flag.String("about").pipe(Flag.optional, Flag.withDescription("One sentence: what this bot is for.")),
  },
  (input) =>
    Effect.gen(function* () {
      const id = Option.getOrElse(input.id, () => idFor(input.name));
      const about = Option.getOrUndefined(input.about);
      const others = listBots().filter((other) => other !== id);
      const dir = yield* createBot({
        id,
        name: input.name,
        model: input.model,
        judge: input.judge,
        ...(about ? { about } : {}),
        firstWake: firstWake({ id, ...(about ? { about } : {}) }, makerOf("pots bot new"), others, { language: language() }),
      });
      if (runningGateway() !== undefined) yield* waitForBot(id);
      yield* Console.log(dir);
    }),
).pipe(
  Command.withDescription(
    "Create another bot. When the gateway runs, it waits until the gateway has started it. At its first start the bot says hello in its terminal channel and sets itself up, as after pots init.",
  ),
);

const list = Command.make("list", {}, () =>
  Effect.gen(function* () {
    for (const id of listBots()) {
      const file = join(botDir(id), "bot.json");
      let definition: { name?: string; model?: string } = {};
      let invalid = "";
      try {
        definition = readDefinition(file).definition;
      } catch (error) {
        const kept = botError(id);
        const message = String(error instanceof Error ? error.message : error).split("\n")[0]!;
        invalid = `; bot.json is not valid: ${kept.mark !== undefined ? kept.reason : `${(message.startsWith(`${file}: `) ? message.slice(file.length + 2) : message).replace(/\.$/, "")} (${file})`}`;
      }
      const status = yield* control(id, "GET", "/status").pipe(
        Effect.map((result) => ((result as { busy?: boolean }).busy ? "working" : "idle")),
        Effect.orElseSucceed(() => "not running"),
      );
      yield* Console.log(`${id}\t${definition.name ?? ""}\t${definition.model ?? ""}\t${status}${invalid}`);
    }
  }),
).pipe(Command.withDescription("List the bots on this machine."));

export const botCommand = Command.make("bot").pipe(Command.withDescription("Create and list bots."), Command.withSubcommands([create, list]));
