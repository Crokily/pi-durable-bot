// What every part of verify-pots shares: the run's state and folders, its environment, arguments and failure.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(SKILL, "../../..");
/** Short, so gateway.sock stays under the socket path limit. */
export const ROOT = resolve(process.env.POTS_VERIFY_ROOT ?? join(tmpdir(), "pots-verify"));
export const EVIDENCE = resolve(process.env.POTS_VERIFY_EVIDENCE ?? join(REPO, ".verify"));
/** On a computer shared with other heavy work, a lock file that npm installs and each run hold (flock). */
export const LOCK = process.env.POTS_HEAVY_LOCK;
const BOT = "coworker";

export interface Run {
  readonly id: string;
  /** The Pots checkout that runs. */
  readonly repo: string;
  readonly commit: string;
  /** Throwaway: home/ (POTS_HOME), pi/, user/ (HOME), platform/, bin/, runtime/. Deleted by down. */
  readonly dir: string;
  /** Kept by down. */
  readonly evidence: string;
  readonly bot: boolean;
  /** --env: kept only here, as its values may be secrets. */
  readonly env: Record<string, string>;
  /** With POTS_HEAVY_LOCK: the run lets the lock go after this many seconds without a verify.ts command on it. */
  readonly idle: number;
  /** And when this process ends: the script or shell that drove the command that took the lock last. */
  driver?: number;
  /** The lease process that holds the lock (flock's pid). */
  lock?: number;
  model?: { pid: number; url: string; script?: string };
  gateway?: { pid: number; from: number };
  slack?: { app: string; botUser?: string; dm?: string };
  /** The Telegram test bot is connected, for this test group only: down deletes what it posted. */
  telegram?: { chat: string };
  windows: string[];
}

// ---------------------------------------------------------------- runs

/** A run's ID names its folders, so it is one plain path segment. */
export function runId(id: string | undefined): string {
  if (!id) fail("name the run: <id>");
  if (!/^[\w.-]+$/.test(id) || /^\.+$/.test(id)) fail(`run ID ${id}: letters, digits, '.', '_' and '-', and not only dots`);
  return id;
}

export const runFile = (id: string) => join(ROOT, "runs", runId(id), "state.json");

export function load(id: string | undefined): Run {
  if (!existsSync(runFile(runId(id)))) fail(`no run ${id} (node verify.ts list)`);
  return JSON.parse(readFileSync(runFile(id!), "utf8")) as Run;
}

/** Whole or not at all: the lease reads the state while commands change it. */
export function save(run: Run): void {
  const part = `${runFile(run.id)}.${process.pid}`;
  writeFileSync(part, JSON.stringify(run, null, 2));
  renameSync(part, runFile(run.id));
}

export const home = (run: Run) => join(run.dir, "home");
export const botDir = (run: Run) => join(home(run), "bots", BOT);
export const leaseFile = (run: Run) => join(run.dir, "lease");

/** A command that works on a run drives it: the lease sees that until the command ends. */
export function drive(run: Run): void {
  const touch = () => {
    try {
      writeFileSync(leaseFile(run), "");
    } catch {
      // down deleted the run
    }
  };
  touch();
  setInterval(touch, 1_000).unref();
}

export const gatewayLog = (run: Run) => join(run.evidence, "gateway.log");

/** A file in the run's evidence folder, from a name or a path inside it; never outside it. */
export function evidenceFile(run: Run, name: string): string {
  const file = resolve(run.evidence, name);
  const inside = relative(run.evidence, file);
  if (!inside || isAbsolute(inside) || inside.split(sep)[0] === "..") fail(`${name}: not a file in ${run.evidence}`);
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

/**
 * What isolates a run: the variables it sets to its own folders, and the person's that it drops (their desktop, their
 * user bus, their XDG folders, their tmux server). --env cannot set them.
 */
export const isolating = (key: string) => /^(POTS_HOME|POTS_VERIFY_\w*|PI_CODING_AGENT_DIR|HOME|USERPROFILE|PATH|XDG_\w*|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|TMUX|TMUX_PANE|TMUX_TMPDIR)$/.test(key);

/** Loaded into every Node process of a run: its Telegram calls reach only its test group (telegram-guard.ts). */
const GUARD = `--import=${pathToFileURL(join(SKILL, "telegram-guard.ts")).href}`;

/** The environment entry that every process of the run starts with and passes on to what it starts. */
export const marker = (run: Run) => `POTS_VERIFY_RUN=${run.dir}`;

/** The environment of every process of the run: its own home folders, no desktop, no browser to open. */
export function environment(run: Run): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!isolating(key) && !key.startsWith("POTS_") && key !== "LC_ALL") env[key] = value;
  }
  return {
    ...env,
    BROWSER: "true",
    NO_COLOR: "1",
    LC_MESSAGES: "C",
    ...(run.bot ? { POTS_BOT: BOT } : {}),
    ...run.env,
    POTS_HOME: home(run),
    POTS_VERIFY_RUN: run.dir,
    PI_CODING_AGENT_DIR: join(run.dir, "pi"),
    HOME: join(run.dir, "user"),
    USERPROFILE: join(run.dir, "user"),
    // bin/ first: no browser to open, and no service manager or sudo (verify.ts up writes them).
    PATH: `${join(run.dir, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    // No user bus here, so systemd-run and systemctl find no user manager either. A tmux started in the run is a
    // server of the run's own there, not the person's, which every other process of this user shares.
    XDG_RUNTIME_DIR: join(run.dir, "runtime"),
    TMUX_TMPDIR: join(run.dir, "runtime"),
    NODE_OPTIONS: `${(run.env.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? "").replaceAll(GUARD, "").trim()} ${GUARD}`.trim(),
  };
}

export function keep(run: Run, flags: Flags, text: string): void {
  const name = flags.one("save");
  if (name) writeFileSync(evidenceFile(run, name), `${text}\n`);
}

/** What a command cannot do, said in one line: the command ends with exit 2, and down goes on with its next step. */
export class Failure extends Error {}

export function fail(message: string): never {
  throw new Failure(message);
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
