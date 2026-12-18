import { readFileSync } from "node:fs";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Console, Effect, Exit, Layer, Option, Runtime } from "effect";
import { CliError, CliOutput, Command, Flag } from "effect/cli";
import { POTS_HOME, runningGateway } from "../core/home.ts";
import { agentCommands } from "./agent.ts";
import { botCommand } from "./bots.ts";
import { chatCommand } from "./chat.ts";
import { control, listBots, userError } from "./control.ts";
import { initCommand } from "./init.ts";
import { loginCommand } from "./login.ts";
import { mcpCommand } from "./mcp.ts";
import { pageCommand } from "./pages.ts";
import * as ServiceLayer from "./service.ts";
import { traceCommand } from "./trace.ts";
import { updateCommand } from "./update.ts";

// pots: one command for people and for the bots. People set up and run bots (init, chat, service, status); bots and
// their scripts act in their channels (send, react, call, wake, routine, form, context, turn-page, children). Each
// command loads only what it uses: the agent's scripts run pots often, and only pots start needs the gateway and the
// agent.

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

/** Set once the gateway runs in this process: from then on it owns SIGINT and SIGTERM and exits by itself. */
let gatewayRunning = false;

const start = Command.make("start", {}, () =>
  Effect.tryPromise({
    try: async () => {
      gatewayRunning = true;
      const { runGateway } = await import("../main.ts");
      await runGateway();
    },
    catch: (error) => {
      gatewayRunning = false;
      return userError(error instanceof Error ? error.message : String(error));
    },
  }).pipe(Effect.andThen(Effect.never)),
).pipe(Command.withDescription("Run the gateway in this terminal, for every bot. The service runs this too."));

const status = Command.make("status", {}, () =>
  Effect.gen(function* () {
    const service = yield* ServiceLayer.Service;
    const pid = runningGateway();
    yield* Console.log(`home: ${POTS_HOME}`);
    yield* Console.log(`gateway: ${pid === undefined ? "not running" : `running (process ${pid})`}`);
    yield* Console.log(`service: ${service.installed() ? `installed (${service.kind})` : "not installed"}`);
    yield* Console.log(yield* pageServerLine(pid !== undefined));
    type Held = { model: string; all: boolean; since: number; why: string; until?: number; next?: number; checksEnd?: number; unchecked: boolean; passive: boolean; error: string; children: string[] };
    // The models the gateway holds or checks, once each, with every bot's children that stopped for them.
    const held = new Map<string, Held>();
    for (const id of listBots()) {
      const line = yield* control(id, "GET", "/status").pipe(
        Effect.map((result) => {
          const bot = result as {
            name: string;
            model: string;
            busy: boolean;
            children?: number;
            channels: { id: string }[];
            lastError?: { at: number; error: string; over?: number };
            waiting?: { since: number; cause: string; until?: number; next?: number; error: string };
            holds?: Held[];
          };
          for (const hold of bot.holds ?? []) {
            const kept = held.get(hold.model);
            held.set(hold.model, { ...hold, children: [...(kept?.children ?? []), ...hold.children.map((child) => `${id}/${child}`)] });
          }
          const error = bot.lastError
            ? `; last failed run ${new Date(bot.lastError.at).toLocaleString()}${bot.lastError.over === undefined ? "" : ` (a run ended well since, ${new Date(bot.lastError.over).toLocaleString()})`}: ${bot.lastError.error}`
            : "";
          const wait = bot.waiting;
          const waiting = wait
            ? `; waiting for its model since ${new Date(wait.since).toLocaleString()} (${wait.cause})${wait.until === undefined ? "" : `, until ${new Date(wait.until).toLocaleString()} as its provider asked`}, ${wait.next === undefined ? "trying now" : `next try ${new Date(wait.next).toLocaleString()}`}; last error: ${wait.error}`
            : "";
          const children = bot.children ? `, ${bot.children} child${bot.children === 1 ? "" : "ren"} working` : "";
          return `${id}: ${bot.name}, ${bot.model}, ${bot.busy ? "working" : "idle"}${children}, channels ${bot.channels.map((channel) => channel.id).join(", ") || "none"}${waiting}${error}`;
        }),
        Effect.orElseSucceed(() => `${id}: not running`),
      );
      yield* Console.log(line);
    }
    // The models Pots stopped asking: since when and why, when it checks them next, and the children that stopped for them.
    const time = (ms: number) => new Date(ms).toLocaleString();
    for (const hold of held.values()) {
      const checks =
        hold.until !== undefined
          ? `until ${time(hold.until)} as its provider said, one check then`
          : hold.unchecked
            ? `no checks since ${time(hold.checksEnd ?? hold.since)}: a new message, a new child or pots login makes a try`
            : `next check ${hold.next === undefined ? "now" : time(hold.next)}, checks until ${time(hold.checksEnd ?? hold.since)}`;
      const stopped = hold.children.length > 0 ? `; children stopped for it: ${hold.children.join(", ")}` : "";
      const state = hold.passive ? "checked for the children that stopped for it" : "held";
      yield* Console.log(`model ${hold.model}${hold.all ? " and the other models of its provider" : ""}: ${state}, no answer since ${time(hold.since)} (${hold.why}); ${checks}; last error: ${hold.error}${stopped}`);
    }
  }),
).pipe(Command.withDescription("Show the gateway, the service and each bot."));

/** The page server's line: asked of the first bot that answers, since the gateway has no endpoint of its own. */
const pageServerLine = (gatewayRuns: boolean) =>
  Effect.gen(function* () {
    const { describePageServer } = yield* Effect.promise(() => import("../pages/host.ts"));
    const { readSettings } = yield* Effect.promise(() => import("../pages/settings.ts"));
    const kept = yield* Effect.sync(() => {
      try {
        return readSettings().pagePort;
      } catch {
        return undefined;
      }
    });
    if (gatewayRuns) {
      for (const id of listBots()) {
        const status = yield* control(id, "GET", "/page/server").pipe(Effect.option);
        if (Option.isSome(status)) return describePageServer(status.value as Parameters<typeof describePageServer>[0], kept);
      }
    }
    return describePageServer(undefined, kept);
  });

const serviceInstall = Command.make(
  "install",
  { system: Flag.Boolean("system").pipe(Flag.withDefault(false), Flag.withDescription("Linux: a system service (needs sudo) instead of a user service.")) },
  (input) =>
    Effect.gen(function* () {
      const service = yield* ServiceLayer.Service;
      const before = ServiceLayer.beforeRestart();
      yield* service.install(input);
      yield* Console.log(yield* ServiceLayer.restarted(before, `Installed and started (${service.kind})`));
    }),
).pipe(Command.withDescription("Run the gateway in the background, and again at every login. Restarts it when installed, and says what runs once it is up."));

const serviceUninstall = Command.make("uninstall", {}, () =>
  Effect.gen(function* () {
    const service = yield* ServiceLayer.Service;
    yield* service.uninstall();
    yield* Console.log("Stopped and removed. The bots' folders stay in place.");
  }),
).pipe(Command.withDescription("Stop the background gateway and remove the service."));

const serviceRestart = Command.make("restart", {}, () =>
  Effect.gen(function* () {
    const service = yield* ServiceLayer.Service;
    const before = ServiceLayer.beforeRestart();
    yield* service.restart();
    yield* Console.log(yield* ServiceLayer.restarted(before));
  }),
).pipe(
  Command.withDescription("Restart the background gateway, and say what runs once it is up."),
);

const serviceLogs = Command.make(
  "logs",
  {
    lines: Flag.Int("lines").pipe(Flag.withAlias("n"), Flag.withDefault(50)),
    follow: Flag.Boolean("follow").pipe(Flag.withAlias("f"), Flag.withDefault(false)),
  },
  (input) =>
    Effect.gen(function* () {
      const service = yield* ServiceLayer.Service;
      yield* service.logs(input);
    }),
).pipe(Command.withDescription("Show the gateway's output."));

const service = Command.make("service").pipe(
  Command.withDescription("The gateway as a background service."),
  Command.withSubcommands([serviceInstall, serviceUninstall, serviceRestart, serviceLogs]),
);

/** For the help: pots admin is run before this parser, as pots mcp is. */
const admin = Command.make("admin").pipe(
  Command.withDescription("Windows: run a command as administrator, without Windows' prompt each time. pots admin --help shows how."),
);

const pots = Command.make("pots").pipe(
  Command.withDescription("Pots (pi-durable-bot): AI coworkers that live on this computer and work in your chat apps."),
  Command.withSubcommands([initCommand, loginCommand, mcpCommand, chatCommand, start, status, service, updateCommand, botCommand, traceCommand, ...agentCommands, pageCommand, admin]),
);

/**
 * A mistyped command, such as pots bots new: the error and the whole command it most likely means (pots bot new), not
 * the whole help. Other mistakes, and a mistyped command with no close match, get the help and the errors, as before.
 */
const presenter = CliOutput.layerPresenter({
  present: (event) =>
    Effect.gen(function* () {
      // The words after a mistyped command do not fit it, so their errors say nothing more.
      const error = event._tag === "InvalidInvocation" ? event.errors.find((item) => item._tag === "UnknownSubcommand") : undefined;
      if (error?._tag !== "UnknownSubcommand" || error.suggestions.length === 0) return yield* CliOutput.defaultPresenter.present(event);
      const args = process.argv.slice(2);
      const at = args.indexOf(error.subcommand);
      const commands = error.suggestions.map((name) => ["pots", ...args.slice(0, at), name, ...args.slice(at + 1)].map(shellWord).join(" "));
      const formatter = yield* CliOutput.Formatter;
      yield* Console.error(formatter.formatErrors([new CliError.UnknownSubcommand({ ...error, suggestions: at < 0 ? error.suggestions : commands })]));
    }),
});

/** A word as a shell takes it back: as it is when it is plain, else in single quotes. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/**
 * What a command that failed has not shown: an error its code did not expect, such as an exception, or one with no words
 * for people. The CLI shows its own errors (help, a wrong flag) and the ones it has words for (userError); with nothing
 * else, a command that failed would end without a word.
 */
function unshownError(exit: Exit.Exit<unknown, unknown>): string | undefined {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return undefined;
  const error = Cause.squash(exit.cause);
  if (CliError.isCliError(error) || !Runtime.getErrorReported(error)) return undefined;
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/** Resolves once stdout and stderr have written all they were given. On macOS a pipe takes writes asynchronously. */
const written = () => Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));

Command.run(pots, { version }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, ServiceLayer.layer, presenter)),
  NodeRuntime.runMain({
    disableErrorReporting: true,
    // A command that has finished ends the process, also when something it used left a handle open. A browser sign-in
    // in pi leaves the browser's spare connection to pi's callback server open, and pots init --no-chat did not end.
    teardown: (exit) => {
      if (gatewayRunning) return;
      const unshown = unshownError(exit);
      if (unshown !== undefined) process.stderr.write(`pots: ${unshown}\n`);
      Runtime.defaultTeardown(exit, (code) => void written().then(() => process.exit(code === 0 ? Number(process.exitCode ?? 0) : code)));
    },
  }),
);
