import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BIN_DIR, POTS_HOME, processRunning } from "../core/home.ts";
import { hasVbscript, JSCRIPT_ENGINE, jscriptString, launcherFiles, wscriptArguments } from "./launcher.ts";

export const ADMIN_TASK = "Pots admin";
const TASK_PICKUP_MS = 30_000;
const STALE_REQUEST_FILE_MS = 86_400_000;
const UAC_PROMPT_MS = 5 * 60_000;

const execFileAsync = promisify(execFile);

export const adminDir = (home = POTS_HOME) => join(home, "admin");
export const adminLauncher = (bin = BIN_DIR) => launcherFiles(bin, "admin");

export interface AdminRequest {
  readonly argv: readonly string[] | null;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly caller: number;
}

export function isElevated(): boolean {
  if (process.platform !== "win32") return process.getuid?.() === 0;
  // S-1-16-12288 is ML_HIGH and S-1-16-16384 ML_SYSTEM: https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-dtyp/81d92bba-d22b-4a8c-908a-554ab29148ab
  return /S-1-16-(12288|16384)\b/.test(whoamiGroups());
}

/** With UAC, an administrator gets the consent prompt: https://learn.microsoft.com/en-us/windows/security/application-security/application-control/user-account-control/how-it-works#the-consent-prompt */
export function isAdministrator(): boolean {
  return /S-1-5-32-544\b/.test(whoamiGroups());
}

export const system32 = (program: string) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", program);

function whoamiGroups(): string {
  try {
    return execFileSync(system32("whoami.exe"), ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

function adminTaskInstalled(): boolean {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("schtasks", ["/query", "/tn", ADMIN_TASK], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function adminTaskMayNeedVbscript(): boolean {
  if (hasVbscript()) return false;
  try {
    const oneByteOrUtf16 = execFileSync("schtasks", ["/query", "/tn", ADMIN_TASK, "/xml"], { encoding: "latin1", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    return !oneByteOrUtf16.replaceAll("\0", "").includes(JSCRIPT_ENGINE);
  } catch {
    return true;
  }
}

export function adminTaskProblem(): string | undefined {
  const setup = "Windows then asks once, on this computer's screen, whether to let Pots make changes, and a person must answer Yes.";
  if (!adminTaskInstalled()) return `pots admin is not set up on this computer: Windows' task "${ADMIN_TASK}" is missing. pots admin --setup makes it; ${setup}`;
  if (adminTaskMayNeedVbscript()) return `pots admin does not work on this computer now: this Windows does not have VBScript, and its task "${ADMIN_TASK}" needs VBScript or does not show what it runs. pots admin --setup makes the task again, without VBScript; ${setup}`;
  return undefined;
}

export function adminAvailable(): boolean {
  return process.platform === "win32" && (isElevated() || adminTaskProblem() === undefined);
}

const potsEntry = () => fileURLToPath(new URL(`../cli/pots${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url));

export function writeAdminLauncher(bin = BIN_DIR, home = POTS_HOME): string {
  mkdirSync(bin, { recursive: true });
  const files = adminLauncher(bin);
  const about = `Written by Pots. Task Scheduler's task "${ADMIN_TASK}" runs it, with the highest privileges, when pots admin asks.`;
  const command = `"${process.execPath}" "${potsEntry()}" admin --serve`;
  if (!hasVbscript()) {
    writeFileSync(
      files.js,
      [
        `// ${about}`,
        'var shell = new ActiveXObject("WScript.Shell");',
        `shell.Environment("Process").Item("POTS_HOME") = ${jscriptString(home)};`,
        `WScript.Quit(shell.Run(${jscriptString(command)}, 0, true));`,
        "",
      ].join("\r\n"),
    );
    return files.js;
  }
  const vbs = (text: string) => `"${text.replaceAll('"', '""')}"`;
  writeVbs(
    files.vbs,
    [
      `' ${about}`,
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Environment("Process")("POTS_HOME") = ${vbs(home)}`,
      `WScript.Quit shell.Run(${vbs(command)}, 0, True)`,
      "",
    ].join("\r\n"),
  );
  return files.vbs;
}

export interface RunOptions {
  readonly home?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly start?: () => Promise<void>;
  readonly pickupMs?: number;
  readonly out?: (chunk: Buffer) => void;
  readonly err?: (chunk: Buffer) => void;
}

async function startTask(): Promise<void> {
  try {
    await execFileAsync("schtasks", ["/run", "/tn", ADMIN_TASK], { windowsHide: true });
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new Error(`Windows' task "${ADMIN_TASK}" did not start${stderr ? `: ${stderr}` : ""}`);
  }
}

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
    const deadline = Date.now() + (options.pickupMs ?? TASK_PICKUP_MS);
    for (;;) {
      for (const tail of tails) await tail.read();
      if (existsSync(`${base}.exit`)) {
        for (const tail of tails) await tail.read();
        const code = Number(readFileSync(`${base}.exit`, "utf8").trim());
        return Number.isInteger(code) ? code : 1;
      }
      if (existsSync(`${base}.json`) && Date.now() > deadline) {
        throw new Error(`Windows' task "${ADMIN_TASK}" did not take the request within ${Math.round((options.pickupMs ?? TASK_PICKUP_MS) / 1000)} seconds`);
      }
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

export async function serveRequests(home = POTS_HOME): Promise<void> {
  const dir = adminDir(home);
  if (!existsSync(dir)) return;
  const now = Date.now();
  const runs: Promise<void>[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (!name.endsWith(".json")) {
      try {
        if (now - statSync(file).mtimeMs > STALE_REQUEST_FILE_MS) rmSync(file, { force: true });
      } catch {
      }
      continue;
    }
    const base = file.slice(0, -".json".length);
    try {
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

const EXEC_WORDS_FROM_ENV = 'words=(); for ((i = 0; i < POTS_ADMIN_WORDS; i++)); do name="POTS_ADMIN_$i"; words+=("${!name}"); unset "$name"; done; unset POTS_ADMIN_WORDS; exec "${words[@]}"';

type Sink = number | "inherit" | ((chunk: Buffer) => void);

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
    // Git Bash, which is MSYS2, converts arguments that look like paths: https://www.msys2.org/docs/filesystem-paths/
    const argv = request.argv ?? [];
    const words = Object.fromEntries(argv.map((word, index) => [`POTS_ADMIN_${index}`, word]));
    const env = { ...request.env, ...words, POTS_ADMIN_WORDS: String(argv.length), MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
    const spec = (sink: Sink) => (typeof sink === "function" ? "pipe" : sink);
    const child = spawn(shell, ["-c", EXEC_WORDS_FROM_ENV], {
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

export function findShell(): string {
  if (process.platform !== "win32") return existsSync("/bin/bash") ? "/bin/bash" : "bash";
  const known = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).map((dir) => join(dir!, "Git", "bin", "bash.exe"));
  const found = known.find((file) => existsSync(file));
  if (found) return found;
  try {
    const git = execFileSync("where", ["git.exe"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/)[0];
    if (git) {
      const shell = execFileSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
      const bash = join(shell.replace(/[\\/]usr[\\/]bin[\\/]sh\.exe$/i, ""), "bin", "bash.exe");
      if (existsSync(bash)) return bash;
    }
  } catch {
  }
  throw new Error("no Git Bash found: install Git for Windows (https://git-scm.com/download/win)");
}

function stopTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
  }
}

export function writeVbs(file: string, text: string): void {
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
}

const psLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

export function registrationScript(launcher: string, folders: readonly string[]): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()",
    ...folders.map(
      (folder) =>
        `icacls ${psLiteral(folder)} /inheritance:r /grant:r ("*" + $me.User.Value + ":(OI)(CI)F") '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null; if ($LASTEXITCODE -ne 0) { throw ${psLiteral(`icacls could not set who may change ${folder}`)} }`,
    ),
    `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${psLiteral(wscriptArguments(launcher))}`,
    "$principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Highest",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel",
    `Register-ScheduledTask -TaskName ${psLiteral(ADMIN_TASK)} -Action $action -Principal $principal -Settings $settings -Description 'Runs administrator commands for Pots (pots admin), without a prompt each time.' -Force | Out-Null`,
  ].join("\n");
}

const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");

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
    `try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ${psLiteral(args.join(" "))} } catch { Write-Output 'declined'; exit 3 }`,
    "exit $p.ExitCode",
  ].join("\n");
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded(prompt)], {
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: UAC_PROMPT_MS,
    });
    return { ok: true };
  } catch (error) {
    const failed = error as { status?: number; signal?: string; stdout?: string };
    if (failed.signal) return { ok: false, reason: `nobody answered Windows' prompt within ${UAC_PROMPT_MS / 60_000} minutes` };
    if (failed.status === 3) return { ok: false, reason: "the answer to Windows' prompt was No" };
    return { ok: false, reason: `the script with administrator rights failed (exit code ${failed.status ?? "unknown"})` };
  }
}

export type SetupResult = { ok: true; already: boolean } | { ok: false; reason: string };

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
  if (adminTaskProblem() === undefined && (await ready())) return { ok: true, already: true };
  const dir = adminDir(home);
  mkdirSync(dir, { recursive: true });
  const result = runElevatedScript(registrationScript(launcher, [dir, join(home, "bin")]), print);
  if (!result.ok) return result;
  if (!(await ready())) return { ok: false, reason: `Windows' task "${ADMIN_TASK}" was made, but it did not run a command as administrator` };
  return { ok: true, already: false };
}

export async function removeAdmin(): Promise<boolean> {
  if (!adminTaskInstalled()) return true;
  const elevated = isElevated();
  if (!elevated && adminTaskMayNeedVbscript()) return false;
  try {
    const code = elevated
      ? (execFileSync("schtasks", ["/delete", "/tn", ADMIN_TASK, "/f"], { windowsHide: true, stdio: "ignore" }), 0)
      : await runThroughTask(["schtasks", "/delete", "/tn", ADMIN_TASK, "/f"], { out: () => {}, err: () => {} });
    return code === 0 && !adminTaskInstalled();
  } catch {
    return false;
  }
}

export async function runAsAdmin(argv: readonly string[], options: RunOptions = {}): Promise<number> {
  if (isElevated()) {
    const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return runCommand({ argv, cwd: options.cwd ?? process.cwd(), env, caller: process.pid }, options.out ?? "inherit", options.err ?? "inherit");
  }
  const problem = adminTaskProblem();
  if (problem !== undefined) throw new Error(problem);
  return runThroughTask(argv, options);
}
