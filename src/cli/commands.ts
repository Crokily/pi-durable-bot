import { readFileSync } from "node:fs";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Console, Effect, Exit, Layer, Option, Runtime } from "effect";
import { CliError, CliOutput, Command, Flag } from "effect/cli";
import { keepDoNotTrack } from "../core/count.ts";
import { POTS_HOME, runningGateway } from "../core/home.ts";
import { readSettings, SETTINGS_FILE } from "../pages/settings.ts";
import { describePageServer, type PageServerStatus } from "../pages/status.ts";
import { agentCommands } from "./agent.ts";
import { botCommand } from "./bots.ts";
import { chatCommand } from "./chat.ts";
import { botError, control, gatewayCall, listBots, userError } from "./control.ts";
import { initCommand } from "./init.ts";
import { loginCommand } from "./login.ts";
import { sayIfNodeMisreads } from "./misread-folder.ts";
import { pageCommand } from "./pages.ts";
import * as ServiceLayer from "./service.ts";
import { traceCommand } from "./trace.ts";
import { updateCommand } from "./update.ts";
import { words } from "./words.ts";

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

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
    const askBots = Effect.forEach(listBots(), (id) => Effect.map(Effect.exit(control(id, "GET", "/status")), (status) => ({ id, status })));
    const found = runningGateway();
    const askedFirst = found === undefined ? yield* askBots : undefined;
    const pid = found ?? runningGateway();
    yield* Console.log(`home: ${POTS_HOME}`);
    yield* Console.log(`gateway: ${pid === undefined ? "not running" : `running (process ${pid})`}`);
    yield* Console.log(`service: ${service.installed() ? `installed (${service.kind})` : "not installed"}`);
    if (service.installed() && service.startsAtSignIn && !(yield* service.startsAtSignIn)) yield* Console.log(words().notAtSignIn);
    yield* ServiceLayer.sayIfItStopsAtLogout;
    yield* Console.log(yield* pageServerLine(pid !== undefined));
    if (pid !== undefined) {
      const answer = yield* gatewayCall("GET", "/version").pipe(Effect.timeoutOption(2_000));
      if (Option.isSome(answer) && answer.value.ok) {
        const { version, available } = answer.value.result as { version: string; available?: string };
        if (available) yield* Console.log(`Pots ${version} is running. Update available: ${available}`);
      }
    }
    type Held = { model: string; all: boolean; since: number; why: string; until?: number; next?: number; checksEnd?: number; unchecked: boolean; passive: boolean; error: string; children: string[] };
    const held = new Map<string, Held>();
    for (const { id, status } of askedFirst ?? (yield* askBots)) {
      const line = yield* status.pipe(
        Effect.map((result) => {
          const bot = result as {
            name: string;
            model: string;
            fallback?: { primary: string; why: string; since: number };
            busy: boolean;
            children?: number;
            channels: { id: string; down?: { since: number; reason?: string } }[];
            lastError?: { at: number; error: string; over?: number };
            waiting?: { since: number; cause: string; until?: number; next?: number; error: string };
            holds?: Held[];
            failure?: string;
            definitionError?: string;
          };
          for (const hold of bot.holds ?? []) {
            const kept = held.get(hold.model);
            held.set(hold.model, { ...hold, children: [...(kept?.children ?? []), ...hold.children.map((child) => `${id}/${child}`)] });
          }
          const error = bot.lastError
            ? `; last failed run ${new Date(bot.lastError.at).toLocaleString()}${bot.lastError.over === undefined ? "" : ` (a run ended well since, ${new Date(bot.lastError.over).toLocaleString()})`}: ${bot.lastError.error}`
            : "";
          const failure = bot.failure === undefined ? "" : `; cannot work (${bot.failure}), and starts again by itself once its bot.sqlite can be written and its disk has 8 MB of room`;
          const wait = bot.waiting;
          const waiting = wait
            ? `; waiting for its model since ${new Date(wait.since).toLocaleString()} (${wait.cause})${wait.until === undefined ? "" : `, until ${new Date(wait.until).toLocaleString()} as its provider asked`}, ${wait.next === undefined ? "trying now" : `next try ${new Date(wait.next).toLocaleString()}`}; last error: ${wait.error}`
            : "";
          const definition = bot.definitionError === undefined ? "" : `; bot.json has an error, so it keeps its last good settings: ${bot.definitionError}`;
          const children = bot.children ? `, ${bot.children} child${bot.children === 1 ? "" : "ren"} working` : "";
          const channels = bot.channels.map(({ id: channel, down }) => {
            if (!down) return channel;
            const since = new Date(down.since).toLocaleString();
            return `${channel} (${down.reason === undefined ? `connecting since ${since}` : `disconnected since ${since}: ${down.reason}`})`;
          });
          const model = bot.fallback ? `${bot.model} (fallback for ${bot.fallback.primary}: ${bot.fallback.why})` : bot.model;
          return `${id}: ${bot.name}, ${model}, ${bot.busy ? "working" : "idle"}${children}, channels ${channels.join(", ") || "none"}${definition}${failure}${waiting}${error}`;
        }),
        Effect.orElseSucceed(() => {
          const why = pid === undefined ? "" : botError(id).reason;
          return `${id}: not running${why ? `: ${why}` : ""}`;
        }),
      );
      yield* Console.log(line);
    }
    const time = (ms: number) => new Date(ms).toLocaleString();
    for (const hold of held.values()) {
      const checks =
        hold.until !== undefined
          ? `until ${time(hold.until)} as its provider said, one check then; a new message or a new child makes a try before it`
          : hold.unchecked
            ? `no checks since ${time(hold.checksEnd ?? hold.since)}: a new message, a new child or pots login makes a try`
            : `next check ${hold.next === undefined ? "now" : time(hold.next)}, checks until ${time(hold.checksEnd ?? hold.since)}`;
      const stopped = hold.children.length > 0 ? `; children stopped for it: ${hold.children.join(", ")}` : "";
      const state = !hold.passive ? "held" : hold.children.length > 0 ? "checked for the children that stopped for it" : "checked for a bot that is on a fallback for it";
      yield* Console.log(`model ${hold.model}${hold.all ? " and the other models of its provider" : ""}: ${state}, no answer since ${time(hold.since)} (${hold.why}); ${checks}; last error: ${hold.error}${stopped}`);
    }
  }),
).pipe(Command.withDescription("Show the gateway, the service and each bot."));

const pageServerLine = (gatewayRuns: boolean) =>
  Effect.gen(function* () {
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
        if (Option.isSome(status)) return describePageServer(status.value as PageServerStatus, kept);
      }
    }
    return describePageServer(undefined, kept);
  });

const serviceInstall = Command.make(
  "install",
  { system: Flag.Boolean("system").pipe(Flag.withDefault(false), Flag.withDescription("Linux: a system service (needs sudo) instead of a user service.")) },
  (input) =>
    Effect.gen(function* () {
      yield* sayIfNodeMisreads;
      if (yield* ServiceLayer.outsideTheGateway(["service", "install", ...(input.system ? ["--system"] : [])])) return;
      const service = yield* ServiceLayer.Service;
      const before = ServiceLayer.beforeRestart(service);
      yield* service.install(input);
      yield* Console.log(yield* ServiceLayer.restarted(before, `Installed and started (${service.kind})`));
      yield* ServiceLayer.sayIfItStopsAtLogout;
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
    yield* sayIfNodeMisreads;
    if (yield* ServiceLayer.outsideTheGateway(["service", "restart"])) return;
    const service = yield* ServiceLayer.Service;
    const before = ServiceLayer.beforeRestart(service);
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

const mcp = Command.make("mcp").pipe(
  Command.withDescription("Add, remove and list MCP servers, and sign in to them, as pi mcp does. pots mcp --help shows how."),
);

const admin = Command.make("admin").pipe(
  Command.withDescription("Windows: run a command as administrator, without Windows' prompt each time. pots admin --help shows how."),
);

const pots = Command.make("pots").pipe(
  Command.withDescription("Pots (pi-durable-bot): AI coworkers that live on this computer and work in your chat apps."),
  Command.withSubcommands([initCommand, loginCommand, mcp, chatCommand, start, status, service, updateCommand, botCommand, traceCommand, ...agentCommands, pageCommand, admin]),
);

const presenter = CliOutput.layerPresenter({
  present: (event) =>
    Effect.gen(function* () {
      const error = event._tag === "InvalidInvocation" ? event.errors.find((item) => item._tag === "UnknownSubcommand") : undefined;
      if (error?._tag !== "UnknownSubcommand" || error.suggestions.length === 0) return yield* CliOutput.defaultPresenter.present(event);
      const args = process.argv.slice(2);
      const at = args.indexOf(error.subcommand);
      const commands = error.suggestions.map((name) => ["pots", ...args.slice(0, at), name, ...args.slice(at + 1)].map(shellWord).join(" "));
      const formatter = yield* CliOutput.Formatter;
      yield* Console.error(formatter.formatErrors([new CliError.UnknownSubcommand({ ...error, suggestions: at < 0 ? error.suggestions : commands })]));
    }),
});

function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

function unshownError(exit: Exit.Exit<unknown, unknown>): string | undefined {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return undefined;
  const error = Cause.squash(exit.cause);
  if (CliError.isCliError(error) || !Runtime.getErrorReported(error)) return undefined;
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * Node writes to a pipe asynchronously on POSIX, and process.exit() can drop a write that is not done:
 * https://nodejs.org/docs/latest-v24.x/api/process.html#a-note-on-process-io
 */
const written = () => Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));

try {
  keepDoNotTrack(SETTINGS_FILE);
} catch (error) {
  process.stderr.write(`pots: DO_NOT_TRACK is set, but "count": false could not be written in ${SETTINGS_FILE}: ${error instanceof Error ? error.message : String(error)}\n`);
}

Command.run(pots, { version }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, ServiceLayer.layer, presenter)),
  NodeRuntime.runMain({
    disableErrorReporting: true,
    teardown: (exit) => {
      if (gatewayRunning) return;
      const unshown = unshownError(exit);
      if (unshown !== undefined) process.stderr.write(`pots: ${unshown}\n`);
      Runtime.defaultTeardown(exit, (code) => void written().then(() => process.exit(code)));
    },
  }),
);
