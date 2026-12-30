import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";
import { type Download, downloadFile, type DownloadOptions, untilDownloaded } from "../core/download.ts";
import { BIN_DIR, POTS_HOME, SECRETS_DIR } from "../core/home.ts";
import { readSecrets, writeSecrets } from "../core/env-file.ts";
import { encodeVncPasswordFile, VNC_HOST, VncError, type VncTarget } from "../pages/rfb.ts";
import { adminAvailable, runAsAdmin, system32 } from "./admin.ts";
import { powershellFile } from "./powershell.ts";

export const ULTRAVNC_VERSION = "1.8.3.2";

export interface UltraVncRelease {
  readonly url: string;
  readonly sha256: string;
  readonly files: Readonly<Record<string, string>>;
}

/** Windows on ARM runs x64 programs: https://learn.microsoft.com/en-us/windows/arm/apps-on-arm-x86-emulation */
export const ULTRAVNC: UltraVncRelease = {
  url: "https://uvnc.eu/download/1800/UltraVNC_1832.zip",
  sha256: "8984e920169238de2a878ca3af71b7b8ac4feb3bbe295916dcd3ff1219456aad",
  files: {
    "x64/winvnc.exe": "7ab89d79e519b31f4c972dd0d28454f430ce8ece00988d7ae2eb5c424fd7491b",
    "x64/ddengine64.dll": "b131ea39ca40544e6805246057213faa9ed86e49b5b1cac0029bc9532386cb75",
    "x64/vnchooks.dll": "8eb6f0f2d25f3d9fa075c311c6ad6f4d18cd4309d497f0d2a0e60b84f1fb19eb",
  },
};

export const VNC_SERVICE = "PotsVnc";
export const VNC_PASSWORD_FILE = "pots-vnc.env";
const FIRST_PORT = 5909;
const LISTEN_MS = 30_000;
export const VNC_GRACE_MS = 30_000;

export type VncMode = "service" | "portable";

const execFileAsync = promisify(execFile);

export function unzipEntry(archive: Buffer, path: string): Buffer | undefined {
  let end = -1;
  for (let at = archive.length - 22; at >= Math.max(0, archive.length - 22 - 65_535); at--) {
    if (archive.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("not a zip archive");
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (archive.readUInt32LE(at) !== 0x02014b50) throw new Error("a damaged zip archive");
    const method = archive.readUInt16LE(at + 10);
    const size = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;
    if (name !== path) continue;
    if (archive.readUInt32LE(local) !== 0x04034b50) throw new Error("a damaged zip archive");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + size);
    if (method === 0) return Buffer.from(data);
    if (method === 8) return inflateRawSync(data);
    throw new Error(`${path} is packed in a way Pots does not read (method ${method})`);
  }
  return undefined;
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export const ultraVncDir = (binDir = BIN_DIR, version = ULTRAVNC_VERSION) => join(binDir, `ultravnc-${version}`);

const downloadsInFlight = new Map<string, Promise<string>>();

export function ensureUltraVnc(
  binDir = BIN_DIR,
  options: DownloadOptions & { release?: UltraVncRelease; version?: string; print?: (message: string, data?: Record<string, unknown>) => void } = {},
): Promise<string> {
  const release = options.release ?? ULTRAVNC;
  const dir = ultraVncDir(binDir, options.version);
  if (Object.keys(release.files).every((path) => existsSync(join(dir, baseName(path))))) return Promise.resolve(dir);
  const running = downloadsInFlight.get(dir);
  if (running) return running;
  const download = (async () => {
    options.print?.("downloading UltraVNC", { version: options.version ?? ULTRAVNC_VERSION });
    const part = `${dir}.${randomBytes(6).toString("hex")}.part`;
    const zip = join(part, "UltraVNC.zip");
    try {
      mkdirSync(part, { recursive: true });
      const got = await downloadFile(release.url, zip, options).catch((error: unknown) => {
        throw new Error(`could not download UltraVNC ${options.version ?? ULTRAVNC_VERSION} from ${release.url}: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (got !== release.sha256) throw new Error(`the UltraVNC archive from ${release.url} does not match its SHA-256 (got ${got})`);
      const archive = readFileSync(zip);
      rmSync(zip);
      for (const [path, expected] of Object.entries(release.files)) {
        const data = unzipEntry(archive, path);
        if (!data) throw new Error(`the UltraVNC archive has no ${path}`);
        const hash = sha256(data);
        if (hash !== expected) throw new Error(`${path} in the UltraVNC archive does not match its SHA-256 (got ${hash})`);
        writeFileSync(join(part, baseName(path)), data, { mode: 0o755 });
      }
      rmSync(dir, { recursive: true, force: true });
      renameSync(part, dir);
    } catch (error) {
      rmSync(part, { recursive: true, force: true });
      throw error;
    }
    options.print?.("UltraVNC downloaded", { path: dir });
    return dir;
  })().finally(() => downloadsInFlight.delete(dir));
  downloadsInFlight.set(dir, download);
  return download;
}

export function ultraVncPassword(password: string): string {
  const bytes = encodeVncPasswordFile(Buffer.from(password, "latin1"));
  const sum = [...bytes].reduce((total, byte) => (total + byte) & 0xff, 0);
  return Buffer.concat([bytes, Buffer.from([sum])]).toString("hex").toUpperCase();
}

export function ultraVncSettings({ port, password }: { port: number; password: string }): string {
  return [
    "; Written by Pots: its own VNC server, for desktop pages and for unlocking the screen. Pots writes it anew.",
    "[admin]",
    "UseRegistry=0",
    "LoopbackOnly=1",
    "AllowLoopback=1",
    "AuthRequired=1",
    "MSLogonRequired=0",
    "NewMSLogon=0",
    "SocketConnect=1",
    "HTTPConnect=0",
    "AutoPortSelect=0",
    `PortNumber=${port}`,
    "FileTransferEnabled=0",
    "FTUserImpersonation=0",
    "DisableTrayIcon=1",
    "AllowShutdown=0",
    "AllowProperties=0",
    "AllowEditClients=0",
    "InputsEnabled=1",
    "LocalInputsDisabled=0",
    "RemoveWallpaper=0",
    "RemoveAero=0",
    "BlankMonitorEnabled=0",
    "DebugMode=0",
    "[ultravnc]",
    `passwd=${ultraVncPassword(password)}`,
    "",
  ].join("\r\n");
}

export const serviceDir = () => join(process.env.ProgramFiles ?? "C:\\Program Files", "Pots", "UltraVNC");

export function serviceScript(): string {
  return `param([string]$Source, [string]$Settings, [string]$Hashes)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$service = '${VNC_SERVICE}'
$dir = Join-Path $env:ProgramFiles 'Pots\\UltraVNC'
function Check($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed with exit code $LASTEXITCODE" } }
$existing = Get-Service -Name $service -ErrorAction SilentlyContinue
if ($existing -and $existing.Status -ne 'Stopped') { Stop-Service -Name $service -Force }
Get-Process winvnc -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$dir\\*" } | Stop-Process -Force
New-Item -ItemType Directory -Force -Path $dir | Out-Null
foreach ($pair in $Hashes.Split(',')) {
  $name, $hash = $pair.Split('=')
  $target = Join-Path $dir $name
  Copy-Item -Force -LiteralPath (Join-Path $Source $name) -Destination $target
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash -ne $hash) { Remove-Item -Force -LiteralPath $target; throw "$name does not match its SHA-256" }
}
Set-Content -LiteralPath (Join-Path $dir 'ultravnc.portable') -Value '' -Encoding ASCII
# The settings hold the password: only SYSTEM and administrators may read the file, before the password is in it.
$ini = Join-Path $dir "$service.ini"
if (-not (Test-Path -LiteralPath $ini)) { New-Item -ItemType File -Path $ini | Out-Null }
icacls $ini /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null; Check 'icacls'
$readers = (Get-Acl -LiteralPath $ini).Access | Where-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -notin @('S-1-5-18', 'S-1-5-32-544') }
if ($readers) { throw "$ini can still be read by others" }
[System.IO.File]::WriteAllText($ini, [System.IO.File]::ReadAllText($Settings))
$command = '"' + (Join-Path $dir 'winvnc.exe') + '" -service'
if ($existing) {
  Set-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\$service" -Name ImagePath -Value $command
  Set-Service -Name $service -StartupType Manual
} else {
  New-Service -Name $service -BinaryPathName $command -StartupType Manual -DisplayName 'Pots VNC (UltraVNC)' -Description 'The screen for Pots desktop pages and for unlocking it, on this computer only. Pots starts it while it is used.' | Out-Null
}
# pots admin runs this as the person's own user, elevated: that user may start and stop the service.
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sd = @(sc.exe sdshow $service | Where-Object { $_ -match '^D:' })[0]
if ($sd -notmatch [regex]::Escape(";;;$sid)")) { sc.exe sdset $service ($sd -replace '^D:', "D:(A;;RPWPLCRC;;;$sid)") | Out-Null; Check 'sc.exe sdset' }
# UltraVNC also opens a UDP port on every address: the rule keeps both off the network, and Windows asks nobody.
if (-not (Get-NetFirewallRule -Name 'PotsVnc' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name 'PotsVnc' -DisplayName 'Pots VNC (UltraVNC): this computer only' -Direction Inbound -Program (Join-Path $dir 'winvnc.exe') -Action Block -Profile Any | Out-Null
}
'installed'
`;
}

export function removalScript(): string {
  return `$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$service = '${VNC_SERVICE}'
$dir = Join-Path $env:ProgramFiles 'Pots\\UltraVNC'
if (Get-Service -Name $service -ErrorAction SilentlyContinue) {
  Stop-Service -Name $service -Force -ErrorAction SilentlyContinue
  sc.exe delete $service | Out-Null
  for ($i = 0; $i -lt 20 -and (Get-Service -Name $service -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  if (Get-Service -Name $service -ErrorAction SilentlyContinue) { throw "the service $service is still there" }
}
Get-Process winvnc -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$dir\\*" } | Stop-Process -Force
Remove-NetFirewallRule -Name 'PotsVnc' -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
if (Test-Path -LiteralPath $dir) { Remove-Item -Recurse -Force -LiteralPath $dir }
$parent = Split-Path $dir
if ((Test-Path $parent) -and -not (Get-ChildItem $parent)) { Remove-Item -Force -LiteralPath $parent }
'removed'
`;
}

export interface VncUse {
  readonly target: VncTarget;
  readonly mode: VncMode;
  release(): void;
}

export interface OwnVnc {
  acquire(options?: { lockScreen?: boolean }): Promise<VncUse>;
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: VNC_HOST, port });
    socket.setTimeout(1_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitListening(port: number, ms: number, gone?: () => string | undefined): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await listening(port)) return;
    const why = gone?.();
    if (why) throw new VncError(why);
    if (Date.now() > deadline) throw new VncError(`Pots' VNC server (UltraVNC) did not listen on ${VNC_HOST}:${port} within ${Math.round(ms / 1000)} seconds`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function sc(args: readonly string[]): Promise<{ code: number; text: string }> {
  try {
    const { stdout } = await execFileAsync(system32("sc.exe"), args, { windowsHide: true });
    return { code: 0, text: stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: typeof failed.code === "number" ? failed.code : 1, text: failed.stdout ?? String(error) };
  }
}

interface State {
  port: number;
}

export class PotsVnc implements OwnVnc {
  readonly #home: string;
  readonly #bin: string;
  readonly #secrets: string;
  readonly #print: (message: string, data?: Record<string, unknown>) => void;
  readonly #release: UltraVncRelease | undefined;
  readonly #downloadWaitMs: number | undefined;
  #download: Download | undefined;
  #users = 0;
  #running: Promise<VncMode> | undefined;
  #stopTimer: ReturnType<typeof setTimeout> | undefined;
  #portable: ChildProcess | undefined;
  #lifecycle: Promise<unknown> = Promise.resolve();

  constructor(
    options: { home?: string; bin?: string; secrets?: string; print?: (message: string, data?: Record<string, unknown>) => void; release?: UltraVncRelease; downloadWaitMs?: number } = {},
  ) {
    this.#home = options.home ?? POTS_HOME;
    this.#bin = options.bin ?? BIN_DIR;
    this.#secrets = options.secrets ?? SECRETS_DIR;
    this.#print = options.print ?? (() => {});
    this.#release = options.release;
    this.#downloadWaitMs = options.downloadWaitMs;
    process.once("exit", () => this.#portable?.kill());
  }

  get #dir(): string {
    return join(this.#home, "vnc");
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#lifecycle.then(work);
    this.#lifecycle = next.catch(() => {});
    return next;
  }

  async acquire(options: { lockScreen?: boolean } = {}): Promise<VncUse> {
    await untilDownloaded(this.#ultraVnc(), "UltraVNC, Pots' VNC server", () => this.#download, this.#downloadWaitMs);
    clearTimeout(this.#stopTimer);
    this.#users++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#users = Math.max(0, this.#users - 1);
      if (this.#users === 0) {
        clearTimeout(this.#stopTimer);
        this.#stopTimer = setTimeout(() => void this.#stop(), VNC_GRACE_MS);
        this.#stopTimer.unref();
      }
    };
    try {
      if (!this.#running) {
        const starting = this.#serial(() => this.#start());
        this.#running = starting;
        starting.catch(() => {
          if (this.#running === starting) this.#running = undefined;
        });
      }
      const mode = await this.#running;
      if (options.lockScreen && mode !== "service") {
        throw new VncError("Pots' VNC server runs as this user, not as a Windows service, so it does not show the sign-in screen: that needs administrator rights (pots admin --check)");
      }
      return { target: { port: this.#state().port, password: Buffer.from(this.#password(), "latin1").subarray(0, 8), passwordFile: join(this.#secrets, VNC_PASSWORD_FILE) }, mode, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  #ultraVnc(): Promise<string> {
    return ensureUltraVnc(this.#bin, { print: this.#print, progress: (download) => (this.#download = download), ...(this.#release ? { release: this.#release } : {}) });
  }

  async adoptLeftovers(): Promise<void> {
    if (process.platform !== "win32") return;
    const pidFile = join(this.#dir, "portable.pid");
    const pid = Number(readText(pidFile));
    if (pid > 0) {
      await execFileAsync(system32("taskkill.exe"), ["/F", "/T", "/FI", "IMAGENAME eq winvnc.exe", "/PID", String(pid)], { windowsHide: true }).catch(() => {});
      rmSync(pidFile, { force: true });
    }
    if ((await serviceState()) === RUNNING && !this.#running && this.#users === 0) {
      clearTimeout(this.#stopTimer);
      this.#stopTimer = setTimeout(() => {
        if (!this.#running && this.#users === 0) void this.#serial(() => stopService(this.#print));
      }, VNC_GRACE_MS);
      this.#stopTimer.unref();
    }
  }

  #state(): State {
    const file = join(this.#home, "vnc.json");
    try {
      return JSON.parse(readFileSync(file, "utf8")) as State;
    } catch {
      return { port: FIRST_PORT };
    }
  }

  async #choosePort(): Promise<number> {
    const file = join(this.#home, "vnc.json");
    if (existsSync(file)) return this.#state().port;
    let port = FIRST_PORT;
    while (port < FIRST_PORT + 90 && (await listening(port))) port++;
    writeFileSync(file, `${JSON.stringify({ port } satisfies State)}\n`);
    return port;
  }

  /** VNC uses 8 bytes of a password: https://github.com/rfbproto/rfbproto/blob/3e750973cfce804d2885e6c44127dc5727f1a211/rfbproto.rst?plain=1#L483-L486 */
  #password(): string {
    const file = join(this.#secrets, VNC_PASSWORD_FILE);
    try {
      return readSecrets(file, ["VNC_PASSWORD"]).VNC_PASSWORD!;
    } catch {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
      const password = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
      writeSecrets(file, { VNC_PASSWORD: password });
      return password;
    }
  }

  async #start(): Promise<VncMode> {
    if (process.platform !== "win32") throw new VncError("Pots runs a VNC server of its own only on Windows");
    const files = await this.#ultraVnc();
    const port = await this.#choosePort();
    const settings = ultraVncSettings({ port, password: this.#password() });
    if (await this.#serviceReady(settings, files)) {
      if ((await serviceState()) === STOP_PENDING) await waitState(STOPPED);
      const started = await sc(["start", VNC_SERVICE]);
      // 1056 is ERROR_SERVICE_ALREADY_RUNNING: https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1000-1299-
      if (started.code !== 0 && started.code !== 1056) throw new VncError(`Windows did not start Pots' VNC service (${VNC_SERVICE}): ${started.text.trim()}`);
      try {
        await waitListening(port, LISTEN_MS);
      } catch (error) {
        await stopService(this.#print);
        throw error;
      }
      this.#print("VNC server started", { mode: "service", port });
      return "service";
    }
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const ini = join(this.#dir, "ultravnc.ini");
    writeFileSync(ini, settings, { mode: 0o600 });
    const child = spawn(join(files, "winvnc.exe"), ["-config", ini, "-run"], { cwd: files, stdio: "ignore", windowsHide: true });
    this.#portable = child;
    if (child.pid !== undefined) writeFileSync(join(this.#dir, "portable.pid"), String(child.pid));
    let exited: string | undefined;
    child.once("exit", (code) => {
      exited = `Pots' VNC server (UltraVNC) ended at once, with exit code ${code}`;
      if (this.#portable === child) this.#portable = undefined;
    });
    child.once("error", (error) => (exited = `Pots' VNC server (UltraVNC) did not start: ${error.message}`));
    try {
      await waitListening(port, LISTEN_MS, () => exited);
    } catch (error) {
      await this.#killPortable();
      throw error;
    }
    this.#print("VNC server started", { mode: "portable", port });
    return "portable";
  }

  async #serviceReady(settings: string, files: string): Promise<boolean> {
    const installedHashFile = join(this.#dir, "service.sha256");
    const wanted = sha256(Buffer.from(`${ULTRAVNC_VERSION}\n${settings}`));
    const program = join(serviceDir(), "winvnc.exe");
    const installed = (await serviceState()) !== undefined && existsSync(program) && sha256(readFileSync(program)) === ULTRAVNC.files["x64/winvnc.exe"];
    if (installed && readText(installedHashFile) === wanted) return true;
    if (!adminAvailable()) return false;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const script = join(this.#dir, "install-service.ps1");
    const temp = join(this.#dir, `${VNC_SERVICE}.${randomBytes(6).toString("hex")}.ini`);
    writeFileSync(script, serviceScript());
    writeFileSync(temp, settings, { mode: 0o600 });
    const hashes = Object.entries(ULTRAVNC.files)
      .map(([path, hash]) => `${baseName(path)}=${hash.toUpperCase()}`)
      .join(",");
    let output = "";
    const collect = (chunk: Buffer) => (output += chunk.toString("utf8"));
    try {
      const code = await runAsAdmin([system32("WindowsPowerShell\\v1.0\\powershell.exe"), ...powershellFile(script, { Source: files, Settings: temp, Hashes: hashes })], {
        out: collect,
        err: collect,
      });
      if (code !== 0 || !output.includes("installed")) throw new VncError(`installing Pots' VNC service failed: ${output.trim().slice(-600) || `exit code ${code}`}`);
    } finally {
      rmSync(temp, { force: true });
    }
    writeFileSync(installedHashFile, `${wanted}\n`);
    this.#print("VNC service installed", { service: VNC_SERVICE, version: ULTRAVNC_VERSION });
    return true;
  }

  async close(): Promise<void> {
    clearTimeout(this.#stopTimer);
    this.#users = 0;
    await this.#stop();
  }

  async #stop(): Promise<void> {
    if (this.#users > 0 || !this.#running) return;
    const running = this.#running;
    this.#running = undefined;
    await this.#serial(async () => {
      const mode = await running.catch(() => undefined);
      if (mode === "service") await stopService(this.#print);
      else if (mode === "portable") await this.#killPortable();
    });
  }

  async #killPortable(): Promise<void> {
    const pid = this.#portable?.pid;
    this.#portable = undefined;
    if (pid !== undefined) await execFileAsync(system32("taskkill.exe"), ["/F", "/T", "/PID", String(pid)], { windowsHide: true }).catch(() => {});
    rmSync(join(this.#dir, "portable.pid"), { force: true });
    this.#print("VNC server stopped", { mode: "portable" });
  }
}

const STOPPED = 1;
const STOP_PENDING = 3;
const RUNNING = 4;

async function serviceState(): Promise<number | undefined> {
  const query = await sc(["query", VNC_SERVICE]);
  if (query.code !== 0) return undefined;
  const state = /STATE\s*:\s*(\d+)/.exec(query.text)?.[1];
  return state === undefined ? undefined : Number(state);
}

async function waitState(wanted: number, ms = LISTEN_MS): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const state = await serviceState();
    if (state === wanted || state === undefined) return state === wanted;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function stopService(print: (message: string, data?: Record<string, unknown>) => void): Promise<void> {
  const stopped = await sc(["stop", VNC_SERVICE]);
  // 1062 is ERROR_SERVICE_NOT_ACTIVE: https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1000-1299-
  if (stopped.code !== 0 && stopped.code !== 1062) print("could not stop Pots' VNC service", { error: stopped.text.trim() });
  else if (await waitState(STOPPED)) print("VNC server stopped", { mode: "service" });
  else print("Pots' VNC service did not stop in time", { service: VNC_SERVICE });
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

export async function removeVncService(home = POTS_HOME): Promise<boolean> {
  if ((await serviceState()) === undefined && !existsSync(serviceDir())) return true;
  if (!adminAvailable()) return false;
  const dir = join(home, "vnc");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const script = join(dir, "remove-service.ps1");
  writeFileSync(script, removalScript());
  let output = "";
  const code = await runAsAdmin([system32("WindowsPowerShell\\v1.0\\powershell.exe"), ...powershellFile(script)], {
    out: (chunk) => (output += chunk.toString("utf8")),
    err: () => {},
  }).catch(() => 1);
  rmSync(join(dir, "service.sha256"), { force: true });
  return code === 0 && output.includes("removed");
}
