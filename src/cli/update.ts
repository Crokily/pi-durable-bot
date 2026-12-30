import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Effect, Option, Schedule } from "effect";
import { Argument, Command } from "effect/cli";
import { POTS_HOME, runningGateway } from "../core/home.ts";
import { distTagOf, isNewer, SEMVER } from "../core/release.ts";
import { removeDeadStages, stageIn } from "../core/stage.ts";
import { PACKAGE_NAME, VERSION, WINDOWS_INSTALL_LINE } from "../core/version.ts";
import { gatewayCall, userError } from "./control.ts";
import * as ServiceLayer from "./service.ts";

const windows = process.platform === "win32";
const INSTALL_LINE = windows ? WINDOWS_INSTALL_LINE : "curl -fsSL https://pots.sh/install.sh | sh";
const CHANNELS = { next: "next", stable: "latest" } as const;
const isChannel = (word: string): word is keyof typeof CHANNELS => Object.hasOwn(CHANNELS, word);

type Run = (args: readonly string[], show?: boolean) => { ok: boolean; out: string };

export interface Installed {
  readonly root: string;
  readonly version: string;
  readonly npm: Run;
  readonly pots: Run;
  readonly place: Run;
  readonly service: () => boolean;
}

const run =
  (command: string, ...first: string[]): Run =>
  (rest, show = false) => {
    const args = [...first, ...rest];
    // https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows
    const shell = windows && command.endsWith(".cmd");
    const path = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const child = spawnSync(shell ? (process.env.ComSpec ?? "cmd.exe") : command, shell ? ["/d", "/s", "/c", `"${[command, ...args].map((word) => `"${word}"`).join(" ")}"`] : args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: shell,
      env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false", [path]: `${dirname(process.execPath)}${delimiter}${process.env[path] ?? ""}` },
      stdio: ["ignore", show ? "inherit" : "pipe", "inherit"],
    });
    return { ok: child.status === 0, out: (child.stdout ?? "").trim() };
  };

function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function npmPrefix({ root, npm }: Installed): string | undefined {
  const modules = dirname(real(root));
  const own = join(POTS_HOME, "node", ...(windows ? [] : ["lib"]), "node_modules");
  if (real(own) !== modules && real(npm(["root", "--global"]).out) !== modules) return undefined;
  return windows ? dirname(modules) : dirname(dirname(modules));
}

const gatewayVersion = gatewayCall("GET", "/version").pipe(
  Effect.repeat({ until: (answer) => answer.ok || answer.why !== "starting", schedule: Schedule.spaced("250 millis") }),
  Effect.timeoutOption("15 seconds"),
  Effect.map((answer) => (Option.isSome(answer) && answer.value.ok ? (answer.value.result as { version: string }).version : undefined)),
);

export const update = (installed: Installed, asked?: string) =>
  Effect.gen(function* () {
    const { root, version, npm, pots, place, service } = installed;
    if (asked !== undefined && !SEMVER.test(asked) && !isChannel(asked)) return yield* Effect.fail(userError(`"${asked}" is not a version such as ${version}, next or stable`));
    const prefix = npmPrefix(installed);
    if (prefix === undefined) return yield* Effect.fail(userError(`this Pots (${root}) is not in npm's global folder. Update it with what installed it, then run pots service install.`));

    const tag = asked === undefined ? distTagOf(version) : isChannel(asked) ? CHANNELS[asked] : undefined;
    const newest = tag ? npm(["view", `${PACKAGE_NAME}@${tag}`, "version", "--prefer-online", "--loglevel=error"]).out : asked!;
    if (!SEMVER.test(newest)) return yield* Effect.fail(userError("npm did not say which version is the newest. Nothing was changed."));
    const target = asked === undefined ? (isNewer(newest, version) ? newest : version) : newest;
    if (asked === "stable" && isNewer(version, target)) yield* Console.log(`Pots ${target}, the stable version, is older than ${version}: what came after it is left out.`);

    if (target !== version) {
      yield* Console.log(`Updating Pots ${version} to ${target} in ${prefix}…`);
      yield* Effect.promise(() => removeDeadStages(dirname(root)));
      const stage = stageIn(dirname(root));
      const globalConfig = npm(["config", "get", "globalconfig", "--prefix", prefix]).out;
      // npm downloads at most 15 packages at once, but reads all that its cache has into memory at once: https://github.com/npm/cli/blob/v11.19.1/workspaces/arborist/lib/arborist/reify.js#L1268-L1303
      const { ok } = npm(["install", "--global", "--prefix", stage, "--globalconfig", globalConfig, "--cache", join(stage, "cache"), "--no-audit", "--no-fund", "--loglevel=error", `${PACKAGE_NAME}@${target}`], true);
      const now = () => pots(["--version"]).out.replace(/^pots v/, "");
      const meanwhile = now();
      const moved = SEMVER.test(meanwhile) && distTagOf(meanwhile) !== distTagOf(version);
      if (ok && meanwhile !== target && (asked || (!isNewer(meanwhile, target) && !moved))) place([stage], true);
      else rmSync(stage, { recursive: true, force: true });
      const left = now();
      if (left !== target) {
        const what = left ? `Pots ${left} is installed.` : `The Pots in ${root} does not run now. To repair it, run the install line: ${INSTALL_LINE}`;
        return yield* Effect.fail(userError(`Pots ${target} was not installed, and the gateway was not restarted. ${what}`));
      }
      if (distTagOf(target) !== distTagOf(version)) yield* Console.log(`From now on, pots update installs the newest ${distTagOf(target) === "next" ? "experimental build" : "stable version"}.`);
    }

    if ((yield* gatewayVersion) === target) return yield* Console.log(`Pots ${target} is installed and running${asked ? "" : ", and it is the newest version"}.`);
    yield* Console.log(`Pots ${target} is installed.`);
    if (!service()) {
      const pid = runningGateway();
      return yield* Console.log(pid === undefined ? "No gateway of this user runs, so nothing was restarted." : `The gateway (process ${pid}) is not a service of this user, so it was not restarted. Restart it to run Pots ${target}.`);
    }
    if (!pots(["service", "restart"], true).ok) return yield* Effect.fail(userError(`Pots ${target} is installed, but the service did not restart. Fix what it says above, then run pots update${asked ? ` ${asked}` : ""} again.`));
    const running = yield* gatewayVersion;
    if (running !== target)
      return yield* Effect.fail(userError(`Pots ${target} is installed, but the gateway ${running ? `runs Pots ${running}. pots service install makes the service run this Pots.` : "does not say which version it runs. See pots status."}`));
    yield* Console.log(`The gateway runs Pots ${target}.`);
  });

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const npm = join(dirname(process.execPath), windows ? "npm.cmd" : "npm");

export const updateCommand = Command.make(
  "update",
  {
    version: Argument.String("version").pipe(
      Argument.optional,
      Argument.withDescription("Install this version instead of the newest one on npm; next: move to the experimental builds; stable: move back."),
    ),
  },
  ({ version }) =>
    Effect.flatMap(ServiceLayer.Service, ({ installed }) =>
      update(
        {
          root,
          version: VERSION,
          npm: run(existsSync(npm) ? npm : windows ? "npm.cmd" : "npm"),
          pots: run(process.execPath, join(root, "dist", "cli", "pots.js")),
          place: run(process.execPath, fileURLToPath(new URL("./place.js", import.meta.url))),
          service: installed,
        },
        Option.getOrUndefined(version)?.replace(/^v/, ""),
      ),
    ),
).pipe(Command.withDescription("Update Pots with npm to the newest version, or the one you name, and restart its service."));
