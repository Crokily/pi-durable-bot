import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const POTS_HOME = process.env.POTS_HOME ?? join(homedir(), ".pots");
export const BOTS_DIR = join(POTS_HOME, "bots");
export const MEMORY_DIR = join(POTS_HOME, "memory");
export const SECRETS_DIR = join(POTS_HOME, "secrets");
export const BIN_DIR = join(POTS_HOME, "bin");
export const LOGS_DIR = join(POTS_HOME, "logs");
export const PID_FILE = join(POTS_HOME, "gateway.pid");

export function runningGateway(checked?: Map<number, boolean>): number | undefined {
  if (!existsSync(PID_FILE)) return undefined;
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (!processRunning(pid)) return undefined;
  if (pid === process.pid || gatewayPipeOpen(pid)) return pid;
  let gateway = checked?.get(pid);
  if (gateway === undefined) {
    gateway = gatewayCommand(commandLine(pid) ?? []);
    checked?.set(pid, gateway);
  }
  return gateway ? pid : undefined;
}

const PIPES = "\\\\.\\pipe\\";

/**
 * A pipe instance is deleted when the last handle to it closes, as when its process ends, so a process ID that another process took over has no gateway's pipe.
 * https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createnamedpipew#remarks
 */
function gatewayPipeOpen(pid: number): boolean {
  if (process.platform !== "win32") return false;
  const pipe = gatewayPipe(pid);
  try {
    return readdirSync(PIPES).some((name) => `${PIPES}${name}`.toLowerCase() === pipe);
  } catch {
    return false;
  }
}

const VALUE_OPTIONS = new Set(["--log-level", "--completions"]);

/**
 * macOS ps joins a process's arguments with spaces, so one argument "pots start" comes back as two words.
 * https://github.com/apple-oss-distributions/adv_cmds/blob/adv_cmds-237/ps/print.c#L224-L238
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
 * Windows has no SIGTERM: sending it ends the target process unconditionally.
 * https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events
 */
export const gatewayPipe = (pid: number) => `${PIPES}pots-gateway-${pid}`;

/**
 * A Unix socket path longer than sun_path throws: typically 103 bytes on macOS and 107 on Linux.
 * https://nodejs.org/docs/latest-v24.x/api/net.html#identifying-paths-for-ipc-connections
 */
export function socketAddress(dir: string, file: string): string {
  const name = `pots-${createHash("sha256").update(process.platform === "win32" ? dir.toLowerCase() : dir).digest("hex").slice(0, 16)}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\${name}`;
  const socket = join(dir, file);
  return Buffer.byteLength(socket) < 100 ? socket : join(tmpdir(), `${name}.sock`);
}

const GATEWAY_SOCKET = socketAddress(POTS_HOME, "gateway.sock");

export const gatewayControl = (pid: number) => (process.platform === "win32" ? gatewayPipe(pid) : GATEWAY_SOCKET);
