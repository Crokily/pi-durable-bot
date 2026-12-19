// What every part of verify-pots shares: the run's state and folders, its environment, arguments and failure.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(SKILL, "../../..");
/** Short, so gateway.sock stays under the socket path limit. */
export const ROOT = process.env.POTS_VERIFY_ROOT ?? join(tmpdir(), "pots-verify");
export const EVIDENCE = process.env.POTS_VERIFY_EVIDENCE ?? join(REPO, ".verify");
/** On a computer shared with other heavy work, a lock file that npm installs and each run hold (flock). */
export const LOCK = process.env.POTS_HEAVY_LOCK;
const BOT = "coworker";

export interface Run {
  readonly id: string;
  /** The Pots checkout that runs. */
  readonly repo: string;
  readonly commit: string;
  /** Throwaway: home/ (POTS_HOME), pi/, user/ (HOME), platform/, bin/. Deleted by down. */
  readonly dir: string;
  /** Kept by down. */
  readonly evidence: string;
  readonly bot: boolean;
  readonly env: Record<string, string>;
  /** With POTS_HEAVY_LOCK: the run lets the lock go after this many seconds without a verify.ts command on it. */
  readonly idle: number;
  /** And when this process ends: the script or shell that drives the run. */
  readonly driver?: number;
  /** The lease process that holds the lock (flock's pid). */
  lock?: number;
  model?: { pid: number; url: string; script?: string };
  gateway?: { pid: number; from: number };
  slack?: { app: string; botUser?: string; dm?: string };
  windows: string[];
}

// ---------------------------------------------------------------- runs

export const runFile = (id: string) => join(ROOT, "runs", id, "state.json");

export function load(id: string | undefined): Run {
  if (!id) fail("name the run: <id>");
  if (!existsSync(runFile(id))) fail(`no run ${id} (node verify.ts list)`);
  return JSON.parse(readFileSync(runFile(id), "utf8")) as Run;
}

export function save(run: Run): void {
  writeFileSync(runFile(run.id), JSON.stringify(run, null, 2));
}

export const home = (run: Run) => join(run.dir, "home");
export const botDir = (run: Run) => join(home(run), "bots", BOT);
export const leaseFile = (run: Run) => join(run.dir, "lease");

/** Each command on a run, and each wait, says the run is driven now. */
export function touchLease(run: Run): void {
  if (existsSync(run.dir)) writeFileSync(leaseFile(run), "");
}

export const gatewayLog = (run: Run) => join(run.evidence, "gateway.log");

/** The environment of every process of the run: its own home folders, no desktop, no browser to open. */
export function environment(run: Run): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("POTS_") || ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "LC_ALL"].includes(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    POTS_HOME: home(run),
    PI_CODING_AGENT_DIR: join(run.dir, "pi"),
    HOME: join(run.dir, "user"),
    USERPROFILE: join(run.dir, "user"),
    PATH: `${join(run.dir, "bin")}:${process.env.PATH ?? ""}`,
    // No way to the person's user service manager: pots service, and the bot's command scopes, find none.
    XDG_RUNTIME_DIR: join(run.dir, "runtime"),
    BROWSER: "true",
    NO_COLOR: "1",
    LC_MESSAGES: "C",
    ...(run.bot ? { POTS_BOT: BOT } : {}),
    ...run.env,
  };
}

export function keep(run: Run, flags: Flags, text: string): void {
  const name = flags.one("save");
  if (name) writeFileSync(join(run.evidence, name), `${text}\n`);
}

export function fail(message: string): never {
  console.error(`verify: ${message}`);
  process.exit(2);
}

export class Flags {
  readonly positional: string[] = [];
  readonly #named = new Map<string, string[]>();
  readonly raw: string[];
  constructor(raw: string[]) {
    this.raw = raw;
    for (let i = 0; i < raw.length; i++) {
      const arg = raw[i]!;
      if (arg === "--") {
        this.positional.push(...raw.slice(i + 1));
        break;
      }
      if (!arg.startsWith("--")) {
        this.positional.push(arg);
        continue;
      }
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      const value = inline ?? (raw[i + 1] !== undefined && !raw[i + 1]!.startsWith("--") && BOOLEAN.every((flag) => flag !== name) ? raw[++i]! : "");
      this.#named.set(name, [...(this.#named.get(name) ?? []), value]);
    }
  }
  one(name: string): string | undefined {
    return this.#named.get(name)?.at(-1);
  }
  all(name: string): string[] {
    return this.#named.get(name) ?? [];
  }
  has(name: string): boolean {
    return this.#named.has(name);
  }
}
const BOOLEAN = ["no-bot", "look", "keep-slack", "full-page"];

