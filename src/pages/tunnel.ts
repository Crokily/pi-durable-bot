import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { request, within } from "../core/request.ts";
import type { Print } from "../gateway/config.ts";
import { type Download, downloaded } from "./cloudflared.ts";

const ADDRESS = /https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com/;
/** cloudflared logs this once a connection is registered: https://github.com/cloudflare/cloudflared/blob/2026.10.7/connection/observer.go#L64 */
const CONNECTED = /Registered tunnel connection/;
const TAIL_LINES = 8;
const QUICK_EXIT_MS = 5_000;
const QUICK_EXITS = 3;

function tunnelProblem(tail: readonly string[], ended?: string): string {
  const text = tail.join("\n");
  if (/\b429\b|Too Many Requests/i.test(text)) return "Cloudflare refused a new Quick Tunnel for now (too many requests); try again in a few minutes";
  if (/no such host|dial tcp|i\/o timeout|network is unreachable|connection refused/i.test(text)) return "cloudflared could not reach Cloudflare: is this computer online?";
  return ended ? `cloudflared ended at once (${ended})` : "cloudflared gave no address; try again in a minute";
}

export class StillDownloading extends Error {
  readonly controlCode = "downloading";
  constructor(download: Download) {
    super(`cloudflared, the program that makes the link, is still downloading (${downloaded(download)}); try again in a minute`);
  }
}

export interface TunnelOptions {
  readonly target: string;
  readonly home: string;
  readonly program: (get: { readonly signal: AbortSignal; readonly progress: (download: Download) => void }) => Promise<readonly string[]>;
  readonly print: Print;
  readonly backoff?: { readonly firstMs: number; readonly maxMs: number; readonly resetAfterMs: number };
  readonly downloadWaitMs?: number;
  readonly startTimeoutMs?: number;
  readonly ready?: (address: string) => Promise<void>;
  readonly platform?: NodeJS.Platform;
}

export type TunnelState = "off" | "starting" | "ready" | "waiting";

const DEFAULT_BACKOFF = { firstMs: 1_000, maxMs: 60_000, resetAfterMs: 60_000 };
const DNS_WAIT_MS = 20_000;
const DOWNLOAD_WAIT_MS = 45_000;
const RETRY_NOTE_MS = 10 * 60_000;
const DNS_RECHECK_MS = 30_000;

const retryNote = (now = Date.now()) => ({ until: now + RETRY_NOTE_MS, checkAfter: now + DNS_RECHECK_MS });

/** Both give JSON: https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/ and https://developers.google.com/speed/public-dns/docs/doh/json */
const DNS_OVER_HTTPS = ["https://1.1.1.1/dns-query", "https://8.8.8.8/resolve"];
const DNS_REQUEST_MS = 5_000;
/** https://www.iana.org/assignments/dns-parameters/dns-parameters.xhtml */
const NO_ERROR = 0;
const NO_SUCH_NAME = 3;
const A_RECORD = 1;

async function publicDnsHas(host: string, leftMs: number): Promise<boolean | undefined> {
  const end = Date.now() + leftMs;
  for (const server of DNS_OVER_HTTPS) {
    try {
      const signal = within(Math.max(0, Math.min(DNS_REQUEST_MS, end - Date.now())));
      const response = await request(`${server}?name=${host}&type=A`, { headers: { accept: "application/dns-json" }, signal });
      const { Status, Answer = [] } = (await response.json()) as { Status: number; Answer?: { type: number }[] };
      if (Status === NO_ERROR || Status === NO_SUCH_NAME) return Answer.some(({ type }) => type === A_RECORD);
    } catch {
    }
  }
  return undefined;
}

/**
 * Resolvers cache a "not found" answer for a time: https://www.rfc-editor.org/rfc/rfc2308
 * Clash answers plain DNS itself, with a made-up address for each name: https://wiki.metacubex.one/en/config/dns/#enhanced-mode
 */
export async function inPublicDns(address: string, { silentMs = DNS_WAIT_MS, notFoundMs = 2 * DNS_WAIT_MS } = {}): Promise<void> {
  const host = new URL(address).hostname;
  const asked = Date.now();
  let notFound = false;
  const left = () => asked + (notFound ? notFoundMs : silentMs) - Date.now();
  while (left() > 0) {
    const there = await publicDnsHas(host, left());
    if (there) return;
    if (there === false) notFound = true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(notFound ? `public DNS does not have ${host} yet` : "no public DNS server answered over HTTPS");
}

/** With no config file given, cloudflared looks for one in ~/.cloudflared, /etc/cloudflared and more: https://github.com/cloudflare/cloudflared/blob/2026.10.7/config/configuration.go#L24-L36 */
const CONFIG = "# Written by Pots for its Cloudflare Quick Tunnel, so cloudflared reads no other config file.\nno-autoupdate: true\n";

export class QuickTunnel {
  readonly #options: TunnelOptions;
  readonly #backoff: { firstMs: number; maxMs: number; resetAfterMs: number };
  readonly #configFile: string;
  readonly #pidFile: string;
  #state: TunnelState = "off";
  #address: string | undefined;
  #pending: string | undefined;
  #confirming: { address: string } | undefined;
  #retryNote: ReturnType<typeof retryNote> | undefined;
  #child: ChildProcess | undefined;
  #exited: Promise<void> = Promise.resolve();
  #supervising: Promise<void> | undefined;
  #download: Download | undefined;
  #program: Promise<readonly string[]> | undefined;
  readonly #stop = new AbortController();
  #error: string | undefined;
  #tail: string[] = [];
  #waiters = new Set<{ resolve: (address: string) => void; reject: (error: Error) => void }>();
  #endPause: (() => void) | undefined;
  #connected: (() => void) | undefined;

  constructor(options: TunnelOptions) {
    this.#options = options;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#configFile = join(options.home, "cloudflared.yml");
    this.#pidFile = join(options.home, "cloudflared.pid");
  }

  get address(): string | undefined {
    return this.#address;
  }

  get showRetryNote(): boolean {
    return Date.now() < (this.#retryNote?.until ?? 0);
  }

  status(): { state: TunnelState; address?: string; error?: string } {
    return { state: this.#state, ...(this.#address ? { address: this.#address } : {}), ...(this.#error ? { error: this.#error } : {}) };
  }

  get download(): Download | undefined {
    return this.#download;
  }

  async ensure(): Promise<string> {
    this.#stop.signal.throwIfAborted();
    if (!this.#address) {
      this.#supervising ??= this.#supervise().finally(() => (this.#supervising = undefined));
      if (this.#program) await this.#waitForProgram(this.#program);
      this.#stop.signal.throwIfAborted();
    }
    if (!this.#address) return this.#waitForAddress();
    this.#recheckDns(this.#address);
    return this.#address;
  }

  async #waitForProgram(program: Promise<unknown>): Promise<void> {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(new StillDownloading(this.#download ?? { received: 0 })), this.#options.downloadWaitMs ?? DOWNLOAD_WAIT_MS);
    await Promise.race([program, late.promise]).finally(() => clearTimeout(timer));
  }

  #waitForAddress(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const waiter = {
        resolve: (address: string) => {
          clearTimeout(timer);
          resolve(address);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timeout = this.#options.startTimeoutMs ?? 60_000;
      const timer = setTimeout(() => {
        const connected = this.#confirming?.address;
        if (connected && connected === this.#pending) {
          this.#giveAddress(connected, "the time to confirm public DNS ran out");
          return;
        }
        this.#waiters.delete(waiter);
        this.#options.print("quick tunnel had no address in time", { seconds: Math.round(timeout / 1000), cloudflared: this.#tail.join("\n") });
        reject(new Error(`the Cloudflare Quick Tunnel had no address after ${Math.round(timeout / 1000)} seconds: ${tunnelProblem(this.#tail)}`));
      }, timeout);
      this.#waiters.add(waiter);
    });
  }

  async stop(): Promise<void> {
    this.#stop.abort(new Error("the gateway is stopping"));
    this.#endPause?.();
    for (const waiter of this.#waiters) waiter.reject(new Error("the gateway is stopping"));
    this.#waiters.clear();
    const child = this.#child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      const killed = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await this.#exited;
      clearTimeout(killed);
    }
    await this.#supervising;
    this.#state = "off";
  }

  async #supervise(): Promise<void> {
    let pause = this.#backoff.firstMs;
    let quickExits = 0;
    while (!this.#stop.signal.aborted) {
      let command: readonly string[];
      try {
        this.#program = this.#options.program({ signal: this.#stop.signal, progress: (download) => (this.#download = download) });
        command = await this.#program;
      } catch (error) {
        if (this.#stop.signal.aborted) return;
        this.#fail(error instanceof Error ? error.message : String(error));
        this.#state = "off";
        return;
      } finally {
        this.#program = undefined;
        this.#download = undefined;
      }
      if (this.#stop.signal.aborted) return;
      const started = Date.now();
      let hadAddress = false;
      const code = await this.#run(command, () => (hadAddress = true));
      this.#address = undefined;
      this.#pending = undefined;
      this.#confirming = undefined;
      this.#retryNote = undefined;
      if (this.#stop.signal.aborted) return;
      if (Date.now() - started >= this.#backoff.resetAfterMs) pause = this.#backoff.firstMs;
      quickExits = !hadAddress && Date.now() - started < QUICK_EXIT_MS ? quickExits + 1 : 0;
      this.#error = `cloudflared ended (${code}); starting it again`;
      this.#options.print("quick tunnel ended", { exit: code, again: pause, ...(hadAddress ? {} : { cloudflared: this.#tail.join("\n") }) });
      if (quickExits >= QUICK_EXITS && this.#waiters.size > 0) this.#fail(tunnelProblem(this.#tail, code));
      this.#state = "waiting";
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        this.#endPause = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#endPause = undefined;
      pause = Math.min(pause * 2, this.#backoff.maxMs);
    }
  }

  #run(command: readonly string[], connected: () => void): Promise<string> {
    this.#connected = connected;
    this.#state = "starting";
    this.#tail = [];
    stopLeftoverTunnel(this.#options.home, this.#options.print, this.#child?.pid);
    writeFileSync(this.#configFile, CONFIG);
    // cloudflared's default transport is QUIC, over UDP: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/configure-tunnels/cloudflared-parameters/run-parameters/#protocol
    const protocol = (this.#options.platform ?? process.platform) === "win32" ? ["--protocol", "http2"] : [];
    const args = [...command.slice(1), "tunnel", "--no-autoupdate", "--config", this.#configFile, "--url", this.#options.target, "--metrics", "127.0.0.1:0", ...protocol];
    // cloudflared takes its flags from TUNNEL_* environment variables too: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/configure-tunnels/cloudflared-parameters/run-parameters/
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("TUNNEL_")));
    let child: ChildProcess;
    try {
      child = spawn(command[0]!, args, { stdio: ["ignore", "pipe", "pipe"], env, windowsHide: true });
    } catch (error) {
      return Promise.resolve(`could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#child = child;
    const ended = new Promise<string>((resolve) => {
      child.once("error", (error) => resolve(`could not start: ${error.message}`));
      child.once("close", (code, signal) => resolve(signal ? `signal ${signal}` : `exit code ${code}`));
    });
    this.#exited = ended.then(() => undefined);
    if (child.pid !== undefined) writeFileSync(this.#pidFile, `${child.pid}\n${this.#configFile}\n`);
    for (const stream of [child.stdout!, child.stderr!]) createInterface({ input: stream }).on("line", (line) => this.#line(line));
    return ended.then((how) => {
      this.#child = undefined;
      try {
        if (readFileSync(this.#pidFile, "utf8").startsWith(`${child.pid}\n`)) unlinkSync(this.#pidFile);
      } catch {
      }
      return how;
    });
  }

  #line(line: string): void {
    this.#tail.push(line);
    if (this.#tail.length > TAIL_LINES) this.#tail.shift();
    const address = ADDRESS.exec(line)?.[0];
    if (address) {
      if (this.#address && address !== this.#address) {
        this.#address = address;
        this.#retryNote = retryNote();
        this.#options.print("quick tunnel address changed", { address });
      } else if (!this.#address) this.#pending = address;
    }
    if (CONNECTED.test(line) && this.#pending && !this.#address && this.#confirming?.address !== this.#pending) {
      const address = this.#pending;
      const check = { address };
      this.#confirming = check;
      void (this.#options.ready ?? inPublicDns)(address)
        .then(() => undefined, String)
        .then((problem) => {
          if (this.#confirming !== check) return;
          this.#confirming = undefined;
          if (this.#stop.signal.aborted) return;
          if (this.#address === address && problem === undefined) this.#retryNote = undefined;
          else if (this.#pending === address && !this.#address) this.#giveAddress(address, problem);
        });
    }
  }

  #giveAddress(address: string, problem?: string): void {
    this.#address = address;
    this.#retryNote = problem === undefined ? undefined : retryNote();
    this.#pending = undefined;
    this.#state = "ready";
    this.#error = undefined;
    if (problem !== undefined) this.#options.print("quick tunnel connected; its address may not open yet", { address, problem });
    else this.#options.print("quick tunnel ready", { address });
    this.#connected?.();
    for (const waiter of this.#waiters) waiter.resolve(address);
    this.#waiters.clear();
  }

  #recheckDns(address: string): void {
    const note = this.#retryNote;
    if (!note || this.#confirming) return;
    const now = Date.now();
    if (now >= note.until) {
      this.#retryNote = undefined;
      return;
    }
    if (now < note.checkAfter) return;
    note.checkAfter = now + DNS_RECHECK_MS;
    void publicDnsHas(new URL(address).hostname, 2 * DNS_REQUEST_MS).then((answer) => {
      if (this.#address !== address || this.#retryNote !== note) return;
      if (answer === true) this.#retryNote = undefined;
      else if (answer === false) note.until = Date.now() + RETRY_NOTE_MS;
    });
  }

  #fail(error: string): void {
    this.#error = error;
    this.#options.print("quick tunnel failed", { error, ...(this.#tail.length > 0 ? { cloudflared: this.#tail.join("\n") } : {}) });
    for (const waiter of this.#waiters) waiter.reject(new Error(error));
    this.#waiters.clear();
  }
}

export function stopLeftoverTunnel(home: string, print: Print, except?: number): void {
  const pidFile = join(home, "cloudflared.pid");
  if (!existsSync(pidFile)) return;
  try {
    const [pidText, config] = readFileSync(pidFile, "utf8").split("\n");
    const pid = Number(pidText);
    if (Number.isInteger(pid) && pid > 0 && config && pid !== except && pid !== process.pid) {
      const command =
        process.platform === "win32"
          ? execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 5_000, windowsHide: true })
          : execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
      const ours = process.platform === "win32" ? /cloudflared/i.test(command) : command.includes(config) && command.includes("cloudflared");
      if (ours) {
        process.kill(pid);
        print("stopped a quick tunnel left from before", { pid });
      }
    }
  } catch {
  }
  try {
    unlinkSync(pidFile);
  } catch {
  }
}
