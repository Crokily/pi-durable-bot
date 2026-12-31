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
const OF_CHILD = ", child ";

export interface ScopeSupport {
  readonly systemdRun: string;
  readonly bash: string;
  readonly key: string;
  readonly slice: string;
  readonly service?: string;
}

interface Scope {
  readonly unit: string;
  readonly pid: number;
  readonly started: number;
  readonly cgroup: string;
  readonly child?: string;
}

export interface LeftScope {
  readonly unit: string;
  readonly started: number;
  readonly processes: number;
  readonly first?: string;
}

let detected: Promise<ScopeSupport | undefined> | undefined;

export function scopeSupport(home: string): Promise<ScopeSupport | undefined> {
  return (detected ??= detect(home));
}

export function foundScopeSupport(): Promise<ScopeSupport | undefined> | undefined {
  return detected;
}

async function detect(home: string): Promise<ScopeSupport | undefined> {
  if (process.platform !== "linux") return undefined;
  const systemdRun = onPath("systemd-run");
  const bash = existsSync("/bin/bash") ? "/bin/bash" : onPath("bash");
  if (!systemdRun || !bash) return undefined;
  const key = createHash("sha256").update(resolve(home)).digest("hex").slice(0, 8);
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
  readonly #unit: RegExp;
  readonly #description: string;
  readonly #script: string;
  #count = 0;
  #closing = false;
  readonly #interrupted = new Set<string>();

  constructor(support: ScopeSupport, bot: string) {
    this.support = support;
    this.prefix = `pots-${support.key}-${bot}`;
    this.#unit = new RegExp(`^${this.prefix}-(\\d+)-([0-9a-z]{3,})\\.scope$`);
    this.#description = `Command of Pots bot ${bot}`;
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
      `(export ${COMMAND}="$1"; exec ${quote(systemdRun)} ${SCOPE_OPTIONS.join(" ")} --slice=${quote(slice)} --unit="${this.prefix}-$BASHPID-$2" --description=${quote(this.#description)}"\${POTS_CHILD:+${OF_CHILD}$POTS_CHILD}" -- ${quote(bash)} -c ${quote(inner)} pots)`,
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
    const out = await systemctl(["show", "--property=Id,ActiveState", "--", `${this.prefix}-*-${token}.scope`]);
    for (const block of out.split(/\n\s*\n/)) {
      const fields = Object.fromEntries(block.split("\n").flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])));
      if (fields.ActiveState === "active" && this.#unit.test(fields.Id ?? "")) return fields.Id;
    }
    return undefined;
  }

  async #list(): Promise<Scope[] | undefined> {
    let out: string;
    try {
      out = await systemctl(["show", "--property=Id,ActiveState,ControlGroup,Description", "--", `${this.prefix}-*.scope`]);
    } catch {
      return undefined;
    }
    const owner = `${this.#description}${OF_CHILD}`;
    const scopes: Scope[] = [];
    for (const block of out.split(/\n\s*\n/)) {
      const fields = Object.fromEntries(block.split("\n").flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])));
      const match = this.#unit.exec(fields.Id ?? "");
      if (!match || fields.ActiveState !== "active" || !fields.ControlGroup) continue;
      const child = fields.Description?.startsWith(owner) ? fields.Description.slice(owner.length) : undefined;
      scopes.push({ unit: fields.Id!, pid: Number(match[1]), started: parseInt(match[2]!.slice(0, -2), 36), cgroup: fields.ControlGroup, ...(child ? { child } : {}) });
    }
    return scopes;
  }

  async left(children: readonly string[]): Promise<LeftScope[] | undefined> {
    const listed = await this.#list();
    if (listed === undefined) return undefined;
    const left = await Promise.all(listed.filter((scope) => scope.child !== undefined && children.includes(scope.child)).map((scope) => describe(scope)));
    return left.filter((scope) => scope.processes > 0);
  }

  async recover(): Promise<{ stopped: string[]; left: LeftScope[]; looked: boolean }> {
    const listed = await this.#list();
    const scopes = listed ?? [];
    const stopped = scopes.filter((scope) => commandStillInScope(scope));
    if (stopped.length > 0) await systemctl(["stop", "--no-block", "--", ...stopped.map((scope) => scope.unit)]).catch(() => {});
    const left = await Promise.all(scopes.filter((scope) => !stopped.includes(scope)).map((scope) => describe(scope)));
    return { stopped: stopped.map((scope) => scope.unit), left: left.filter((scope) => scope.processes > 0), looked: listed !== undefined };
  }
}

export function listLeftScopes(head: string, scopes: readonly LeftScope[]): string {
  const lines = scopes.map((scope) => {
    const processes = `${scope.processes} ${scope.processes === 1 ? "process" : "processes"}`;
    return `- ${scope.unit}: started ${formatTime(scope.started)}, ${processes}${scope.first ? `; the oldest: ${scope.first}` : ""}`;
  });
  return [`${head}, each in its systemd scope:`, ...lines, "They run until they end or you stop them (systemctl --user stop <scope>)."].join("\n");
}

function commandStillInScope(scope: Scope): boolean {
  try {
    return readFileSync(`/proc/${scope.pid}/cgroup`, "utf8")
      .split("\n")
      .some((line) => line.endsWith(`/${scope.unit}`));
  } catch {
    return false;
  }
}

async function describe(scope: Scope): Promise<LeftScope> {
  // cgroup v2 (https://docs.kernel.org/admin-guide/cgroup-v2.html), or the systemd hierarchy of v1 (https://systemd.io/CGROUP_DELEGATION/).
  const root = existsSync("/sys/fs/cgroup/cgroup.controllers") ? "/sys/fs/cgroup" : "/sys/fs/cgroup/systemd";
  const pids = await readFile(join(root, scope.cgroup, "cgroup.procs"), "utf8")
    .then((text) => text.split("\n").filter(Boolean).map(Number))
    .catch(() => [] as number[]);
  const started = await Promise.all(pids.map(async (pid) => ({ pid, at: await startTime(pid) })));
  const oldest = started.sort((a, b) => a.at - b.at)[0];
  const first = oldest ? await readFile(`/proc/${oldest.pid}/cmdline`, "utf8").catch(() => "") : "";
  const command = first.split("\0").filter(Boolean).join(" ");
  return {
    unit: scope.unit,
    started: scope.started,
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
  await systemctl(["stop", "--no-block", "--", support.slice, `${callUnit(support.key)}*.scope`]).catch(() => {});
}
