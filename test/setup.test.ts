import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gatewayPipe } from "../src/core/home.ts";
import { hasDesktop } from "../src/cli/page-link.ts";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";

// The setup page from outside, against a real gateway: pots init asks the gateway's control endpoint for a link, and the
// browser makes the bot on the page; the gateway writes its folder and starts it at once, in its own process.

let model: FakeModel;
let gateway: TestGateway;

beforeAll(async () => {
  model = await startFakeModel();
  gateway = new TestGateway({ model });
  writeFileSync(join(gateway.home, "settings.json"), JSON.stringify({ publicUrl: "https://pages.example.test/" }));
  await gateway.start();
}, 60_000);

afterAll(async () => {
  await gateway?.dispose();
  await model?.close();
});

/** A request to the gateway's control endpoint. */
function control(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const socket = process.platform === "win32" ? gatewayPipe(Number(readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim())) : join(gateway.home, "gateway.sock");
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: payload ? { "content-type": "application/json" } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const port = () => (JSON.parse(readFileSync(join(gateway.home, "settings.json"), "utf8")) as { pagePort: number }).pagePort;

/** The browser on this computer. */
function page(method: string, path: string, options: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { origin: `http://127.0.0.1:${port()}` };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.cookie) headers.cookie = options.cookie;
    const req = request({ host: "127.0.0.1", port: port(), method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown = {};
        try {
          json = JSON.parse(text);
        } catch {
          // HTML
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

describe("the setup page", { timeout: 120_000 }, () => {
  it("makes a bot that the gateway starts at once", async () => {
    const link = await control("POST", "/setup/link", { local: true, language: "pt" });
    expect(link.status).toBe(200);
    expect(link.body.result).toMatchObject({ via: "local", url: expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:${port()}/i/[A-Za-z0-9_-]{24}/$`)) });
    const path = new URL(link.body.result.url).pathname;
    expect((await page("GET", path)).status).toBe(200);
    const start = await page("POST", `${path}start`, { body: {} });
    expect(start.json).toMatchObject({ ok: true, login: expect.any(String) });
    const cookie = String(start.headers["set-cookie"]).split(";")[0]!;
    // The login link it made is the setup store's, at /g/ of the same server.
    expect((await page("GET", `/g/${start.json.login}/state`)).json).toMatchObject({ state: "open" });
    expect((await page("POST", `${path}try`, { body: { model: "fake/coworker" }, cookie })).json).toMatchObject({ ok: true, model: "fake/coworker" });
    const made = await page("POST", `${path}create`, { body: { name: "Ada", model: "fake/coworker" }, cookie });
    expect(made.json).toMatchObject({ ok: true, bot: { id: "ada", name: "Ada" }, chat: expect.stringMatching(/^\.\.\/\.\.\/c\/[A-Za-z0-9_-]{24}\/$/), handoff: expect.any(String) });
    // Reloading after creation can finish the hand-off. The code only travels in the owner's state response.
    const resume = await page("GET", path, { cookie });
    expect(resume.text).toContain('id="resume"');
    expect(resume.text).not.toContain(made.json.handoff);
    expect((await page("GET", path)).text).not.toContain('id="resume"');
    expect((await page("GET", `${path}state`)).json.bot).toBeUndefined();
    expect((await page("GET", `${path}state`, { cookie })).json.bot).toEqual({ ...made.json.bot, chat: made.json.chat, handoff: made.json.handoff });
    // It runs now, with no wait for the gateway's next scan, and greets in the language of the page.
    expect(gateway.pots("status")).toMatch(/^ada: Ada, fake\/coworker, /m);
    // The bot takes its first wake from first-wake.md; it greets in the language of the page.
    await waitFor(() => model.requests.some((each) => JSON.stringify(each).includes("They set you up in Brazilian Portuguese")), { what: "the new bot's first wake" });
    // The page moves to the bot's chat link with the hand-off code, in one step, and talks in the bot's terminal DM.
    const chat = new URL(made.json.chat, `http://127.0.0.1${path}`).pathname;
    const chatStart = await page("POST", `${chat}start`, { body: { handoff: made.json.handoff } });
    expect(chatStart.json).toMatchObject({ ok: true });
    const chatCookie = String(chatStart.headers["set-cookie"]).split(";")[0]!;
    const state = await page("GET", `${chat}state`, { cookie: chatCookie });
    expect(state.json).toMatchObject({ ok: true, status: { running: true, channels: [] } });
    expect((await page("POST", `${chat}send`, { body: { id: "first", text: "Olá, Ada" }, cookie: chatCookie })).json).toMatchObject({ ok: true });
    await waitFor(() => model.requests.some((each) => JSON.stringify(each).includes("Olá, Ada")), { what: "the message from the chat page" });
    // The bot made the link: pots page list shows it.
    expect(gateway.pots("page", "list", "--bot", "ada")).toContain("/c/");
  });
});

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const BROWSER = fileURLToPath(new URL("./support/setup-browser.ts", import.meta.url));
const python = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;

// pots init in a pseudo-terminal: each step waits until the screen shows a text, then runs a command (the browser).
const DRIVER = `
import json, os, pty, select, subprocess, sys, time
steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
screen = b""
def read_until(text, seconds=20):
    global screen
    end = time.time() + seconds
    while text.encode() not in screen and time.time() < end:
        if select.select([fd], [], [], 0.1)[0]:
            try: screen += os.read(fd, 65536)
            except OSError: break
for wait, command in steps:
    read_until(wait)
    if command:
        try: screen += subprocess.run(command, capture_output=True, timeout=30).stdout
        except subprocess.TimeoutExpired as e: screen += (e.stdout or b"") + b"<<browser timed out>>"
read_until("never", 1)
try: os.kill(pid, 9)
except OSError: pass
sys.stdout.write(screen.decode(errors="replace"))
`;

describe("pots init on this computer", { timeout: 120_000 }, () => {
  it("opens the setup page in this computer's browser, with no token in the browser's command line, and says when the bot is made", async () => {
    expect(hasDesktop({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(hasDesktop({}, "linux")).toBe(false);
    expect(hasDesktop({ DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4" }, "linux")).toBe(false);
    expect(hasDesktop({}, "darwin")).toBe(true);
    if (!python) return;
    const steps = [
      ["Do not share it", [process.execPath, BROWSER, gateway.home, "fake/coworker", "Bea"]],
      ["Bea is made", null],
    ];
    // The gateway of this test runs, so pots init installs no service. Were it not found, the service commands of this
    // computer stay out of reach: they would replace the real gateway.
    const bin = join(gateway.home, "no-service-bin");
    mkdirSync(bin, { recursive: true });
    for (const command of ["systemctl", "sudo", "loginctl", "launchctl", "systemd-run"]) {
      writeFileSync(join(bin, command), `#!/bin/sh\necho "${command} is not for this test" >&2\nexit 1\n`);
      chmodSync(join(bin, command), 0o755);
    }
    // The browser opener of this computer (xdg-open, or open on macOS): it writes down what it was given.
    const opened = join(gateway.home, "opened.txt");
    for (const command of ["xdg-open", "open"]) {
      writeFileSync(join(bin, command), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${opened}"\n`);
      chmodSync(join(bin, command), 0o755);
    }
    const env = { ...process.env, HOME: join(gateway.home, "user"), PATH: `${bin}:${process.env.PATH}`, POTS_HOME: gateway.home, PI_CODING_AGENT_DIR: join(gateway.home, "pi"), DISPLAY: ":0", SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", BROWSER: "", LC_ALL: "en_US.UTF-8", NO_COLOR: "1" };
    // Not spawnSync: the fake model answers from this process, so it must keep running while the page tries the model.
    const driver = spawn("python3", ["-c", DRIVER, JSON.stringify(steps), process.execPath, POTS, "init"], { env, timeout: 100_000 });
    let screen = "";
    driver.stdout.on("data", (chunk: Buffer) => (screen += chunk.toString("utf8")));
    await new Promise((resolve) => driver.on("close", resolve));
    expect(screen).toContain("Opening the setup page in your browser.");
    expect(screen).toContain('"made":true');
    expect(screen).toContain("Bea is made and runs. It talks with you on the page; pots chat shows the same chat here.");
    // The browser got a file that only this user can read, which sends it on to the link.
    const opener = readdirSync(join(gateway.home, "setup")).find((each) => each.startsWith("open-"))!;
    if (process.platform !== "win32") expect(statSync(join(gateway.home, "setup", opener)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(gateway.home, "setup", opener), "utf8")).toMatch(/http-equiv="refresh" content="0;url=http:\/\/127\.0\.0\.1:\d+\/i\/[A-Za-z0-9_-]{24}\/"/);
    // The opener got that file and nothing else: the link's token is not in its arguments.
    expect(readFileSync(opened, "utf8").trim().split("\n")).toEqual([pathToFileURL(join(gateway.home, "setup", opener)).href]);
    expect(gateway.pots("status")).toMatch(/^bea: Bea, fake\/coworker, /m);
  });
});


// A gateway that takes long to start, as on some Windows computers (more than 20 seconds there): its page server starts
// only once the test writes this file. A preload holds up that step, which waits without holding up the process.
const HOST = new URL("../src/pages/host.ts", import.meta.url).href;
const slowStart = (go: string) =>
  `data:text/javascript,${encodeURIComponent(
    `import { existsSync } from "node:fs"; const { PageHost } = await import(${JSON.stringify(HOST)}); const start = PageHost.prototype.start; PageHost.prototype.start = async function (...args) { while (!existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 100)); return start.apply(this, args); };`,
  )}`;

describe.runIf(process.platform !== "win32")("a gateway that is still loading", { timeout: 120_000 }, () => {
  /** A gateway in a home of its own, whose page server starts late. */
  function slowGateway() {
    const home = mkdtempSync(join(tmpdir(), "pots-slow-"));
    writeFileSync(join(home, "settings.json"), JSON.stringify({ publicUrl: "https://pages.example.test/" }));
    const env = { ...process.env, POTS_HOME: home, PI_CODING_AGENT_DIR: join(home, "pi"), NO_COLOR: "1", LC_ALL: "en_US.UTF-8" };
    const go = join(home, "go");
    const child = spawn(process.execPath, ["--import", slowStart(go), POTS, "start"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (chunk: Buffer) => (log += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString("utf8")));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    return { home, env, child, exited, load: () => writeFileSync(go, ""), log: () => log, call: (method: string, path: string) => controlOf(join(home, "gateway.sock"), method, path) };
  }

  it("makes itself known at once, says it is starting, and pots init waits for it and says so", async () => {
    const gateway = slowGateway();
    try {
      await waitFor(() => existsSync(join(gateway.home, "gateway.pid")) && existsSync(join(gateway.home, "gateway.sock")), { what: "the process ID and the control endpoint" });
      expect(gateway.log()).not.toContain('"message":"started"');
      expect((await gateway.call("GET", "/version")).body).toMatchObject({ ok: true });
      expect((await gateway.call("GET", "/setup/address")).body).toEqual({ ok: false, error: "Pots is starting", code: "starting" });
      // --link without a terminal: the link for another device, once the gateway runs.
      const init = spawn(process.execPath, [POTS, "init", "--link"], { env: gateway.env, stdio: ["ignore", "pipe", "pipe"] });
      let screen = "";
      init.stdout.on("data", (chunk: Buffer) => (screen += chunk.toString("utf8")));
      init.stderr.on("data", (chunk: Buffer) => (screen += chunk.toString("utf8")));
      try {
        await waitFor(() => screen.includes("The Pots service is starting. On some computers this takes a minute."), { timeout: 30_000, what: "pots init saying that the service is starting" });
        // Still waiting, past the 10 seconds after which it gave up before.
        await sleep(11_000);
        expect(init.exitCode).toBe(null);
        expect(screen).not.toContain("pages.example.test");
        gateway.load();
        await waitFor(() => screen.includes("https://pages.example.test/i/"), { timeout: 60_000, what: "the setup link" });
      } finally {
        init.kill();
      }
      expect(screen).not.toContain("First Pots starts its background service");
      expect(gateway.log()).toContain('"message":"started"');
    } finally {
      gateway.child.kill();
      await gateway.exited;
      rmSync(gateway.home, { recursive: true, force: true });
    }
  });

  it("stops when it is asked to while it starts", async () => {
    const gateway = slowGateway();
    try {
      await waitFor(() => existsSync(join(gateway.home, "gateway.sock")), { what: "the control endpoint" });
      // Its page server would start after the stop: the stop ends the start where it is.
      setTimeout(gateway.load, 2_000);
      expect((await gateway.call("POST", "/stop")).body).toEqual({ ok: true, result: "stopping" });
      expect(await gateway.exited).toBe(0);
      expect(gateway.log()).toContain('"signal":"stop request"');
      expect(gateway.log()).not.toContain('"message":"started"');
      expect(existsSync(join(gateway.home, "gateway.pid"))).toBe(false);
    } finally {
      gateway.child.kill();
      rmSync(gateway.home, { recursive: true, force: true });
    }
  });
});

/** A request to a gateway's control endpoint at this socket. */
function controlOf(socket: string, method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end();
  });
}
