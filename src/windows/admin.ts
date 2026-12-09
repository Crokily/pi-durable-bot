import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BIN_DIR, POTS_HOME, processRunning } from "../core/home.ts";

// Administrator commands on Windows without Windows' prompt (UAC) each time, as sudo without a password does on Linux.
// The person says Yes once, when Pots is installed (pots admin --setup): Windows then has the scheduled task "Pots
// admin", which runs as this user with the highest privileges. pots admin <command> writes the command into a request
// file in POTS_HOME\admin, which only this user can write, and starts the task; the task's process (pots admin --serve)
// runs each request it finds, elevated, with the caller's folder and environment, and writes the output and the exit
// code next to it, which pots admin passes on as it comes. A process that is elevated already runs the command itself.
// Starting the task needs no prompt, but making it does: Windows lets only an administrator make a task that runs with
// the highest privileges.

/** The scheduled task that runs the requests. One per Windows user. */
export const ADMIN_TASK = "Pots admin";
/** How long pots admin waits for the task to take its request. */
const PICKUP_MS = 30_000;
/** How long a request's files may stay behind, when the command that asked was killed before it cleaned up. */
const STALE_MS = 86_400_000;
/** How long pots admin --setup waits for the person to answer Windows' prompt. */
const PROMPT_MS = 5 * 60_000;

const execFileAsync = promisify(execFile);

/** The folder of the requests. */
export const adminDir = (home = POTS_HOME) => join(home, "admin");
/** The script that Task Scheduler runs: it starts pots admin --serve without a window. */
export const adminLauncher = (bin = BIN_DIR) => join(bin, "admin.vbs");

/** What pots admin asks: a command, or null to ask only whether the task runs elevated. */
export interface AdminRequest {
  readonly argv: readonly string[] | null;
  readonly cwd: string;
  readonly env: Record<string, string>;
  /** The process of pots admin: when it is gone, the command is stopped. */
  readonly caller: number;
}

/** Whether this process runs with administrator rights: elevated on Windows, root elsewhere. */
export function isElevated(): boolean {
  if (process.platform !== "win32") return process.getuid?.() === 0;
  // High (S-1-16-12288) or System (S-1-16-16384) integrity, as whoami shows the token's mandatory label.
  return /S-1-16-(12288|16384)\b/.test(whoamiGroups());
}

/** Whether this Windows user is an administrator, also with UAC's filtered token: then Windows' prompt only asks Yes. */
export function isAdministrator(): boolean {
  return /S-1-5-32-544\b/.test(whoamiGroups());
}

/** Windows' own programs by their full path: on a Git Bash PATH, GNU programs of the same name come first. */
export const system32 = (program: string) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", program);

function whoamiGroups(): string {
  try {
    return execFileSync(system32("whoami.exe"), ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/** Whether the task exists. */
export function adminTaskInstalled(): boolean {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("schtasks", ["/query", "/tn", ADMIN_TASK], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Whether pots admin can run a command as administrator now, without a prompt. */
export function adminAvailable(): boolean {
  return process.platform === "win32" && (isElevated() || adminTaskInstalled());
}

/** The pots command line next to this file, which the launcher runs. */
const potsEntry = () => fileURLToPath(new URL(`../cli/pots${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url));

/**
 * Write the launcher the task runs: this node and this package, so the task keeps working after an upgrade without a
 * new prompt. The gateway writes it at each start, as it writes the pots command.
 */
export function writeAdminLauncher(bin = BIN_DIR, home = POTS_HOME): string {
  mkdirSync(bin, { recursive: true });
  const vbs = (text: string) => `"${text.replaceAll('"', '""')}"`;
  const file = adminLauncher(bin);
  writeVbs(
    file,
    [
      `' Written by Pots. Task Scheduler's task "${ADMIN_TASK}" runs it, with the highest privileges, when pots admin asks.`,
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Environment("Process")("POTS_HOME") = ${vbs(home)}`,
      `WScript.Quit shell.Run(${vbs(`"${process.execPath}" "${potsEntry()}" admin --serve`)}, 0, True)`,
      "",
    ].join("\r\n"),
  );
  return file;
}

// ---- The caller ----

export interface RunOptions {
  readonly home?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Start the task; tests give their own. */
  readonly start?: () => Promise<void>;
  readonly pickupMs?: number;
  readonly out?: (chunk: Buffer) => void;
  readonly err?: (chunk: Buffer) => void;
}

/** Start the task, which runs every request waiting in the folder. */
async function startTask(): Promise<void> {
  try {
    await execFileAsync("schtasks", ["/run", "/tn", ADMIN_TASK], { windowsHide: true });
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new Error(`Windows' task "${ADMIN_TASK}" did not start${stderr ? `: ${stderr}` : ""}`);
  }
}

/**
 * Run argv as administrator through the task, or ask only whether the task runs elevated (argv null): the output as it
 * comes, then the exit code. Fails when the task does not take the request.
 */
export async function runThroughTask(argv: readonly string[] | null, options: RunOptions = {}): Promise<number> {
  const dir = adminDir(options.home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const base = join(dir, id);
  const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const request: AdminRequest = { argv, cwd: options.cwd ?? process.cwd(), env, caller: process.pid };
  writeFileSync(`${base}.part`, JSON.stringify(request), { mode: 0o600 });
  renameSync(`${base}.part`, `${base}.json`);
  const out = options.out ?? ((chunk) => process.stdout.write(chunk));
  const err = options.err ?? ((chunk) => process.stderr.write(chunk));
  const tails = [new Tail(`${base}.out`, out), new Tail(`${base}.err`, err)];
  try {
    await (options.start ?? startTask)();
    const deadline = Date.now() + (options.pickupMs ?? PICKUP_MS);
    for (;;) {
      for (const tail of tails) await tail.read();
      if (existsSync(`${base}.exit`)) {
        for (const tail of tails) await tail.read();
        const code = Number(readFileSync(`${base}.exit`, "utf8").trim());
        return Number.isInteger(code) ? code : 1;
      }
      if (existsSync(`${base}.json`) && Date.now() > deadline) {
        throw new Error(`Windows' task "${ADMIN_TASK}" did not take the request within ${Math.round((options.pickupMs ?? PICKUP_MS) / 1000)} seconds`);
      }
      // The task's process took it and ended without an exit code: whether the command ran, nobody can say.
      const worker = Number(readText(`${base}.worker`));
      if (worker > 0 && !processRunning(worker) && !existsSync(`${base}.exit`)) {
        throw new Error(`the process of Windows' task "${ADMIN_TASK}" ended before the command did; it may have run in part`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    for (const tail of tails) await tail.close();
    for (const end of [".json", ".taken", ".worker", ".out", ".err", ".exit"]) rmSync(`${base}${end}`, { force: true });
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/** The new bytes of a file that another process writes, as they come. */
class Tail {
  #offset = 0;
  #handle: Awaited<ReturnType<typeof open>> | undefined;
  readonly #file: string;
  readonly #sink: (chunk: Buffer) => void;

  constructor(file: string, sink: (chunk: Buffer) => void) {
    this.#file = file;
    this.#sink = sink;
  }

  async read(): Promise<void> {
    if (!this.#handle) {
      if (!existsSync(this.#file)) return;
      this.#handle = await open(this.#file, "r");
    }
    for (;;) {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await this.#handle.read(buffer, 0, buffer.length, this.#offset);
      if (bytesRead === 0) return;
      this.#offset += bytesRead;
      this.#sink(buffer.subarray(0, bytesRead));
    }
  }

  async close(): Promise<void> {
    await this.#handle?.close();
  }
}

// ---- The task's side ----

/**
 * Run every request waiting in the folder, each in the shell the bot's bash runs (Git Bash on Windows) as `exec "$@"`,
 * so a command is found as it is in the bot's shell, also npm's scripts, and its words come as pots admin got them.
 * A request whose caller is gone stops its command.
 */
export async function serveRequests(home = POTS_HOME): Promise<void> {
  const dir = adminDir(home);
  if (!existsSync(dir)) return;
  const now = Date.now();
  const runs: Promise<void>[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (!name.endsWith(".json")) {
      // What a killed pots admin left.
      try {
        if (now - statSync(file).mtimeMs > STALE_MS) rmSync(file, { force: true });
      } catch {
        // gone meanwhile
      }
      continue;
    }
    const base = file.slice(0, -".json".length);
    try {
      // Another run of the task may take it first.
      renameSync(file, `${base}.taken`);
    } catch {
      continue;
    }
    runs.push(serveOne(base));
  }
  await Promise.all(runs);
}

async function serveOne(base: string): Promise<void> {
  const finish = (code: number) => {
    writeFileSync(`${base}.exit.part`, String(code));
    renameSync(`${base}.exit.part`, `${base}.exit`);
  };
  writeFileSync(`${base}.worker`, String(process.pid));
  let request: AdminRequest;
  try {
    request = JSON.parse(readFileSync(`${base}.taken`, "utf8")) as AdminRequest;
  } catch (error) {
    writeFileSync(`${base}.err`, `pots admin: the request could not be read: ${String(error)}\n`);
    return finish(1);
  }
  // Nobody waits for it any more: it does not run.
  if (!processRunning(request.caller)) return finish(1);
  if (request.argv === null) {
    const elevated = isElevated();
    writeFileSync(`${base}.out`, elevated ? "elevated\n" : "not elevated\n");
    return finish(elevated ? 0 : 1);
  }
  const out = openSync(`${base}.out`, "w");
  const err = openSync(`${base}.err`, "w");
  try {
    finish(await runCommand(request, out, err));
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

/** The shell script that runs the words in POTS_ADMIN_0…, and leaves those variables out of the command's environment. */
const EXEC_WORDS = 'words=(); for ((i = 0; i < POTS_ADMIN_WORDS; i++)); do name="POTS_ADMIN_$i"; words+=("${!name}"); unset "$name"; done; unset POTS_ADMIN_WORDS; exec "${words[@]}"';

/** Where a command's output goes: a file's descriptor, this process's own, or a function that takes each piece. */
type Sink = number | "inherit" | ((chunk: Buffer) => void);

/** Run a request's command with its folder and environment; its exit code. */
export function runCommand(request: Pick<AdminRequest, "argv" | "cwd" | "env" | "caller">, out: Sink, err: Sink): Promise<number> {
  const complain = (text: string) => {
    if (err === "inherit") process.stderr.write(text);
    else if (typeof err === "number") writeFileSync(err, text);
    else err(Buffer.from(text));
  };
  if (!existsSync(request.cwd)) {
    complain(`pots admin: the folder ${request.cwd} is not there\n`);
    return Promise.resolve(1);
  }
  return new Promise((resolve) => {
    let shell: string;
    try {
      shell = findShell();
    } catch (error) {
      complain(`pots admin: ${error instanceof Error ? error.message : String(error)}\n`);
      return resolve(1);
    }
    // The words go to the shell in variables, not on its command line: Git Bash reads a Windows command line by rules of
    // its own, in which a single quote also quotes. They came as the caller's shell made them, so Git Bash does not
    // change words that look like paths again.
    const argv = request.argv ?? [];
    const words = Object.fromEntries(argv.map((word, index) => [`POTS_ADMIN_${index}`, word]));
    const env = { ...request.env, ...words, POTS_ADMIN_WORDS: String(argv.length), MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
    const spec = (sink: Sink) => (typeof sink === "function" ? "pipe" : sink);
    const child = spawn(shell, ["-c", EXEC_WORDS], {
      cwd: request.cwd,
      env,
      stdio: ["ignore", spec(out), spec(err)],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    if (typeof out === "function") child.stdout?.on("data", out);
    if (typeof err === "function") child.stderr?.on("data", err);
    const watch = setInterval(() => {
      if (!processRunning(request.caller)) stopTree(child.pid);
    }, 1_000);
    child.on("error", (error) => {
      clearInterval(watch);
      complain(`pots admin: ${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => {
      clearInterval(watch);
      resolve(code ?? (signal ? 143 : 1));
    });
  });
}

/**
 * The shell the bot's bash runs, found as pi's getShellConfig finds it: Git Bash on Windows. Not pi's own function:
 * loading pi takes seconds, and pots admin runs often.
 */
export function findShell(): string {
  if (process.platform !== "win32") return existsSync("/bin/bash") ? "/bin/bash" : "bash";
  const known = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).map((dir) => join(dir!, "Git", "bin", "bash.exe"));
  const found = known.find((file) => existsSync(file));
  if (found) return found;
  try {
    // Git Bash of the git on PATH, as pi finds it.
    const git = execFileSync("where", ["git.exe"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/)[0];
    if (git) {
      const shell = execFileSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
      const bash = join(shell.replace(/[\\/]usr[\\/]bin[\\/]sh\.exe$/i, ""), "bin", "bash.exe");
      if (existsSync(bash)) return bash;
    }
  } catch {
    // no git on PATH
  }
  throw new Error("no Git Bash found: install Git for Windows (https://git-scm.com/download/win)");
}

function stopTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    // ended meanwhile
  }
}

// ---- Setting it up ----

/**
 * Write a VBScript file as UTF-16 with a byte order mark: Windows Script Host reads a file without one in the system's
 * code page, so a path with other characters, such as a Chinese user name, would break.
 */
export function writeVbs(file: string, text: string): void {
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
}

/** A PowerShell string literal. */
const ps = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * The PowerShell that makes the task. It runs as this user with administrator rights, so it names the user from its own
 * token, and gives the folders the task reads from to this user, SYSTEM and administrators alone: another account that
 * could write there could run commands as this user's administrator.
 */
export function registrationScript(launcher: string, folders: readonly string[]): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()",
    ...folders.map(
      (folder) =>
        `icacls ${ps(folder)} /inheritance:r /grant:r ("*" + $me.User.Value + ":(OI)(CI)F") '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null; if ($LASTEXITCODE -ne 0) { throw ${ps(`icacls could not set who may change ${folder}`)} }`,
    ),
    `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${ps(`"${launcher}"`)}`,
    "$principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Highest",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel",
    `Register-ScheduledTask -TaskName ${ps(ADMIN_TASK)} -Action $action -Principal $principal -Settings $settings -Description 'Runs administrator commands for Pots (pots admin), without a prompt each time.' -Force | Out-Null`,
  ].join("\n");
}

const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");

/** Run a PowerShell script with administrator rights: at once when elevated, else after Windows' prompt. */
function runElevatedScript(script: string, print: (line: string) => void): { ok: true } | { ok: false; reason: string } {
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded(script)];
  if (isElevated()) {
    try {
      execFileSync("powershell.exe", args, { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: String((error as { stderr?: string }).stderr ?? error).trim() };
    }
  }
  if (!isAdministrator()) {
    return { ok: false, reason: `Windows user ${userInfo().username} is not an administrator, so Windows would ask for an administrator's password` };
  }
  print("Windows now asks whether to let Pots make changes to this computer. Yes lets the bot run administrator commands without asking each time, as sudo without a password does on Linux; No keeps it without them.");
  const prompt = [
    "$ErrorActionPreference = 'Stop'",
    `try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ${ps(args.join(" "))} } catch { Write-Output 'declined'; exit 3 }`,
    "exit $p.ExitCode",
  ].join("\n");
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded(prompt)], {
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PROMPT_MS,
    });
    return { ok: true };
  } catch (error) {
    const failed = error as { status?: number; signal?: string; stdout?: string };
    if (failed.signal) return { ok: false, reason: `nobody answered Windows' prompt within ${PROMPT_MS / 60_000} minutes` };
    if (failed.status === 3) return { ok: false, reason: "the answer to Windows' prompt was No" };
    return { ok: false, reason: `the script with administrator rights failed (exit code ${failed.status ?? "unknown"})` };
  }
}

export type SetupResult = { ok: true; already: boolean } | { ok: false; reason: string };

/**
 * Make the task that runs pots admin's requests, once: with Windows' prompt for a person at this computer when this
 * process is not elevated. Then check that it runs a request elevated.
 */
export async function setupAdmin(print: (line: string) => void, home = POTS_HOME): Promise<SetupResult> {
  if (process.platform !== "win32") return { ok: false, reason: "pots admin is for Windows; elsewhere, use sudo" };
  const launcher = writeAdminLauncher(join(home, "bin"), home);
  const ready = async () => {
    try {
      return (await runThroughTask(null, { home, out: () => {}, err: () => {} })) === 0;
    } catch {
      return false;
    }
  };
  if (adminTaskInstalled() && (await ready())) return { ok: true, already: true };
  const dir = adminDir(home);
  mkdirSync(dir, { recursive: true });
  const result = runElevatedScript(registrationScript(launcher, [dir, join(home, "bin")]), print);
  if (!result.ok) return result;
  if (!(await ready())) return { ok: false, reason: `Windows' task "${ADMIN_TASK}" was made, but it did not run a command as administrator` };
  return { ok: true, already: false };
}

/** Remove the task, with its own rights; false when it could not. */
export async function removeAdmin(): Promise<boolean> {
  if (!adminTaskInstalled()) return true;
  try {
    const code = isElevated()
      ? (execFileSync("schtasks", ["/delete", "/tn", ADMIN_TASK, "/f"], { windowsHide: true, stdio: "ignore" }), 0)
      : await runThroughTask(["schtasks", "/delete", "/tn", ADMIN_TASK, "/f"], { out: () => {}, err: () => {} });
    return code === 0 && !adminTaskInstalled();
  } catch {
    return false;
  }
}

/** Run argv as administrator: itself when this process is elevated, else through the task. */
export async function runAsAdmin(argv: readonly string[], options: RunOptions = {}): Promise<number> {
  if (isElevated()) {
    const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return runCommand({ argv, cwd: options.cwd ?? process.cwd(), env, caller: process.pid }, options.out ?? "inherit", options.err ?? "inherit");
  }
  if (!adminTaskInstalled()) throw new Error(NOT_SET_UP);
  return runThroughTask(argv, options);
}

export const NOT_SET_UP = `pots admin is not set up on this computer: Windows' task "${ADMIN_TASK}" is missing. pots admin --setup makes it; Windows then asks once, on this computer's screen, whether to let Pots make changes, and a person must answer Yes.`;
