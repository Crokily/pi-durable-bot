import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import { POTS_HOME } from "../core/home.ts";
import { VERSION } from "../core/version.ts";
import { userError } from "./control.ts";
import * as ServiceLayer from "./service.ts";

// pots update: the same as running the one-line install again, without downloading Node.js again or running pots init.
// Pots detects how it was installed, checks npm for the newest pi-durable-bot, installs it in place, and restarts
// the installed service. An install it cannot update via npm, or one where npm fails, falls back to the official
// installer (scripts/install.sh --no-init or scripts/install.ps1 with POTS_NO_INIT=1).

const DEFAULT_PACKAGE = "pi-durable-bot";
const INSTALL_SH = "https://pots.sh/install.sh";
const INSTALL_PS1 = "https://pots.sh/install.ps1";
/** pots update --check exits with 2 when a newer version is available (0 = up to date, 1 = error). */
export const UPDATE_AVAILABLE = 2;

/** How Pots is installed on this machine. */
export type Layout = "managed" | "global" | "other" | "source";

export interface ExecResult {
  readonly status: number | null;
  readonly stdout: string;
}

/** Runs a command. show: stream output directly to the terminal (stdout may be empty). */
type Exec = (command: string, args: readonly string[], options?: { show?: boolean }) => ExecResult;

export interface UpdateEnv {
  readonly platform: NodeJS.Platform;
  /** ~/.pots, or $POTS_HOME. */
  readonly home: string;
  /** The folder of this package: containing package.json and dist/. */
  readonly root: string;
  /** The currently running version. */
  readonly version: string;
  /** The node executable running this command. */
  readonly node: string;
  /** PATH environment value, used to detect shims or missing bin dirs. */
  readonly pathEnv?: string;
  /** Package name or spec (defaults to $POTS_PACKAGE or pi-durable-bot). */
  readonly packageName?: string;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
  readonly exec: Exec;
  readonly say: (line: string) => void;
  /** Installed service kind ("launchd", "systemd", "systemd --user", "Task Scheduler"), or undefined if not installed. */
  readonly serviceKind: () => string | undefined;
}

/** A failure the user can act on. */
class UpdateFailure extends Error {}

/** The x.y.z of a version, ignoring pre-release/build metadata; undefined if invalid. */
function numbers(version: string): number[] | undefined {
  const found = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : undefined;
}

/** Whether version a is newer than b. Non-semver strings count as not newer. */
export function isNewer(a: string, b: string): boolean {
  const x = numbers(a);
  const y = numbers(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

const pathOf = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);

function cmdQuote(arg: string): string {
  return /[\s"&|<>^()%]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

/** Spawn command runner. Batch files (.cmd/.bat) on Windows run via cmd shell with quoted arguments. */
const spawnExec: Exec = (command, args, options = {}) => {
  const shell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
  const result = spawnSync(shell ? cmdQuote(command) : command, shell ? args.map(cmdQuote) : [...args], {
    encoding: "utf8",
    shell,
    stdio: options.show ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
};

const defaultReal = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Compare two paths cleanly, resolving symlinks and ignoring case on Windows. */
function same(env: UpdateEnv, a: string, b: string): boolean {
  const rp = env.realpath ?? defaultReal;
  const key = (path: string) => (env.platform === "win32" ? rp(path).toLowerCase() : rp(path));
  return key(a) === key(b);
}

const managedPrefix = (env: UpdateEnv) => pathOf(env.platform).join(env.home, "node");
const managedModules = (env: UpdateEnv) => {
  const p = pathOf(env.platform);
  return env.platform === "win32" ? p.join(managedPrefix(env), "node_modules") : p.join(managedPrefix(env), "lib", "node_modules");
};

/** Locate the npm CLI corresponding to this install layout. */
export function npmOf(env: UpdateEnv, layout: Layout): string {
  const p = pathOf(env.platform);
  const win = env.platform === "win32";
  const exists = env.exists ?? existsSync;
  if (layout === "managed") return p.join(managedPrefix(env), win ? "npm.cmd" : "bin/npm");
  const name = win ? "npm.cmd" : "npm";
  const pathDirs = (env.pathEnv ?? "").split(win ? ";" : ":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = p.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  const beside = p.join(p.dirname(env.node), name);
  return exists(beside) ? beside : name;
}

export function detectLayout(env: UpdateEnv): Layout {
  const p = pathOf(env.platform);
  const parent = p.dirname(env.root);
  if (p.basename(parent) !== "node_modules") return "source";
  if (same(env, parent, managedModules(env))) return "managed";
  const global = env.exec(npmOf(env, "global"), ["root", "--global"]);
  return global.status === 0 && same(env, global.stdout.trim(), parent) ? "global" : "other";
}

const describeLayout = (env: UpdateEnv, layout: Layout) => {
  if (layout === "managed") return `the Node.js and Pots in ${managedPrefix(env)}, from the one-line install`;
  if (layout === "global") return "npm's global install";
  if (layout === "source") return `a source checkout in ${env.root}`;
  return `an install in ${pathOf(env.platform).dirname(env.root)}, outside npm's global folder`;
};

function warnWindowsShims(env: UpdateEnv, layout: Layout): void {
  if (env.platform !== "win32") return;
  const exists = env.exists ?? existsSync;
  const binDir = win32.join(env.home, "bin");
  const pathDirs = (env.pathEnv ?? "").split(";").filter(Boolean);
  if (layout === "managed" && pathDirs.length > 0 && !pathDirs.some((dir) => same(env, dir, binDir))) {
    env.say(`Note: ${binDir} is not on PATH; add it so pots runs from any terminal.`);
  }
  const targetDir = layout === "managed" ? binDir : win32.dirname(win32.dirname(env.root));
  for (const dir of pathDirs) {
    if (same(env, dir, targetDir)) break;
    const hit = ["pots.cmd", "pots.ps1", "pots.exe", "pots"].map((name) => win32.join(dir, name)).find((file) => exists(file));
    if (hit) {
      env.say(`Note: ${hit} comes before ${targetDir} on PATH, so running pots may invoke that copy.`);
      break;
    }
  }
}

function installer(env: UpdateEnv, pkg: string): ExecResult {
  if (env.platform === "win32") {
    const pkgEnv = pkg !== DEFAULT_PACKAGE ? `$env:POTS_PACKAGE = '${pkg.replaceAll("'", "''")}'; ` : "";
    const command = `${pkgEnv}$env:POTS_NO_INIT = '1'; irm ${INSTALL_PS1} | iex`;
    return env.exec("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command], { show: true });
  }
  if (env.platform !== "darwin" && env.platform !== "linux") {
    throw new UpdateFailure(`automatic fallback install script is not supported on ${env.platform}; update manually with: npm install --global ${pkg}@latest`);
  }
  // Download the full script before running so a truncated download executes nothing.
  const pkgEnv = pkg !== DEFAULT_PACKAGE ? `POTS_PACKAGE="$2" ` : "";
  const command = `script=$(curl -fsSL "$1") && [ -n "$script" ] && printf '%s\\n' "$script" | ${pkgEnv}POTS_NO_INIT=1 sh -s -- --no-init`;
  return env.exec("sh", ["-c", command, "pots-update", INSTALL_SH, ...(pkg !== DEFAULT_PACKAGE ? [pkg] : [])], { show: true });
}

function resolvedPotsCommand(env: UpdateEnv): string {
  const p = pathOf(env.platform);
  const exists = env.exists ?? existsSync;
  const binCmd = p.join(env.home, "bin", env.platform === "win32" ? "pots.cmd" : "pots");
  return exists(binCmd) ? binCmd : env.platform === "win32" ? "pots.cmd" : "pots";
}

function viaInstaller(env: UpdateEnv, pkg: string, why: string, expectedLatest?: string): void {
  const scriptUrl = env.platform === "win32" ? INSTALL_PS1 : INSTALL_SH;
  env.say(`${why}; updating with the official installer (${scriptUrl}, without pots init).`);
  const result = installer(env, pkg);
  if (result.status !== 0 || /Pots install:/i.test(result.stdout)) {
    throw new UpdateFailure(
      env.platform === "win32"
        ? `the installer did not finish; run it yourself in PowerShell: irm ${INSTALL_PS1} | iex`
        : `the installer did not finish; run it yourself: curl -fsSL ${INSTALL_SH} | sh`,
    );
  }
  const potsCmd = resolvedPotsCommand(env);
  const versionOut = env.exec(potsCmd, ["--version"]);
  const version = versionOut.status === 0 ? versionOut.stdout.trim() : "";
  if (expectedLatest && (!version || !version.includes(expectedLatest))) {
    throw new UpdateFailure(`the official installer finished, but ${potsCmd} --version reports ${version || "no version"} instead of ${expectedLatest}`);
  }
  const kind = env.serviceKind();
  if (kind !== undefined) {
    // install.sh and install.ps1 restart the service only when bots already exist; ensure a botless service also updates/restarts.
    const bots = env.exec(potsCmd, ["bot", "list"]);
    if (bots.status === 0 && bots.stdout.trim() === "") {
      const args = kind === "systemd" ? ["service", "install", "--system"] : ["service", "install"];
      if (env.exec(potsCmd, args, { show: true }).status !== 0) {
        throw new UpdateFailure("Pots is updated, but its service did not start again; see pots service logs");
      }
    }
  }
  env.say(`Updated with the official installer${version ? `: pots --version says ${version}` : ""}.`);
}

/** Ends with Pots updated to the newest version, or explains why not. Returns what it did. */
export function runUpdate(env: UpdateEnv, options: { check: boolean }): "current" | "available" | "updated" {
  const pkg = env.packageName ?? DEFAULT_PACKAGE;
  const layout = detectLayout(env);
  env.say(`Pots ${env.version}, installed as ${describeLayout(env, layout)}.`);
  if (layout === "source" && !options.check) {
    throw new UpdateFailure(`this Pots runs from a source checkout (${env.root}); update it with git pull and npm install there`);
  }
  const npm = npmOf(env, layout);

  const asked = env.exec(npm, ["view", pkg, "version", "--loglevel=error"]);
  const latest = asked.stdout.trim();
  if (asked.status !== 0 || numbers(latest) === undefined) {
    if (options.check) {
      throw new UpdateFailure(`could not ask npm for the newest ${pkg} (${npm} view ${pkg} version); is the network up?`);
    }
    viaInstaller(env, pkg, `npm did not tell the newest ${pkg}`);
    return "updated";
  }
  if (!isNewer(latest, env.version)) {
    env.say(`Pots ${env.version} is the newest version (npm has ${latest}). Nothing to update.`);
    return "current";
  }
  if (options.check) {
    env.say(`Pots ${latest} is out; this is ${env.version}. Run pots update to install it.`);
    return "available";
  }

  env.say(`Updating Pots ${env.version} to ${latest}.`);
  if (layout === "other") {
    viaInstaller(env, pkg, "Pots is not where npm's global folder would install it", latest);
    return "updated";
  }

  const p = pathOf(env.platform);
  const entry = p.join(env.root, "dist", "cli", "pots.js");
  const prefix = layout === "managed" ? ["--prefix", managedPrefix(env)] : [];
  const installed = env.exec(npm, ["install", "--global", ...prefix, "--no-audit", "--no-fund", "--loglevel=error", `${pkg}@${latest}`], { show: true });
  const now = installed.status === 0 ? env.exec(env.node, [entry, "--version"]) : undefined;
  if (!now || now.status !== 0 || !now.stdout.includes(latest)) {
    viaInstaller(env, pkg, installed.status === 0 ? `the installed Pots does not say ${latest}` : "npm could not install it", latest);
    return "updated";
  }
  env.say(`Updated Pots ${env.version} to ${latest} (${now.stdout.trim()}).`);
  warnWindowsShims(env, layout);

  if (env.serviceKind() === undefined) {
    env.say("No service is installed, so nothing was restarted. A gateway running in a terminal keeps the old version until you stop it and run pots start again; pots service install runs Pots in the background.");
    return "updated";
  }
  if (env.exec(env.node, [entry, "service", "restart"], { show: true }).status !== 0) {
    throw new UpdateFailure("Pots is updated, but its service did not start again; see pots service logs");
  }
  return "updated";
}

export const updateCommand = Command.make(
  "update",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Only look for a newer version and change nothing: ends with 2 when there is one, 0 when not."),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const service = yield* ServiceLayer.Service;
      const outcome = yield* Effect.try({
        try: () =>
          runUpdate(
            {
              platform: process.platform,
              home: POTS_HOME,
              root: resolve(fileURLToPath(new URL("../../", import.meta.url))),
              version: VERSION,
              node: process.execPath,
              pathEnv: process.env.PATH,
              packageName: process.env.POTS_PACKAGE?.trim() || undefined,
              exec: spawnExec,
              say: (line) => process.stdout.write(`${line}\n`),
              serviceKind: () => (service.installed() ? service.kind : undefined),
            },
            input,
          ),
        catch: (error) => userError(error instanceof Error ? error.message : String(error)),
      });
      if (outcome === "available") process.exitCode = UPDATE_AVAILABLE;
    }),
).pipe(Command.withDescription("Update Pots to the newest version and restart its service. --check only looks."));
