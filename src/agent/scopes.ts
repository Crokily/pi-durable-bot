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

function commandName(unit: string, key: string) {
  const match = /^pots-(session-)?([0-9a-f]+)-([a-z0-9_-]+)-(\d+)-([0-9a-z]{3,})\.scope$/.exec(unit);
  if (!match || match[2] !== key) return;
  const [, session, , bot, pid, token] = match;
  return { session: !!session, bot, pid: Number(pid), token: token! };
}

export class CommandScopes {
  readonly support: ScopeSupport;
  readonly prefix: string;
  readonly #bot: string;
  readonly #script: string;
  #count = 0;
  #closing = false;
  readonly #interrupted = new Set<string>();

  constructor(support: ScopeSupport, bot: string) {
    this.support = support;
    this.#bot = bot;
    this.prefix = `pots-${support.key}-${bot}`;
    const { systemdRun, bash, slice } = support;
    const run = `${quote(systemdRun)} ${SCOPE_OPTIONS.join(" ")}`;
    // pidwait takes session 0 to mean its own and can exclude the shell that waits for it: https://man7.org/linux/man-pages/man1/pgrep.1.html
    const wait = "while pidwait --session 0 --ignore-ancestors; do :; done";
    const session = `pots-session-${support.key}-${bot}-$BASHPID-$1`;
    const inner = [
      'kill -USR1 "$PPID"',
      `export -n ${COMMAND}`,
      `(${run} --slice=app.slice --unit="${session}" --description="$2" -- ${quote(bash)} -c ${quote(wait)} </dev/null >/dev/null 2>&1 3>&- &)`,
      `exec ${quote(bash)} -c "$${COMMAND}" 2>&3 3>&-`,
    ].join("\n");
    // systemd-run --scope expands ${NAME} in the command it runs by default since systemd 258: https://github.com/systemd/systemd/blob/v258/NEWS#L34-L37
    // systemd stops a unit with SIGTERM to every process in its cgroup: https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html#KillMode=
    // A command gets the shell's ignored signals, not its traps: https://man7.org/linux/man-pages/man1/bash.1.html#COMMAND_EXECUTION_ENVIRONMENT
    // A process can always raise its own oom_score_adj, up to 1000, and a new process inherits its parent's: https://man7.org/linux/man-pages/man5/proc_pid_oom_score_adj.5.html
    this.#script = [
      "exec 3>&2 2>/dev/null",
      "trap 's=1' USR1",
      "trap : TERM",
      `echo "$(($(</proc/self/oom_score_adj) + ${OOM_SCORE_ABOVE_GATEWAY}))" > /proc/self/oom_score_adj`,
      `description="Command of Pots bot ${bot}\${POTS_CHILD:+, child $POTS_CHILD}"`,
      `(export ${COMMAND}="$1"; exec ${run} --slice=${quote(slice)} --unit="${this.prefix}-$BASHPID-$2" --description="$description" -- ${quote(bash)} -c ${quote(inner)} pots "$2" "$description")`,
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
    if (!this.#interrupted.size) return 0;
    const scopes = await runningScopes();
    const units = scopes.map(({ unit }) => unit).filter((unit) => {
      const name = commandName(unit, this.support.key);
      return name && !name.session && name.bot === this.#bot && this.#interrupted.has(name.token);
    });
    this.#interrupted.clear();
    if (units.length) await systemctl(["stop", "--no-block", "--", ...units]).catch(() => {});
    return units.length;
  }

  async unit(token: string): Promise<string | undefined> {
    const units = await activeScopes(`${this.prefix}-*-${token}.scope`);
    return units.find(({ unit }) => commandName(unit, this.support.key)?.bot === this.#bot)?.unit;
  }

  async leftBy(child: string): Promise<LeftScope[]> {
    const scopes = await commandScopes(this.support, this.#bot, child);
    return Promise.all(scopes.map(describe));
  }

  async recover(): Promise<{ stopped: string[]; left: LeftScope[]; looked: boolean }> {
    const scopes = await commandScopes(this.support, this.#bot).catch(() => undefined);
    if (!scopes) return { stopped: [], left: [], looked: false };
    const stopped = scopes.filter((scope) => scope.waiting).map((scope) => scope.unit);
    if (stopped.length > 0) await systemctl(["stop", "--no-block", "--", ...stopped]).catch(() => {});
    const left = await Promise.all(scopes.filter((scope) => !scope.waiting).map(describe));
    return { stopped, left, looked: true };
  }
}

interface CommandScope extends RunningScope {
  readonly started?: number;
  readonly waiting: boolean;
}

async function commandScopes(support: ScopeSupport, bot?: string, child?: string): Promise<CommandScope[]> {
  const scopes = await runningScopes();
  const result: CommandScope[] = [];
  const sessions = new Set<number>();
  for (const scope of scopes) {
    const name = commandName(scope.unit, support.key);
    if (!name || (bot && name.bot !== bot)) continue;
    if (child && scope.description !== `Command of Pots bot ${bot}, child ${child}`) continue;
    if (name.session) {
      sessions.add(scope.members[0]!.session);
      continue;
    }
    const command = scope.members.find((p) => p.pid === name.pid);
    if (command) sessions.add(command.session);
    result.push({ ...scope, started: parseInt(name.token.slice(0, -2), 36), waiting: !!command });
  }
  for (const scope of scopes) {
    if (scope.unit.startsWith("pots-")) continue;
    const oldest = scope.members[0]!;
    if (sessions.has(oldest.session) && !(await anotherHome(oldest.pid, support.key))) result.push({ ...scope, waiting: false });
  }
  return result;
}

async function activeScopes(pattern: string): Promise<Scope[]> {
  const out = await systemctl(["show", "--property=Id,ActiveState,ControlGroup,Description", "--", pattern]);
  return out.split(/\n\s*\n/).flatMap((block) => {
    const fields = Object.fromEntries(block.split("\n").flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])));
    if (fields.ActiveState !== "active" || !fields.Id || !fields.ControlGroup) return [];
    return [{ unit: fields.Id, cgroup: fields.ControlGroup, description: fields.Description ?? "" }];
  });
}

async function anotherHome(pid: number, key: string): Promise<boolean> {
  const env = (await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "")).split("\0");
  const value = (name: string) => env.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);
  const user = value("HOME");
  const home = value("POTS_HOME") ?? (user && join(user, ".pots"));
  return !!home && homeKey(home) !== key;
}

interface ProcessInfo {
  readonly pid: number;
  readonly parent: number;
  readonly session: number;
  readonly tty: number;
  readonly at: number;
}

interface RunningScope extends Scope {
  readonly members: ProcessInfo[];
}

async function processes(scope: Scope): Promise<ProcessInfo[]> {
  // cgroup v2 (https://docs.kernel.org/admin-guide/cgroup-v2.html), or the systemd hierarchy of v1 (https://systemd.io/CGROUP_DELEGATION/).
  const root = existsSync("/sys/fs/cgroup/cgroup.controllers") ? "/sys/fs/cgroup" : "/sys/fs/cgroup/systemd";
  const text = await readFile(join(root, scope.cgroup, "cgroup.procs"), "utf8").catch(() => "");
  const members = await Promise.all(text.split("\n").filter(Boolean).map((pid) => processInfo(Number(pid))));
  return members.filter((member) => member !== undefined).sort((a, b) => a.at - b.at);
}

// Fields 4, 6, 7 and 22 follow the parenthesized command name: https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html
async function processInfo(pid: number): Promise<ProcessInfo | undefined> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
  if (fields.length < 20) return;
  return { pid, parent: Number(fields[1]), session: Number(fields[3]), tty: Number(fields[4]), at: Number(fields[19]) };
}

async function runningScopes(): Promise<RunningScope[]> {
  const units = await activeScopes("*.scope");
  const scopes = await Promise.all(units.map(async (scope) => ({ ...scope, members: await processes(scope) })));
  const terminalServers = new Set<number>();
  for (const { members } of scopes) {
    for (const { pid, parent, session, tty } of members) {
      if (tty !== 0 && pid === session) terminalServers.add(parent);
    }
  }
  return scopes.filter(({ members }) => members.length && members.every(({ pid, tty }) => tty === 0 && !terminalServers.has(pid)));
}

async function describe({ unit, members, started }: CommandScope): Promise<LeftScope> {
  const first = await readFile(`/proc/${members[0]!.pid}/cmdline`, "utf8").catch(() => "");
  const command = first.split("\0").filter(Boolean).join(" ");
  return {
    unit,
    ...(started === undefined ? {} : { started }),
    processes: members.length,
    ...(command ? { first: command.length > COMMAND_CHARS ? `${command.slice(0, COMMAND_CHARS)}…` : command } : {}),
  };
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
  const calls = `${callUnit(support.key)}*.scope`;
  const scopes = await commandScopes(support);
  await systemctl(["stop", "--no-block", "--", ...scopes.map(({ unit }) => unit), calls]);
}
