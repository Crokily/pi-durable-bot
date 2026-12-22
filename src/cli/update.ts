import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { delimiter, posix, resolve, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";
import { POTS_HOME, runningGateway } from "../core/home.ts";
import { isNewer } from "../core/release.ts";
import { PACKAGE_NAME, VERSION } from "../core/version.ts";
import { gatewayCall, type GatewayAnswer, userError } from "./control.ts";
import * as ServiceLayer from "./service.ts";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const GATEWAY_VERSION_WAIT_MS = 15_000;

export type InstallInfo =
  | { readonly kind: "npm"; readonly layout: "managed" | "global"; readonly prefix: string; readonly npm: string; readonly node: string }
  | { readonly kind: "source" }
  | { readonly kind: "pnpm"; readonly global: true }
  | { readonly kind: "pnpm"; readonly global: false; readonly dir: string }
  | { readonly kind: "bun"; readonly global: true }
  | { readonly kind: "bun"; readonly global: false; readonly dir: string }
  | { readonly kind: "yarn"; readonly global: true }
  | { readonly kind: "yarn"; readonly global: false; readonly dir: string }
  | { readonly kind: "volta" }
  | { readonly kind: "local"; readonly dir: string };

export interface ExecResult {
  readonly status: number | null;
  readonly stdout: string;
}

type Exec = (command: string, args: readonly string[], options?: { show?: boolean; nodeDir?: string }) => ExecResult;

export type GatewayVersionResult = { readonly ok: true; readonly version: string } | { readonly ok: false; readonly reason: string };

export interface UpdateEnv {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly root: string;
  readonly version: string;
  readonly node: string;
  readonly bun?: boolean;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
  readonly writable?: (path: string) => boolean;
  readonly exec: Exec;
  readonly say: (line: string) => void;
  readonly serviceInstalled: () => boolean;
  readonly runningGateway: () => number | undefined;
  readonly gatewayVersion: () => Promise<GatewayVersionResult>;
}

class UpdateFailure extends Error {}

const pathOf = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);

const cmdArg = (word: string) => `"${word.replaceAll('"', '\\"')}"`;

// https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows
const spawnExec: Exec = (command, args, options = {}) => {
  const bat = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
  const exe = bat ? process.env.ComSpec || "cmd.exe" : command;
  const argv = bat ? ["/d", "/s", "/c", `"${[command, ...args].map(cmdArg).join(" ")}"`] : [...args];
  const result = spawnSync(exe, argv, {
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: bat,
    env: envWithNode(options.nodeDir),
    stdio: options.show ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
};

function shellQuote(arg: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return /[\s"&|<>^()%]/.test(arg) ? cmdArg(arg) : arg;
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

function envWithNode(nodeDir: string | undefined): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false" };
  if (!nodeDir) return base;
  const pathKey = Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const entries = (base[pathKey] ?? "").split(delimiter).filter((entry) => entry && entry !== nodeDir);
  return { ...base, [pathKey]: [nodeDir, ...entries].join(delimiter) };
}

const defaultReal = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const defaultWritable = (path: string) => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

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

export function npmForNode(env: UpdateEnv): string {
  const p = pathOf(env.platform);
  const win = env.platform === "win32";
  const name = win ? "npm.cmd" : "npm";
  const exists = env.exists ?? existsSync;
  const rp = env.realpath ?? defaultReal;
  for (const nodePath of [env.node, rp(env.node)]) {
    const candidate = p.join(p.dirname(nodePath), name);
    if (exists(candidate)) return candidate;
  }
  return name;
}

export function detectInstall(env: UpdateEnv): InstallInfo {
  const p = pathOf(env.platform);
  const rp = env.realpath ?? defaultReal;
  const exists = env.exists ?? existsSync;
  const parent = p.dirname(env.root);
  const realRoot = rp(env.root);
  const realParent = p.dirname(realRoot);

  if (p.basename(parent) !== "node_modules" || p.basename(realParent) !== "node_modules") {
    return { kind: "source" };
  }

  const normalized = [env.root, realRoot, env.node].map((item) => item.replaceAll("\\", "/").toLowerCase());
  const has = (needle: string) => normalized.some((item) => item.includes(needle));

  if (has("/.pnpm/") || has("/pnpm/global/") || has("/pnpm-global/")) {
    const pnpmCmd = env.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const global =
      has("/pnpm/global/") ||
      has("/pnpm-global/") ||
      (() => {
        const root = env.exec(pnpmCmd, ["root", "-g"]);
        return root.status === 0 && same(env, root.stdout.trim(), parent);
      })();
    return global ? { kind: "pnpm", global: true } : { kind: "pnpm", global: false, dir: p.dirname(parent) };
  }

  if (env.bun === true || has("/.bun/") || has("/bun/install/global/") || has("/install/global/node_modules/")) {
    const global = has("/install/global/node_modules");
    return global ? { kind: "bun", global: true } : { kind: "bun", global: false, dir: p.dirname(parent) };
  }

  if (has("/.yarn/") || has("/yarn/global/") || has("/yarn/data/global/")) {
    const global = has("/yarn/global/") || has("/yarn/data/global/") || has("/config/yarn/global/");
    return global ? { kind: "yarn", global: true } : { kind: "yarn", global: false, dir: p.dirname(parent) };
  }

  if (has("/.volta/") || has("/volta/tools/")) {
    return { kind: "volta" };
  }

  if (same(env, parent, managedModules(env))) {
    const prefix = managedPrefix(env);
    const win = env.platform === "win32";
    const npm = win ? p.join(prefix, "npm.cmd") : p.join(prefix, "bin", "npm");
    const managedNode = win ? p.join(prefix, "node.exe") : p.join(prefix, "bin", "node");
    return { kind: "npm", layout: "managed", prefix, npm, node: exists(managedNode) ? managedNode : env.node };
  }

  const npm = npmForNode(env);
  const globalRoot = env.exec(npm, ["root", "--global"], { nodeDir: p.dirname(env.node) });
  if (globalRoot.status !== 0) {
    throw new UpdateFailure(`Could not run ${npm} root --global to check how Pots is installed. Nothing was changed and the gateway was not restarted.`);
  }
  if (same(env, globalRoot.stdout.trim(), parent)) {
    const prefix = env.platform !== "win32" && p.basename(p.dirname(parent)) === "lib" ? p.dirname(p.dirname(parent)) : p.dirname(parent);
    return { kind: "npm", layout: "global", prefix, npm, node: env.node };
  }

  return { kind: "local", dir: p.dirname(parent) };
}

export function parsePotsVersion(output: string): string | undefined {
  const match = /^(?:pots\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/i.exec(output.trim());
  return match?.[1];
}

function normalizeRequestedVersion(raw: string | undefined, current: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/^v(?=\d)/, "");
  if (!SEMVER.test(trimmed)) {
    throw new UpdateFailure(`Invalid version "${raw}". Expected a semantic version such as ${current}.`);
  }
  return trimmed;
}

function manualInstruction(env: UpdateEnv, install: Exclude<InstallInfo, { kind: "npm" }>, version: string | undefined): string {
  const spec = `${PACKAGE_NAME}@${version ?? "latest"}`;
  const restartHint = env.serviceInstalled() ? " && pots service restart" : "";
  switch (install.kind) {
    case "source":
      return `This Pots runs from a source checkout (${env.root}). Update it yourself:\n  cd ${shellQuote(env.root, env.platform)} && git pull && npm install${restartHint}`;
    case "pnpm":
      return install.global
        ? `This Pots was installed with pnpm. Update it yourself:\n  pnpm add -g ${spec}${restartHint}`
        : `This Pots is installed in a local pnpm project (${install.dir}). Update it yourself:\n  cd ${shellQuote(install.dir, env.platform)} && pnpm add ${spec}`;
    case "bun":
      return install.global
        ? `This Pots was installed with bun. Update it yourself:\n  bun add -g ${spec}${restartHint}`
        : `This Pots is installed in a local bun project (${install.dir}). Update it yourself:\n  cd ${shellQuote(install.dir, env.platform)} && bun add ${spec}`;
    case "yarn":
      return install.global
        ? `This Pots was installed with yarn. Update it yourself:\n  yarn global add ${spec}${restartHint}`
        : `This Pots is installed in a local yarn project (${install.dir}). Update it yourself:\n  cd ${shellQuote(install.dir, env.platform)} && yarn add ${spec}`;
    case "volta":
      return `This Pots is managed by Volta. Update it yourself:\n  volta install ${spec}${restartHint}`;
    case "local":
      return `This Pots is installed in a local project or custom folder (${install.dir}), not as a global npm install. Update it yourself:\n  cd ${shellQuote(install.dir, env.platform)} && npm install ${spec}`;
  }
}

export async function readGatewayVersion(
  ask: () => Effect.Effect<GatewayAnswer> = () => gatewayCall("GET", "/version"),
  waitMs = GATEWAY_VERSION_WAIT_MS,
): Promise<GatewayVersionResult> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const answer = await Effect.runPromise(ask());
    if (answer.ok) {
      const version = (answer.result as { version?: unknown }).version;
      return typeof version === "string" ? { ok: true, version } : { ok: false, reason: "GET /version returned no version" };
    }
    if (answer.why === "refused") return { ok: false, reason: answer.error };
    if (answer.why === "starting" && Date.now() < deadline) {
      await sleep(250);
      continue;
    }
    if (answer.why === "not-running") return { ok: false, reason: "no gateway is running" };
    if (answer.why === "old") return { ok: false, reason: "the running gateway does not answer GET /version" };
    return { ok: false, reason: "the gateway did not finish starting its control endpoint" };
  }
}

export async function runUpdate(env: UpdateEnv, version?: string): Promise<void> {
  const requested = normalizeRequestedVersion(version, env.version);
  const install = detectInstall(env);
  if (install.kind !== "npm") {
    throw new UpdateFailure(manualInstruction(env, install, requested));
  }

  const p = pathOf(env.platform);
  env.say(`Pots ${env.version} (${install.layout === "managed" ? `managed install in ${install.prefix}` : `global npm install in ${install.prefix}`}).`);

  let target: string;
  if (requested !== undefined) {
    if (requested === env.version) {
      env.say(`Pots ${env.version} is already installed.`);
      return;
    }
    target = requested;
  } else {
    // https://docs.npmjs.com/cli/v11/using-npm/config#prefer-online
    const asked = env.exec(install.npm, ["view", PACKAGE_NAME, "version", "--prefer-online", "--loglevel=error"], { nodeDir: p.dirname(install.node) });
    const latest = asked.stdout.trim();
    if (asked.status !== 0 || !SEMVER.test(latest)) {
      throw new UpdateFailure(
        `Could not ask npm for the newest ${PACKAGE_NAME} (${install.npm} view ${PACKAGE_NAME} version --prefer-online). Nothing was changed and the gateway was not restarted.`,
      );
    }
    if (!isNewer(latest, env.version)) {
      env.say(`Pots ${env.version} is already the newest version (npm has ${latest}).`);
      return;
    }
    target = latest;
  }

  const installArgs = ["install", "--global", "--prefix", install.prefix, "--prefer-online", "--no-audit", "--no-fund", "--loglevel=error", `${PACKAGE_NAME}@${target}`];
  const writable = env.writable ?? defaultWritable;
  if (!writable(env.root) || !writable(p.dirname(env.root))) {
    const command = [install.npm, ...installArgs].map((word) => shellQuote(word, env.platform)).join(" ");
    throw new UpdateFailure(
      `Cannot write to ${p.dirname(env.root)}. Nothing was changed and the gateway was not restarted. Run as a user who can write there, or run:\n  ${command}`,
    );
  }

  env.say(`Updating Pots ${env.version} to ${target}...`);
  const installed = env.exec(install.npm, installArgs, { show: true, nodeDir: p.dirname(install.node) });
  if (installed.status !== 0) {
    throw new UpdateFailure(`npm failed to install ${PACKAGE_NAME}@${target}. Nothing was changed and the gateway was not restarted.`);
  }

  const entry = p.join(env.root, "dist", "cli", "pots.js");
  const disk = env.exec(install.node, [entry, "--version"], { nodeDir: p.dirname(install.node) });
  const diskVersion = parsePotsVersion(disk.stdout);
  if (disk.status !== 0 || diskVersion !== target) {
    throw new UpdateFailure(
      `npm finished, but ${entry} --version reported ${disk.stdout.trim() || "no version"} instead of ${target}. The gateway was not restarted.`,
    );
  }
  env.say(`Updated Pots on disk from ${env.version} to ${diskVersion}.`);

  if (!env.serviceInstalled()) {
    const pid = env.runningGateway();
    env.say(
      pid === undefined
        ? "No service is installed, so nothing was restarted."
        : `No service is installed, so nothing was restarted. A gateway is running in a terminal (process ${pid}); restart it to use ${target}.`,
    );
    return;
  }

  const restart = env.exec(install.node, [entry, "service", "restart"], { show: true, nodeDir: p.dirname(install.node) });
  if (restart.status !== 0) {
    throw new UpdateFailure(`Pots was updated to ${target}, but the service did not restart; see pots service logs.`);
  }

  const gateway = await env.gatewayVersion();
  if (!gateway.ok) {
    throw new UpdateFailure(`Pots was updated to ${target}, but could not confirm the running gateway's version (${gateway.reason}); see pots service logs.`);
  }
  if (gateway.version !== target) {
    throw new UpdateFailure(`Pots was updated to ${target}, but the running gateway reports ${gateway.version} instead of ${target}; see pots service logs.`);
  }
  env.say(`The service restarted; the running gateway reports Pots ${gateway.version}.`);
}

export const updateCommand = Command.make(
  "update",
  {
    version: Argument.String("version").pipe(
      Argument.optional,
      Argument.withDescription("Install this exact version, instead of the newest one on npm."),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const service = yield* ServiceLayer.Service;
      yield* Effect.tryPromise({
        try: () =>
          runUpdate(
            {
              platform: process.platform,
              home: POTS_HOME,
              root: resolve(fileURLToPath(new URL("../../", import.meta.url))),
              version: VERSION,
              node: process.execPath,
              bun: Boolean(process.versions.bun),
              exec: spawnExec,
              say: (line) => process.stdout.write(`${line}\n`),
              serviceInstalled: () => service.installed(),
              runningGateway: () => runningGateway(),
              gatewayVersion: readGatewayVersion,
            },
            Option.getOrUndefined(input.version),
          ),
        catch: (error) => userError(error instanceof Error ? error.message : String(error)),
      });
    }),
).pipe(Command.withDescription("Update Pots to the newest version (or a given version) from npm and restart its service."));
