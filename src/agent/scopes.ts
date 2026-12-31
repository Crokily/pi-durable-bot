import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { formatTime } from "../core/time.ts";

const execFileAsync = promisify(execFile);
const SYSTEMCTL_TIMEOUT_MS = 5_000;
const COMMAND_CHARS = 120;
const OOM_SCORE_ABOVE_GATEWAY = 200;
const SCOPE_OPTIONS = ["--user", "--scope", "--quiet", "--collect"];

export interface ScopeSupport {
  readonly systemdRun: string;
  readonly bash: string;
  readonly key: string;
  readonly slice: string;
  readonly service?: string;
}

interface Scope {
  readonly unit: string;
  readonly cgroup: string;
  readonly description: string;
}

interface CommandScope extends Scope {
  readonly pid: number;
  readonly started: number;
}

export interface LeftScope {
  readonly unit: string;
  readonly started?: number;
  readonly processes: number;
  readonly first?: string;
}

export function scopeList(scopes: readonly LeftScope[], heading: string): string {
  const lines = scopes.map((scope) => {
    const processes = `${scope.processes} ${scope.processes === 1 ? "process" : "processes"}`;
    const started = scope.started === undefined ? "" : `started ${formatTime(scope.started)}, `;
    return `- ${scope.unit}: ${started}${processes}${scope.first ? `; the oldest: ${scope.first}` : ""}`;
  });
  return [heading, ...lines, "They run until they end or you stop them (systemctl --user stop <scope>)."].join("\n");
}

let detected: Promise<ScopeSupport | undefined> | undefined;

export function scopeSupport(home: string): Promise<ScopeSupport | undefined> {
  return (detected ??= detect(home));
}

export function foundScopeSupport(): Promise<ScopeSupport | undefined> | undefined {
  return detected;
}

const homeKey = (home: string) => createHash("sha256").update(resolve(home)).digest("hex").slice(0, 8);

async function detect(home: string): Promise<ScopeSupport | undefined> {
  if (process.platform !== "linux") return undefined;
  const systemdRun = onPath("systemd-run");
  const bash = existsSync("/bin/bash") ? "/bin/bash" : onPath("bash");
  if (!systemdRun || !bash) return undefined;
  const key = homeKey(home);
  const slice = `app-pots-${key}.slice`;
  try {
    await execFileAsync(systemdRun, [...SCOPE_OPTIONS, `--slice=${slice}`, "--description=Pots: checks that commands can run in scopes", "--", bash, "-c", "true"], {
      timeout: 10_000,
    });
  } catch {
    return undefined;
  }
  const service = ownService();
  return { systemdRun, bash, key, slice, ...(service ? { service } : {}) };
}

function onPath(program: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, program))) return join(dir, program);
  }
  return undefined;
}

function ownService(): string | undefined {
  try {
    const path = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .map((line) => line.split(":"))
      .find((fields) => fields[0] === "0" || fields[1] === "name=systemd")
      ?.slice(2)
      .join(":");
    const match = path ? /\/user@\d+\.service\/(?:.*\/)?([^/]+\.service)$/.exec(path) : null;
    return match?.[1];
  } catch {
    return undefined;
  }
}

function systemctl(args: readonly string[]): Promise<string> {
  return execFileAsync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: SYSTEMCTL_TIMEOUT_MS }).then((result) => result.stdout);
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const COMMAND = "POTS_SCOPE_COMMAND";

export class CommandScopes {
  readonly support: ScopeSupport;
  readonly prefix: string;
  readonly #bot: string;
  readonly #unit: RegExp;
  readonly #script: string;
  #count = 0;
  #closing = false;
  readonly #interrupted = new Set<string>();

  constructor(support: ScopeSupport, bot: string) {
    this.support = support;
    this.#bot = bot;
    this.prefix = `pots-${support.key}-${bot}`;
    this.#unit = new RegExp(`^${this.prefix}-(\\d+)-([0-9a-z]{3,})\\.scope$`);
    const { systemdRun, bash, slice } = support;
    const inner = `kill -USR1 "$PPID"; export -n ${COMMAND}; exec ${quote(bash)} -c "$${COMMAND}" 2>&3 3>&-`;
    // systemd-run --scope expands ${NAME} in the command it runs by default since systemd 258: https://github.com/systemd/systemd/blob/v258/NEWS#L34-L37
    // systemd stops a unit with SIGTERM to every process in its cgroup: https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html#KillMode=
    // A command gets the shell's ignored signals, not its traps: https://man7.org/linux/man-pages/man1/bash.1.html#COMMAND_EXECUTION_ENVIRONMENT
    // A process can always raise its own oom_score_adj, up to 1000, and a new process inherits its parent's: https://man7.org/linux/man-pages/man5/proc_pid_oom_score_adj.5.html
    this.#script = [
      "exec 3>&2 2>/dev/null",
      "trap 's=1' USR1",
      "trap : TERM",
      `echo "$(($(</proc/self/oom_score_adj) + ${OOM_SCORE_ABOVE_GATEWAY}))" > /proc/self/oom_score_adj`,
      `(export ${COMMAND}="$1"; exec ${quote(systemdRun)} ${SCOPE_OPTIONS.join(" ")} --slice=${quote(slice)} --unit="${this.prefix}-$BASHPID-$2" --description="Command of Pots bot ${bot}\${POTS_CHILD:+, child $POTS_CHILD}" -- ${quote(bash)} -c ${quote(inner)} pots)`,
      "c=$?",
      `[ "$s" = 1 ] && exit "$c"`,
      `exec ${quote(bash)} -c "$1" 2>&3 3>&-`,
    ].join("\n");
  }

  env(options: ConstructorParameters<typeof NodeExecutionEnv>[0]): NodeExecutionEnv {
    return new ScopedExecutionEnv(options, this);
  }

  token(): string {
    return `${Date.now().toString(36)}${(this.#count++ % 1296).toString(36).padStart(2, "0")}`;
  }

  argv(command: string, token: string): string[] {
    return [this.support.bash, "-c", this.#script, "pots", command, token];
  }

  interrupted(token: string): void {
    if (this.#closing) this.#interrupted.add(token);
  }

  close(): void {
    this.#closing = true;
  }

  async stopInterrupted(): Promise<number> {
    const tokens = [...this.#interrupted];
    this.#interrupted.clear();
    if (tokens.length > 0) await systemctl(["stop", "--no-block", "--", ...tokens.map((token) => `${this.prefix}-*-${token}.scope`)]).catch(() => {});
    return tokens.length;
  }

  async unit(token: string): Promise<string | undefined> {
    const units = await activeScopes(`${this.prefix}-*-${token}.scope`);
    return units.find(({ unit }) => this.#unit.test(unit))?.unit;
  }

  #command(scope: Scope): CommandScope | undefined {
    const match = this.#unit.exec(scope.unit);
    if (!match) return undefined;
    return { ...scope, pid: Number(match[1]), started: parseInt(match[2]!.slice(0, -2), 36) };
  }

  async leftBy(child: string): Promise<LeftScope[]> {
    const units = await activeScopes("*.scope");
    const own = `Command of Pots bot ${this.#bot}, child ${child}`;
    const commands = units.flatMap((scope) => (scope.description === own ? (this.#command(scope) ?? []) : []));
    return left(commands, await movedScopes(units, this.support.key, (mark) => mark.bot === this.#bot && mark.child === child));
  }

  async recover(): Promise<{ stopped: string[]; left: LeftScope[]; looked: boolean }> {
    const units = await activeScopes("*.scope").catch(() => undefined);
    const scopes = (units ?? []).flatMap((scope) => this.#command(scope) ?? []);
    const stopped = scopes.filter((scope) => commandStillInScope(scope));
    if (stopped.length > 0) await systemctl(["stop", "--no-block", "--", ...stopped.map((scope) => scope.unit)]).catch(() => {});
    const kept = scopes.filter((scope) => !stopped.includes(scope));
    const moved = await movedScopes(units ?? [], this.support.key, (mark) => mark.bot === this.#bot);
    return { stopped: stopped.map((scope) => scope.unit), left: await left(kept, moved), looked: units !== undefined };
  }
}

async function left(commands: readonly CommandScope[], moved: readonly Moved[]): Promise<LeftScope[]> {
  const found = await Promise.all([
    ...commands.map(async (scope) => describe(scope, await processes(scope), scope.started)),
    ...moved.map(({ scope, pids }) => describe(scope, pids, undefined)),
  ]);
  return found.filter((scope) => scope.processes > 0);
}

interface Mark {
  readonly bot: string;
  readonly child?: string;
}

interface Moved {
  readonly scope: Scope;
  readonly pids: number[];
}

// Chrome moves itself to a scope of its own outside the slice: https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/components/dbus/xdg/systemd.cc
async function movedScopes(units: readonly Scope[], key: string, mine: (mark: Mark) => boolean): Promise<Moved[]> {
  const found = await Promise.all(
    units
      .filter((scope) => !scope.unit.startsWith("pots-"))
      .map(async (scope) => {
        const pids = await processes(scope);
        const marks = await Promise.all(pids.map((pid) => markOf(pid, key)));
        return marks.some((mark) => mark !== undefined && mine(mark)) ? { scope, pids } : undefined;
      }),
  );
  return found.filter((scope) => scope !== undefined);
}

async function activeScopes(pattern: string): Promise<Scope[]> {
  const out = await systemctl(["show", "--property=Id,ActiveState,ControlGroup,Description", "--", pattern]);
  return out.split(/\n\s*\n/).flatMap((block) => {
    const fields = Object.fromEntries(block.split("\n").flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])));
    if (fields.ActiveState !== "active" || !fields.Id || !fields.ControlGroup) return [];
    return [{ unit: fields.Id, cgroup: fields.ControlGroup, description: fields.Description ?? "" }];
  });
}

async function markOf(pid: number, key: string): Promise<Mark | undefined> {
  const env = (await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "")).split("\0");
  const value = (name: string) => env.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);
  const bot = value("POTS_BOT");
  const user = value("HOME");
  const home = value("POTS_HOME") ?? (user && join(user, ".pots"));
  if (!bot || !home || homeKey(home) !== key) return undefined;
  const child = value("POTS_CHILD");
  return child ? { bot, child } : { bot };
}

function commandStillInScope(scope: CommandScope): boolean {
  try {
    return readFileSync(`/proc/${scope.pid}/cgroup`, "utf8")
      .split("\n")
      .some((line) => line.endsWith(`/${scope.unit}`));
  } catch {
    return false;
  }
}

async function processes(scope: Scope): Promise<number[]> {
  // cgroup v2 (https://docs.kernel.org/admin-guide/cgroup-v2.html), or the systemd hierarchy of v1 (https://systemd.io/CGROUP_DELEGATION/).
  const root = existsSync("/sys/fs/cgroup/cgroup.controllers") ? "/sys/fs/cgroup" : "/sys/fs/cgroup/systemd";
  return readFile(join(root, scope.cgroup, "cgroup.procs"), "utf8")
    .then((text) => text.split("\n").filter(Boolean).map(Number))
    .catch(() => [] as number[]);
}

async function describe(scope: Scope, pids: number[], since: number | undefined): Promise<LeftScope> {
  const started = await Promise.all(pids.map(async (pid) => ({ pid, at: await startTime(pid) })));
  const oldest = started.sort((a, b) => a.at - b.at)[0];
  const first = oldest ? await readFile(`/proc/${oldest.pid}/cmdline`, "utf8").catch(() => "") : "";
  const command = first.split("\0").filter(Boolean).join(" ");
  return {
    unit: scope.unit,
    ...(since === undefined ? {} : { started: since }),
    processes: pids.length,
    ...(command ? { first: command.length > COMMAND_CHARS ? `${command.slice(0, COMMAND_CHARS)}…` : command } : {}),
  };
}

// Field 22 of /proc/<pid>/stat is when the process started, in clock ticks since boot: https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html
async function startTime(pid: number): Promise<number> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  const ticks = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ")[19]);
  return Number.isFinite(ticks) ? ticks : Number.POSITIVE_INFINITY;
}

class ScopedExecutionEnv extends NodeExecutionEnv {
  readonly #scopes: CommandScopes;
  token: string | undefined;

  constructor(options: ConstructorParameters<typeof NodeExecutionEnv>[0], scopes: CommandScopes) {
    super(options);
    this.#scopes = scopes;
  }

  override async exec(...[command, options, context]: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
    if (typeof command !== "string") return super.exec(command, options, context);
    const token = this.#scopes.token();
    this.token = token;
    const result = await super.exec(this.#scopes.argv(command, token), options, context);
    if (!result.ok && result.error.code === "aborted") this.#scopes.interrupted(token);
    return result;
  }
}

const callUnit = (key: string) => `pots-call-${key}-`;

export function outlivingCommand({ systemdRun, key }: ScopeSupport, bot: string, argv: readonly string[]): string[] {
  return [systemdRun, ...SCOPE_OPTIONS, "--slice=app.slice", "--property=CPUWeight=10000", `--unit=${callUnit(key)}${bot}-${Date.now()}`, `--description=Call of Pots bot ${bot}`, "--", ...argv];
}

export async function stoppingOnPurpose(support: ScopeSupport | undefined): Promise<boolean> {
  if (!support?.service) return false;
  try {
    const [main, jobs] = await Promise.all([
      systemctl(["show", "--property=MainPID", "--value", "--", support.service]),
      systemctl(["list-jobs", "--plain", "--no-legend", "--", support.service]),
    ]);
    if (Number(main.trim()) !== process.pid) return false;
    return jobs.split("\n").some((line) => {
      const [, unit, type] = line.trim().split(/\s+/);
      return unit === support.service && type === "stop";
    });
  } catch {
    return false;
  }
}

export async function stopAllScopes(support: ScopeSupport): Promise<void> {
  const moved = await activeScopes("*.scope")
    .then((units) => movedScopes(units, support.key, () => true))
    .catch(() => []);
  await systemctl(["stop", "--no-block", "--", support.slice, `${callUnit(support.key)}*.scope`, ...moved.map(({ scope }) => scope.unit)]).catch(() => {});
}
