import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { firefox, webkit } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { gatewayPipe } from "../src/core/home.ts";
import { hasDesktop } from "../src/cli/page-link.ts";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";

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
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

describe("the setup page", { timeout: 120_000 }, () => {
  for (const engine of [firefox, webkit]) {
    const executablePath = inject("browserPaths")[engine.name()] ?? "";
    const required = process.env.POTS_TEST_BROWSERS === "1";
    it.skipIf(process.platform === "win32" || (!required && !existsSync(executablePath)))(`gets the page's Origin but no Referer from ${engine.name()}`, async () => {
      const link = await control("POST", "/setup/link", { local: true, language: "en" });
      const browser = await engine.launch({ executablePath });
      try {
        const tab = await browser.newPage({ locale: "en-US" });
        async function start(url: URL, button: string) {
          const page = await tab.goto(url.href);
          expect(await page?.headerValue("referrer-policy")).toBe("no-referrer");
          const [response] = await Promise.all([
            tab.waitForResponse((r) => r.url() === `${url.href}start` && r.request().method() === "POST"),
            tab.getByRole("button", { name: button, exact: true }).click(),
          ]);
          const headers = await response.request().allHeaders();
          expect(headers.origin).toBe(url.origin);
          expect(headers.referer).toBeUndefined();
          expect(response.status()).toBe(200);
          return response.json();
        }
        const setup = new URL(link.body.result.url);
        const result = await start(setup, "OK, continue");
        expect(result).toMatchObject({ ok: true, login: expect.any(String) });
        expect(await start(new URL(`/g/${result.login}/`, setup), "Start")).toMatchObject({ ok: true });

        const remote = await control("POST", "/setup/link", { local: false });
        await tab.goto(new URL(new URL(remote.body.result.url).pathname, setup).href);
        await tab.getByRole("button", { name: "OK, continue" }).click();
        await tab.getByRole("alert").filter({ hasText: "couldn’t verify which site" }).waitFor();
      } finally {
        await browser.close();
      }
    });
  }

  it("makes a bot that the gateway starts at once", async () => {
    const link = await control("POST", "/setup/link", { local: true, language: "pt" });
    expect(link.status).toBe(200);
    expect(link.body.result).toMatchObject({ via: "local", url: expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:${port()}/i/[A-Za-z0-9_-]{24}/$`)) });
    const path = new URL(link.body.result.url).pathname;
    expect((await page("GET", path)).status).toBe(200);
    const start = await page("POST", `${path}start`, { body: {} });
    expect(start.json).toMatchObject({ ok: true, login: expect.any(String) });
    const cookie = String(start.headers["set-cookie"]).split(";")[0]!;
    expect((await page("GET", `/g/${start.json.login}/state`)).json).toMatchObject({ state: "open" });
    expect((await page("POST", `${path}try`, { body: { model: "fake/coworker" }, cookie })).json).toMatchObject({ ok: true, model: "fake/coworker" });
    const made = await page("POST", `${path}create`, { body: { name: "Ada", model: "fake/coworker" }, cookie });
    expect(made.json).toMatchObject({ ok: true, bot: { id: "ada", name: "Ada" }, chat: expect.stringMatching(/^\.\.\/\.\.\/c\/[A-Za-z0-9_-]{24}\/$/), handoff: expect.any(String) });
    const resume = await page("GET", path, { cookie });
    expect(resume.text).toContain('id="resume"');
    expect(resume.text).not.toContain(made.json.handoff);
    expect((await page("GET", path)).text).not.toContain('id="resume"');
    expect((await page("GET", `${path}state`)).json.bot).toBeUndefined();
    expect((await page("GET", `${path}state`, { cookie })).json.bot).toEqual({ ...made.json.bot, chat: made.json.chat, handoff: made.json.handoff });
    expect(gateway.pots("status")).toMatch(/^ada: Ada, fake\/coworker, /m);
    await waitFor(() => model.requests.some((each) => JSON.stringify(each).includes("They set you up in Brazilian Portuguese")), { what: "the new bot's first wake" });
    const chat = new URL(made.json.chat, `http://127.0.0.1${path}`).pathname;
    const chatStart = await page("POST", `${chat}start`, { body: { handoff: made.json.handoff } });
    expect(chatStart.json).toMatchObject({ ok: true });
    const chatCookie = String(chatStart.headers["set-cookie"]).split(";")[0]!;
    const state = await page("GET", `${chat}state`, { cookie: chatCookie });
    expect(state.json).toMatchObject({ ok: true, status: { running: true, channels: [] } });
    expect((await page("POST", `${chat}send`, { body: { id: "first", text: "Olá, Ada" }, cookie: chatCookie })).json).toMatchObject({ ok: true });
    await waitFor(() => model.requests.some((each) => JSON.stringify(each).includes("Olá, Ada")), { what: "the message from the chat page" });
    expect(gateway.pots("page", "list", "--bot", "ada")).toContain("/c/");
  });
});

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const BROWSER = fileURLToPath(new URL("./support/setup-browser.ts", import.meta.url));
const python = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;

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
    const bin = join(gateway.home, "no-service-bin");
    mkdirSync(bin, { recursive: true });
    for (const command of ["systemctl", "sudo", "loginctl", "launchctl", "systemd-run"]) {
      writeFileSync(join(bin, command), `#!/bin/sh\necho "${command} is not for this test" >&2\nexit 1\n`);
      chmodSync(join(bin, command), 0o755);
    }
    const opened = join(gateway.home, "opened.txt");
    for (const command of ["xdg-open", "open"]) {
      writeFileSync(join(bin, command), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${opened}"\n`);
      chmodSync(join(bin, command), 0o755);
    }
    const env = { ...process.env, HOME: join(gateway.home, "user"), PATH: `${bin}:${process.env.PATH}`, POTS_HOME: gateway.home, PI_CODING_AGENT_DIR: join(gateway.home, "pi"), DISPLAY: ":0", SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", BROWSER: "", LC_ALL: "en_US.UTF-8", NO_COLOR: "1" };
    const driver = spawn("python3", ["-c", DRIVER, JSON.stringify(steps), process.execPath, POTS, "init"], { env, timeout: 100_000 });
    let screen = "";
    driver.stdout.on("data", (chunk: Buffer) => (screen += chunk.toString("utf8")));
    await new Promise((resolve) => driver.on("close", resolve));
    expect(screen).toContain("Opening the setup page in your browser.");
    expect(screen).toContain('"made":true');
    expect(screen).toContain("Bea is made and runs. It talks with you on the page; pots chat shows the same chat here.");
    const opener = readdirSync(join(gateway.home, "setup")).find((each) => each.startsWith("open-"))!;
    if (process.platform !== "win32") expect(statSync(join(gateway.home, "setup", opener)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(gateway.home, "setup", opener), "utf8")).toMatch(/http-equiv="refresh" content="0;url=http:\/\/127\.0\.0\.1:\d+\/i\/[A-Za-z0-9_-]{24}\/"/);
    expect(readFileSync(opened, "utf8").trim().split("\n")).toEqual([pathToFileURL(join(gateway.home, "setup", opener)).href]);
    expect(gateway.pots("status")).toMatch(/^bea: Bea, fake\/coworker, /m);
  });
});

describe.runIf(process.platform === "linux" && !existsSync("/etc/systemd/system/pots.service"))("pots init and a gateway that takes long to come up", { timeout: 120_000 }, () => {
  function setUp(systemctl: (home: string) => string) {
    const home = mkdtempSync(join(tmpdir(), "pots-slow-"));
    const pots = join(home, "pots");
    mkdirSync(pots);
    writeFileSync(join(pots, "settings.json"), JSON.stringify({ publicUrl: "https://pages.example.test/" }));
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), systemctl(home), { mode: 0o755 });
    const linger = join(home, "linger");
    writeFileSync(linger, "yes\n");
    writeFileSync(join(bin, "loginctl"), `#!/bin/sh\n[ "$1" = show-user ] && exec cat "${linger}"\n[ -e "${linger}-allowed" ] && echo yes > "${linger}"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "sudo"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    mkdirSync(join(home, "runtime"));
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: join(home, "user"),
      XDG_RUNTIME_DIR: join(home, "runtime"),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "runtime", "bus")}`,
      POTS_HOME: pots,
      PI_CODING_AGENT_DIR: join(home, "pi"),
      NO_COLOR: "1",
      LC_ALL: "en_US.UTF-8",
    };
    const init = (...flags: string[]) => {
      const child = spawn(process.execPath, [POTS, "init", "--link", ...flags], { env, stdio: ["ignore", "pipe", "pipe"] });
      const out = { screen: "", exited: new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))) };
      child.stdout.on("data", (chunk: Buffer) => (out.screen += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (out.screen += chunk.toString("utf8")));
      return Object.assign(out, { child });
    };
    const stop = async (pid: number) => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        return;
      }
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, { timeout: 30_000, what: `process ${pid} to end` });
    };
    return { home, pots, env, linger, init, stop };
  }

  it("waits for the service it starts past the 10 seconds it gave up after before, says at once that it is starting, and prints the link", async () => {
    const { home, pots, init, stop } = setUp(
      (home) => `#!/bin/sh\n[ "$*" = "--user restart pots.service" ] || exit 0\n(until [ -e "${join(home, "starts")}" ]; do sleep 0.2; done; exec "${process.execPath}" "${POTS}" start) > "${join(home, "gateway.log")}" 2>&1 &\necho $! > "${join(home, "launched")}"\n`,
    );
    const run = init();
    try {
      await waitFor(() => run.screen.includes("First Pots starts its background service (systemd --user)"), { timeout: 30_000, what: "pots init starting the service" });
      const launched = Date.now();
      await waitFor(() => run.screen.includes("The Pots service is starting. On some computers this takes a minute."), { what: "pots init saying that the service is starting" });
      expect(existsSync(join(pots, "gateway.pid"))).toBe(false);
      await sleep(Math.max(0, 11_000 - (Date.now() - launched)));
      expect(run.child.exitCode).toBe(null);
      expect(existsSync(join(pots, "gateway.pid"))).toBe(false);
      writeFileSync(join(home, "starts"), "");
      await waitFor(() => run.screen.includes("https://pages.example.test/i/"), { timeout: 60_000, what: "the setup link" });
      expect(run.screen).not.toContain("did not start");
      await waitFor(() => run.screen.includes("You can close this terminal"), { timeout: 30_000, what: "pots init waiting for the page" });
      expect(run.screen).not.toMatch(/log out|linger/);
    } finally {
      run.child.kill();
      await run.exited;
      if (existsSync(join(home, "launched"))) await stop(Number(readFileSync(join(home, "launched"), "utf8").trim()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not say that the terminal can be closed while Pots stops at logout, gives the command that keeps it on, and says once it stays on", async () => {
    const { home, linger, env, init, stop } = setUp(
      (home) => `#!/bin/sh\n[ "$*" = "--user restart pots.service" ] || exit 0\n"${process.execPath}" "${POTS}" start > "${join(home, "gateway.log")}" 2>&1 &\necho $! > "${join(home, "launched")}"\n`,
    );
    writeFileSync(linger, "no\n");
    const command = `sudo loginctl enable-linger ${userInfo().username}`;
    const status = () => spawnSync(process.execPath, [POTS, "status"], { env, encoding: "utf8" }).stdout;
    const run = init();
    try {
      await waitFor(() => run.screen.includes("Waiting for the setup on the page."), { timeout: 60_000, what: "pots init waiting for the page" });
      await waitFor(() => run.screen.includes(`Pots stops when you log out of this computer, as when you close SSH. To keep it on, run this once as an administrator (root):\n  ${command}\n`), { what: "the command" });
      expect(run.screen).not.toContain("You can close this terminal");
      expect(status()).toContain(`\nservice: installed (systemd --user)\nPots stops when you log out of this computer, as when you close SSH. To keep it on, run this once as an administrator (root):\n  ${command}\n`);
      writeFileSync(linger, "yes\n");
      await waitFor(() => run.screen.includes("Pots now stays on when you log out. You can close this terminal: the page does not need it."), { timeout: 30_000, what: "pots init saying that Pots stays on" });
      expect(status()).toMatch(/\nservice: installed \(systemd --user\)\npages: /);
    } finally {
      run.child.kill();
      await run.exited;
      if (existsSync(join(home, "launched"))) await stop(Number(readFileSync(join(home, "launched"), "utf8").trim()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    { how: "is told in its first wake that Pots stops at logout, where systemd does not allow lingering", allowed: false },
    { how: "is told nothing of it, where installing the service turns lingering on", allowed: true },
  ])("a bot that pots init makes in the terminal before the service is there $how", async ({ allowed }) => {
    const { home, linger, env, stop } = setUp(
      (home) => `#!/bin/sh\n[ "$*" = "--user restart pots.service" ] || exit 0\n"${process.execPath}" "${POTS}" start > "${join(home, "gateway.log")}" 2>&1 &\necho $! > "${join(home, "launched")}"\n`,
    );
    writeFileSync(linger, "no\n");
    if (allowed) writeFileSync(`${linger}-allowed`, "");
    mkdirSync(env.PI_CODING_AGENT_DIR);
    copyFileSync(join(gateway.home, "pi", "models.json"), join(env.PI_CODING_AGENT_DIR, "models.json"));
    const name = allowed ? "Lin" : "Lou";
    try {
      const child = spawn(process.execPath, [POTS, "init", "--yes", "--name", name, "--model", "fake/coworker", "--no-chat"], { env, stdio: ["ignore", "pipe", "inherit"] });
      let screen = "";
      child.stdout.on("data", (chunk: Buffer) => (screen += chunk.toString("utf8")));
      expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
      const note = `turns it on, once, with: sudo loginctl enable-linger ${userInfo().username}.`;
      const first = () => model.requests.map((each) => JSON.stringify(each)).find((each) => each.includes("This is your first start.") && each.includes(join(home, "pots")));
      await waitFor(() => first() !== undefined, { timeout: 30_000, what: "the first wake" });
      expect(first()!.includes(note)).toBe(!allowed);
      expect(screen.includes("Pots stops when you log out")).toBe(!allowed);
    } finally {
      if (existsSync(join(home, "launched"))) await stop(Number(readFileSync(join(home, "launched"), "utf8").trim()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("gives its service the proxy of the terminal, which systemd does not pass on, also when the service runs already and after a restart from a terminal without it", async () => {
    const { home, env, stop } = setUp((home) => {
      const launched = join(home, "launched");
      const old = `[ -e "${launched}" ] && kill $(cat "${launched}") && while kill -0 $(cat "${launched}"); do sleep 0.2; done`;
      const start = `env -u https_proxy -u no_proxy "${process.execPath}" "${POTS}" start > "${join(home, "gateway.log")}" 2>&1 &`;
      return `#!/bin/sh\n[ "$*" = "--user restart pots.service" ] || exit 0\n${old} 2> /dev/null\n${start}\necho $! > "${launched}"\n`;
    });
    const settings = join(env.PI_CODING_AGENT_DIR, "settings.json");
    const proxies = { https_proxy: undefined, HTTPS_PROXY: undefined, http_proxy: undefined, HTTP_PROXY: undefined, no_proxy: undefined, NO_PROXY: undefined };
    const run = async (args: string[], shell: Record<string, string>, until: string) => {
      const child = spawn(process.execPath, [POTS, ...args], { env: { ...env, ...proxies, ...shell }, stdio: ["ignore", "pipe", "pipe"] });
      let screen = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (screen += chunk.toString("utf8")));
      try {
        await waitFor(() => screen.includes(until), { timeout: 60_000, what: `"${until}" of pots ${args.join(" ")}` });
      } finally {
        child.kill();
      }
      return screen;
    };
    const used = async () => {
      let line: string | undefined;
      await waitFor(() => (line = readFileSync(join(home, "gateway.log"), "utf8").split("\n").find((each) => each.includes('"message":"started"'))) !== undefined, { timeout: 30_000, what: "the gateway to start" });
      return (JSON.parse(line!) as { proxy?: string }).proxy;
    };
    try {
      expect(await run(["init", "--link"], {}, "/i/")).not.toContain("proxy");
      expect(await used()).toBeUndefined();
      const screen = await run(["init", "--link"], { https_proxy: "mia:secret@proxy.test:8080", no_proxy: ".test" }, "/i/");
      expect(screen).toContain(`This terminal uses the proxy http://proxy.test:8080. Pots now uses it too, also in the background. It is kept in ${settings}, which Pots shares with the pi command line.\nNO_PROXY of this terminal also names .test. Pots does not keep that: in the background it goes through the proxy to those too.\n`);
      expect(await used()).toBe("http://proxy.test:8080");
      expect(JSON.parse(readFileSync(settings, "utf8"))).toMatchObject({ httpProxy: "http://mia:secret@proxy.test:8080" });
      expect(await run(["init", "--link"], { https_proxy: "socks5h://127.0.0.1:1080" }, "/i/")).toContain("This terminal uses the proxy socks5h://127.0.0.1:1080. In the background, Pots can use an http:// or https:// proxy, but not this one.");
      expect(await run(["init", "--link"], { https_proxy: "http://127.0.0.1:9", no_proxy: "*" }, "/i/")).not.toContain("proxy");
      await run(["service", "restart"], {}, "Restarted: ");
      expect(await used()).toBe("http://proxy.test:8080");
    } finally {
      if (existsSync(join(home, "launched"))) await stop(Number(readFileSync(join(home, "launched"), "utf8").trim()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not wait long for a gateway that ran and is gone, when it did not start the service", async () => {
    const { home, pots, init, stop } = setUp(() => "#!/bin/sh\nexit 1\n");
    const gateway = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "pots.js", "start"], { stdio: "ignore" });
    writeFileSync(join(pots, "gateway.pid"), `${gateway.pid}\n`);
    const run = init("--no-service");
    try {
      await sleep(2_000);
      await stop(gateway.pid!);
      const gone = Date.now();
      await run.exited;
      expect(Date.now() - gone).toBeLessThan(20_000);
      expect(run.screen).toContain("the Pots gateway that ran has stopped");
    } finally {
      run.child.kill();
      gateway.kill();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
