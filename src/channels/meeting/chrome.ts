import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, readlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { request, within } from "../../core/request.ts";

export const SHOWN_MARK = "[shown in the call]";

const NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
const PLACES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
  win32: [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].flatMap((dir) => (dir ? [join(dir, "Google", "Chrome", "Application", "chrome.exe")] : [])),
};
const START_MS = 30_000;
const RELEASE_MS = 10_000;
// With a session bus, Chrome moves itself out of the scope it was started in: https://chromium.googlesource.com/chromium/src/+/refs/tags/140.0.7339.1/components/dbus/xdg/systemd.cc
const NO_SESSION_BUS = "DBUS_SESSION_BUS_ADDRESS=disabled:";
const ANSWER_MS = 60_000;
// Started as administrator, Chrome starts itself again without those rights and ends: https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/chrome/app/chrome_main_delegate.cc#298
const AS_STARTED = "--do-not-de-elevate";

function findChrome(path = process.env.PATH ?? ""): string | undefined {
  const onPath = process.platform === "win32" ? [] : NAMES.flatMap((name) => path.split(delimiter).map((dir) => join(dir, name)));
  return [...(PLACES[process.platform] ?? []), ...onPath].find((file) => existsSync(file));
}

type Params = Record<string, unknown>;

interface Exception {
  readonly text: string;
  readonly exception?: { readonly description?: string };
}

// FLAKE PROBE (c1455): Chrome's own stderr and the processes of the profile, printed when something goes wrong.
let probeLog: string | undefined;
let probeProfile: string | undefined;
const probeEvents: string[] = [];
function note(line: string): void {
  probeEvents.push(`${new Date().toISOString().slice(11, 23)} ${line.slice(0, 300)}`);
  if (probeEvents.length > 120) probeEvents.shift();
}
export function probe(why: string): void {
  const tail = probeLog && existsSync(probeLog) ? readFileSync(probeLog, "utf8").split("\n").slice(-60).join("\n") : "(no log)";
  let lock = "(none)";
  try {
    lock = probeProfile ? readlinkSync(join(probeProfile, "SingletonLock")) : "(no profile)";
  } catch (error) {
    lock = String(error);
  }
  const ps = process.platform === "win32" ? "" : spawnSync("ps", ["-Ao", "pid,ppid,stat,etime,pcpu,rss,command"], { encoding: "utf8" }).stdout.split("\n").filter((l) => /[Cc]hrom|Xvfb/.test(l)).map((l) => l.slice(0, 260)).join("\n");
  const x = process.platform === "linux" ? spawnSync("sh", ["-c", "ls -la /tmp/.X11-unix; uptime; free -m"], { encoding: "utf8" }).stdout : spawnSync("sh", ["-c", "uptime; vm_stat | head -8"], { encoding: "utf8" }).stdout;
  process.stderr.write(`\n===== FLAKE PROBE: ${why} at ${new Date().toISOString()}\n--- CDP timeline:\n${probeEvents.join("\n")}\n--- SingletonLock: ${lock}\n--- chrome stderr (${probeLog}):\n${tail}\n--- processes:\n${ps}\n--- system:\n${x}\n===== END PROBE\n`);
}

export class Tab {
  readonly target: string;
  readonly session: string;
  readonly #browser: Browser;

  constructor(browser: Browser, target: string, session: string) {
    this.#browser = browser;
    this.target = target;
    this.session = session;
  }

  send<T = Params>(method: string, params: Params = {}): Promise<T> {
    return this.#browser.send<T>(method, params, this.session);
  }

  async run<T = unknown>(expression: string, asPerson = true): Promise<T> {
    const answer = await this.send<{ result: { value?: T }; exceptionDetails?: Exception }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: asPerson });
    const failed = answer.exceptionDetails;
    if (failed) throw new Error(failed.exception?.description?.split("\n")[0] ?? failed.text);
    return answer.result.value as T;
  }
}

export class Browser {
  readonly #socket: WebSocket;
  readonly #waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>();
  #count = 0;
  #open = true;
  onEvent: (method: string, params: Params, session: string | undefined) => void = () => {};
  onClose: () => void = () => {};

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on("message", (data) => {
      const { id, error, result, method, params, sessionId } = JSON.parse(String(data)) as { id?: number; error?: { message: string }; result?: never; method?: string; params?: Params; sessionId?: string };
      note(id === undefined ? `event ${method} ${sessionId?.slice(0, 6) ?? "-"} ${JSON.stringify(params)}` : `answer ${id}${error ? ` error ${error.message}` : ""}`);
      if (id === undefined) return this.onEvent(method!, params ?? {}, sessionId);
      const waiting = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (error) waiting?.reject(new Error(error.message));
      else waiting?.resolve(result!);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      note("socket closed");
      this.#open = false;
      for (const { reject } of this.#waiting.values()) reject(new Error("the call's Chrome is gone"));
      this.#waiting.clear();
      this.onClose();
    });
  }

  static async connect(port: number): Promise<Browser> {
    const answer = await request(`http://127.0.0.1:${port}/json/version`, { signal: within(3_000) });
    const { webSocketDebuggerUrl } = (await answer.json()) as { webSocketDebuggerUrl: string };
    const socket = new WebSocket(webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    const browser = new Browser(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return browser;
  }

  send<T = Params>(method: string, params: Params = {}, sessionId?: string): Promise<T> {
    if (!this.#open) return Promise.reject(new Error("the call's Chrome is gone"));
    const id = ++this.#count;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        const targets = this.#open && method !== "Target.getTargets" ? Promise.race([this.send("Target.getTargets").then((t) => JSON.stringify(t)).catch((e: unknown) => String(e)), sleep(5_000, "(getTargets: no answer in 5 s)")]) : Promise.resolve("(not asked)");
        void targets.then((t) => {
          probe(`no answer to ${method} ${JSON.stringify(params).slice(0, 200)} session ${sessionId}; targets now: ${t}`);
          reject(new Error(`the call's Chrome did not answer ${method} within ${ANSWER_MS / 1_000} s`));
        });
      }, ANSWER_MS);
      const done = <A extends unknown[]>(end: (...args: A) => void) => (...args: A) => {
        clearTimeout(timer);
        end(...args);
      };
      this.#waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      note(`send ${id} ${method} ${sessionId?.slice(0, 6) ?? "-"} ${JSON.stringify(params).slice(0, 120)}`);
      this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async attach(target: string): Promise<Tab> {
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target, flatten: true });
    return new Tab(this, target, sessionId);
  }

  async newTab(background: boolean): Promise<Tab> {
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", background });
    return this.attach(targetId);
  }

  disconnect(): void {
    this.onClose = () => {};
    this.#socket.close();
  }

  async quit(): Promise<void> {
    this.onClose = () => {};
    await Promise.race([this.send("Browser.close").catch(() => {}), sleep(5_000, undefined, { ref: false })]);
    this.#socket.close();
  }
}

// A page sees navigator.webdriver = true when the port is given as 0: https://chromium.googlesource.com/chromium/src/+/refs/tags/140.0.7339.1/content/child/runtime_features.cc
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

// Chrome names the process that has the profile in this link, and on Windows keeps this file while it runs: https://chromium.googlesource.com/chromium/src/+/refs/tags/140.0.7339.1/chrome/browser/process_singleton_posix.cc
function inUse(profile: string): boolean {
  if (process.platform === "win32") return existsSync(join(profile, "lockfile"));
  try {
    const pid = Number(readlinkSync(join(profile, "SingletonLock")).split("-").pop());
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
}

export interface ChromeOptions {
  readonly profile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly flags: readonly string[];
  readonly outliving?: ((argv: readonly string[]) => readonly string[]) | undefined;
}

export async function startChrome({ profile, env, flags, outliving }: ChromeOptions): Promise<{ browser: Browser; port: number }> {
  const chrome = findChrome();
  if (!chrome) throw new Error("no Chrome on this computer: a call needs Google Chrome or Chromium");
  if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) throw new Error('no screen for the call\'s Chrome: start one, such as Xvfb, and name it in "screen" of bot.json, such as {"DISPLAY": ":99"}');
  for (const until = Date.now() + RELEASE_MS; inUse(profile) && Date.now() < until; ) await sleep(50);
  const port = await freePort();
  const argv = [
    chrome,
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-crash-restore-bubble",
    "--password-store=basic",
    "--window-size=1280,900",
    `--auto-select-tab-capture-source-by-title=${SHOWN_MARK}`,
    ...(process.platform === "darwin" ? [] : ["--auto-select-desktop-capture-source=Entire screen"]),
    "--disable-backgrounding-occluded-windows",
    ...(process.platform === "win32" ? [AS_STARTED] : []),
    ...flags,
    "about:blank",
  ];
  const [command, ...args] = outliving?.(["env", NO_SESSION_BUS, ...argv]) ?? argv;
  probeLog = `${profile}.stderr.log`;
  probeProfile = profile;
  const waitedFree = Date.now();
  const lockNow = inUse(profile);
  const out = openSync(probeLog, "a");
  note(`spawn Chrome on ${profile}; lock in use before: ${lockNow}`);
  const child: ChildProcess = spawn(command!, [...args.slice(0, -1), "--enable-logging=stderr", "--v=0", ...args.slice(-1)], { env, stdio: ["ignore", out, out], detached: true });
  let ended: string | undefined;
  child.once("error", (error) => (ended = error.message));
  child.once("exit", (code, signal) => {
    note(`Chrome ${child.pid} exit ${code} ${signal}`);
    ended ??= `it ended with code ${code}`;
  });
  child.unref();
  for (const until = Date.now() + START_MS; Date.now() < until; await sleep(100)) {
    const browser = await Browser.connect(port).catch(() => undefined);
    if (browser) {
      note(`connected to Chrome ${child.pid} after ${Date.now() - waitedFree} ms`);
      await browser.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
      return { browser, port };
    }
    if (ended) {
      probe(`Chrome did not start (${ended}); lock in use just before spawn: ${lockNow} (${waitedFree})`);
      throw new Error(`the call's Chrome did not start (${ended}). Is its profile open in another Chrome? ${profile}`);
    }
  }
  throw new Error(`the call's Chrome did not start within ${START_MS / 1_000} s`);
}
