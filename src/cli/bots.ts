import { join } from "node:path";
import { Console, Effect, Option, Schedule } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { DEFAULT_JUDGE, DEFAULT_MODEL, readDefinition } from "../bot/definition.ts";
import { createBot as writeBot, firstWake, idFor, makerOf, type NewBot } from "../bot/new-bot.ts";
import { runningGateway } from "../core/home.ts";
import { language } from "../core/language.ts";
import { botDir, botError, control, listBots, userError } from "./control.ts";
import { GATEWAY_START_WAIT_MS } from "./service.ts";

// Bot folders: create one, list them. The running gateway starts a new folder within a few seconds.

/** A new bot's folder, as pots init and pots bot new write it; a wrong or taken ID is the person's error. */
export const createBot = (bot: NewBot) =>
  Effect.try({ try: () => writeBot(bot), catch: (error) => userError(error instanceof Error ? error.message : String(error)) });

/**
 * Wait until the new bot answers on its control endpoint, as long as a gateway the service starts may take: a request
 * that is under way then ends too.
 */
export const waitForBot = (id: string) =>
  control(id, "GET", "/status").pipe(
    Effect.retry({ schedule: Schedule.spaced("1 second") }),
    Effect.timeout(GATEWAY_START_WAIT_MS),
    Effect.mapError(() => userError(`${id} did not start within ${GATEWAY_START_WAIT_MS / 1000} seconds; see pots service logs`)),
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
      // So that pots chat --bot <id> right after finds it running.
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
      // A bot.json that is not valid, read and checked as the gateway does: the bot is listed with why, as the gateway,
      // which keeps it out, says in bot.json.error.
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
