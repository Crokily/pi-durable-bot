import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Where Pots keeps everything on this machine. The same layout on macOS, Linux and Windows.

/** ~/.pots, or $POTS_HOME. */
export const POTS_HOME = process.env.POTS_HOME ?? join(homedir(), ".pots");
/** One folder per bot. */
export const BOTS_DIR = join(POTS_HOME, "bots");
/** The memory all bots share, for facts about the user: one markdown file per memory, and MEMORY.md, their index. */
export const MEMORY_DIR = join(POTS_HOME, "memory");
/** Channel tokens and other secrets. Readable only by the owner. */
export const SECRETS_DIR = join(POTS_HOME, "secrets");
/** The `pots` command for the bots' own shells, scripts and scheduled jobs. */
export const BIN_DIR = join(POTS_HOME, "bin");
/** The gateway's output when it runs as a service on macOS or Windows. */
export const LOGS_DIR = join(POTS_HOME, "logs");
/** The process ID of the running gateway. There is at most one per POTS_HOME. */
export const PID_FILE = join(POTS_HOME, "gateway.pid");

/**
 * The process ID in the pid file, when that process is still running and is a gateway. After a crash, the file is left,
 * and its process ID may be another program's by now. Checked holds the answers for process IDs checked before, for a
 * caller that asks again and again; reading a command line on Windows starts PowerShell.
 */
export function runningGateway(checked?: Map<number, boolean>): number | undefined {
  if (!existsSync(PID_FILE)) return undefined;
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (!processRunning(pid)) return undefined;
  if (pid === process.pid) return pid;
  let gateway = checked?.get(pid);
  if (gateway === undefined) {
    const args = commandLine(pid);
    // A command line that cannot be read counts as a gateway's.
    gateway = args === undefined || args.length === 0 || gatewayCommand(args);
    checked?.set(pid, gateway);
  }
  return gateway ? pid : undefined;
}

/** The global options of the pots command that take a value in the next argument. */
const VALUE_OPTIONS = new Set(["--log-level", "--completions"]);

/**
 * Whether a command line runs `pots start`: an argument that is the pots command (pots, pots.js, pots.ts or pots.cmd,
 * as the bin, the package or the Windows shim), and then start as the first argument that is not an option. The bin
 * without an extension counts only as a path, as node gets it: macOS's ps joins the arguments with spaces, so a text
 * argument "pots start" of another program comes back as the two words.
 */
export function gatewayCommand(args: readonly string[]): boolean {
  const entry = args.findIndex((arg) => {
    const name = arg.split(/[\\/]/).pop()!;
    return /^pots(?:\.[cm]?[jt]s|\.cmd)$/i.test(name) || (/^pots$/i.test(name) && name !== arg);
  });
  if (entry < 0) return false;
  for (let i = entry + 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) return arg === "start";
    if (VALUE_OPTIONS.has(arg)) i++;
  }
  return false;
}

/**
 * A process's arguments, or undefined when they cannot be read. Linux keeps them apart; macOS's ps and Windows give one
 * line, which is split at spaces outside double quotes.
 */
function commandLine(pid: number): string[] | undefined {
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    const line =
      process.platform === "win32"
        ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], {
            encoding: "utf8",
            timeout: 15_000,
            windowsHide: true,
          })
        : execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5_000 });
    return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
  } catch {
    return undefined;
  }
}

export function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Windows has no SIGTERM. There the gateway takes `POST /stop` on this named pipe and stops as it does on SIGTERM
 * elsewhere; pots service asks it so before it ends the gateway's processes.
 */
export const gatewayPipe = (pid: number) => `\\\\.\\pipe\\pots-gateway-${pid}`;

/**
 * A control endpoint for a folder: a Unix socket in it, or a named pipe on Windows. A Unix socket path must be short
 * (104 bytes on macOS), so a deep folder gets its socket in the temporary directory instead, named from the folder.
 */
export function socketAddress(dir: string, file: string): string {
  const name = `pots-${createHash("sha256").update(process.platform === "win32" ? dir.toLowerCase() : dir).digest("hex").slice(0, 16)}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\${name}`;
  const socket = join(dir, file);
  return Buffer.byteLength(socket) < 100 ? socket : join(tmpdir(), `${name}.sock`);
}

/** The gateway's own control endpoint elsewhere: HTTP on this Unix socket, readable only by its owner. */
const GATEWAY_SOCKET = socketAddress(POTS_HOME, "gateway.sock");

/**
 * The control endpoint of the gateway with this process ID, as the pots command talks to it: the named pipe on
 * Windows, the socket elsewhere. It answers POST /stop and GET /version; GET /setup/address for pots init and pots chat
 * --link; and POST /setup/link and POST /setup/state for pots init.
 */
export const gatewayControl = (pid: number) => (process.platform === "win32" ? gatewayPipe(pid) : GATEWAY_SOCKET);
