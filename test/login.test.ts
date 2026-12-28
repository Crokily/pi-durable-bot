import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeModel, startFakeModel, wakes } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";

const PUBLIC = "https://pages.example.test";
const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));

let model: FakeModel;
let gateway: TestGateway;

function addKeyedProvider(piDir: string, url: string): void {
  const file = join(piDir, "models.json");
  const models = JSON.parse(readFileSync(file, "utf8")) as { providers: Record<string, unknown> };
  models.providers.keyed = {
    baseUrl: url,
    api: "openai-completions",
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    models: [{ id: "answer", contextWindow: 128_000 }],
  };
  writeFileSync(file, JSON.stringify(models, null, 2));
}

beforeAll(async () => {
  model = await startFakeModel();
  gateway = new TestGateway({ model });
  writeFileSync(join(gateway.home, "settings.json"), JSON.stringify({ publicUrl: PUBLIC }));
  addKeyedProvider(join(gateway.home, "pi"), model.url);
  await gateway.start();
}, 60_000);

afterAll(async () => {
  await gateway?.dispose();
  await model?.close();
});

const portOf = (home: string) => (JSON.parse(readFileSync(join(home, "settings.json"), "utf8")) as { pagePort: number }).pagePort;
const pathOf = (url: string) => new URL(url).pathname;

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: Record<string, any>;
}

function http(port: number, method: string, path: string, options: { body?: unknown; cookie?: string; page?: boolean } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.page !== false) headers.origin = PUBLIC;
    if (options.cookie) headers.cookie = options.cookie;
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(body) as Record<string, unknown>;
        } catch {
        }
        resolve({ status: res.statusCode!, headers: res.headers, body, json });
      });
    });
    req.on("error", reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

const cookieOf = (answer: Answer) => {
  const header = answer.headers["set-cookie"];
  return (Array.isArray(header) ? header[0]! : header!).split(";")[0]!;
};

async function until(port: number, path: string, cookie: string, check: (state: Record<string, any>) => boolean, what: string): Promise<Record<string, any>> {
  let state = (await http(port, "GET", `${path}state`, { cookie })).json;
  const deadline = Date.now() + WAIT_MS;
  while (!check(state)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(state)}`);
    state = (await http(port, "GET", `${path}state?after=${state.version as number}`, { cookie })).json;
  }
  return state;
}

async function signInWithKey(port: number, path: string, key: string): Promise<{ cookie: string; state: Record<string, any> }> {
  const start = await http(port, "POST", `${path}start`, { body: {} });
  expect(start.status).toBe(200);
  const cookie = cookieOf(start);
  const choices = await until(port, path, cookie, (state) => state.choices !== undefined, "the choices");
  expect(choices.choices.api_key).toContainEqual({ id: "keyed", name: "keyed", replaces: false });
  expect((await http(port, "POST", `${path}login`, { body: { provider: "keyed", way: "api_key" }, cookie })).json).toEqual({ ok: true });
  const asked = await until(port, path, cookie, (state) => state.login?.question !== undefined, "the key question");
  expect(asked.login.question).toMatchObject({ type: "secret", message: "Enter API key" });
  expect((await http(port, "POST", `${path}answer`, { body: { question: asked.login.question.id, value: key }, cookie })).json).toEqual({ ok: true });
  return { cookie, state: await until(port, path, cookie, (state) => state.login === undefined && state.outcomes?.length > 0, "the outcome") };
}

describe("login pages in a gateway", { timeout: 120_000 }, () => {
  it("sign a provider in with an API key from a link the bot made, and wake the bot with its models", async () => {
    const refused = await gateway.run(["page", "login", "--provider", "nope"]);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('bad --provider "nope"');
    const made = await gateway.run(["page", "login", "--for", "test:@alice", "--text", "Add the key for keyed, please."]);
    expect(made.stderr).toBe("");
    const link = JSON.parse(made.stdout) as { link: string; url: string; via: string };
    expect(link).toEqual({ link: "G1", url: expect.stringMatching(/^https:\/\/pages\.example\.test\/g\/[A-Za-z0-9_-]{24}\/$/), expires: expect.any(String), via: "public-url" });
    const port = portOf(gateway.home);
    const path = pathOf(link.url);
    const page = await http(port, "GET", path, { page: false });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'; script-src 'self'");
    expect(page.body).toContain("Coworker asks you to sign in to a model");
    expect(page.body).toContain("Add the key for keyed, please.");
    for (const file of ["login.js", "login.css"]) expect((await http(port, "GET", `/__pots/kit/login/${file}`, { page: false })).status).toBe(200);

    const { state } = await signInWithKey(port, path, "sk-from-the-page");
    expect(state.outcomes).toEqual([{ ok: true, provider: "keyed", name: "keyed", way: "api_key", replaced: false, model: "keyed/answer", models: 1 }]);
    expect(readFileSync(join(gateway.home, "pi", "auth.json"), "utf8")).toContain("sk-from-the-page");
    await waitFor(() => wakes(model).some((wake) => wake.includes("login page: someone used link G1")), { what: "the bot's wake" });
    const wake = wakes(model).find((each) => each.includes("login page: someone used link G1"))!;
    expect(wake).toContain("login page: someone used link G1 (made for test:@alice) and signed in to keyed (provider keyed, API key), for every bot and pi on this computer. Usable now: keyed/answer. keyed/answer answered when Pots tried it.");
    expect(JSON.stringify(model.requests)).not.toContain("sk-from-the-page");
    expect(model.requests.at(-1)!.system).toContain("pots page login [--provider <id>] [--text <text>] [--for <person address>]");
    const listed = await gateway.run(["login", "--list"], { env: { PI_CODING_AGENT_DIR: join(gateway.home, "pi") } });
    expect(listed.stdout).toContain("keyed/answer");
    const list = JSON.parse((await gateway.run(["page", "list"])).stdout) as { loginLinks: unknown[] };
    expect(list.loginLinks).toEqual([expect.objectContaining({ link: "G1", for: "test:@alice", state: "started", signedIn: ["keyed (API key)"] })]);
  });

  it("end a link whose sign-in a restart lost, and tell the bot", async () => {
    const made = JSON.parse((await gateway.run(["page", "login"])).stdout) as { link: string; url: string };
    expect(made.link).toBe("G2");
    const port = portOf(gateway.home);
    const path = pathOf(made.url);
    const start = await http(port, "POST", `${path}start`, { body: {} });
    const cookie = cookieOf(start);
    await http(port, "POST", `${path}login`, { body: { provider: "keyed", way: "api_key" }, cookie });
    const asked = await until(port, path, cookie, (state) => state.login?.question !== undefined, "the key question");
    expect(asked.login).toMatchObject({ provider: "keyed", replaces: true });
    await gateway.stop();
    await gateway.start();
    await waitFor(() => wakes(model).some((wake) => wake.includes("login page: Pots restarted")), { what: "the bot's wake" });
    expect(wakes(model).find((wake) => wake.includes("login page: Pots restarted"))).toContain(
      "login page: Pots restarted while someone was signing in to keyed on link G2 (made for anyone), so that sign-in was lost and the link ended. A new link (pots page login) lets them try again.",
    );
    const page = await http(port, "GET", path, { page: false });
    expect([page.status, page.body.includes("Pots restarted")]).toEqual([410, true]);
  });
});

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

describe("pots login --link", { timeout: 120_000 }, () => {
  let home: string;
  let child: ChildProcess | undefined;
  afterEach(() => {
    child?.kill("SIGKILL");
    if (home) rmSync(home, { recursive: true, force: true });
  });

  const invalid = "PRIVATE-SETTINGS-CONTENT";
  it.each([
    { name: "no proxy", settings: undefined },
    { name: "a proxy and invalid pi settings", settings: invalid },
    ...(process.getuid?.() === 0 ? [] : [{ name: "a proxy and read-only pi settings", settings: "{}" }]),
  ])("signs in on the login page with $name and no bot", async ({ settings }) => {
    home = mkdtempSync(join(tmpdir(), "pots-test-link-"));
    const piDir = join(home, "pi");
    const file = join(piDir, "settings.json");
    mkdirSync(piDir, { recursive: true });
    if (settings !== undefined) {
      writeFileSync(file, settings);
      if (settings !== invalid) chmodSync(file, 0o444);
    }
    writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: {} }));
    addKeyedProvider(piDir, model.url);
    const port = await freePort();
    writeFileSync(join(home, "settings.json"), JSON.stringify({ publicUrl: PUBLIC, pagePort: port }));
    child = spawn(process.execPath, [POTS, "login", "--link", "--provider", "keyed"], {
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|no)_proxy$/i.test(key))),
        POTS_HOME: home,
        PI_CODING_AGENT_DIR: piDir,
        POTS_BOT: undefined,
        NO_COLOR: "1",
        LC_ALL: "en_US.UTF-8",
        https_proxy: settings === undefined ? undefined : "http://user:test-proxy-password@127.0.0.1:9",
        no_proxy: "127.0.0.1,localhost",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const exited = new Promise<number | null>((resolve) => child!.once("exit", (code) => resolve(code)));
    const linkPattern = /\/g\/[A-Za-z0-9_-]{24}\//;
    await waitFor(() => linkPattern.test(stdout) || child!.exitCode !== null, { what: "the link", timeout: 30_000 });
    expect(stdout, stderr).toMatch(linkPattern);
    const url = /https:\/\/\S+\/g\/[A-Za-z0-9_-]{24}\//.exec(stdout)![0];
    expect(url.startsWith(`${PUBLIC}/g/`)).toBe(true);
    const path = pathOf(url);
    const page = await http(port, "GET", path, { page: false });
    expect(page.body).toContain("Pots asks you to sign in to keyed");
    const { cookie, state } = await signInWithKey(port, path, "sk-link");
    expect(state.outcomes[0]).toMatchObject({ ok: true, provider: "keyed", model: "keyed/answer" });
    await waitFor(() => stdout.includes("signed in to keyed"), { what: "the login's line" });
    expect((await http(port, "POST", `${path}done`, { body: {}, cookie })).json).toEqual({ ok: true, signedIn: 1 });
    expect(await exited).toBe(0);
    child = undefined;
    if (settings === undefined) {
      expect(stderr).toBe("");
    } else {
      expect(stderr).toContain(`Pots could not save the proxy in ${file}.`);
      expect(stderr).toContain(settings === invalid ? "not a valid JSON object" : "does not have permission");
      expect(stderr).toContain("httpProxy");
      expect(stderr).toContain("https_proxy");
      expect(stdout + stderr).not.toContain("test-proxy-password");
      expect(stdout + stderr).not.toContain("PRIVATE-SE");
      expect(readFileSync(file, "utf8")).toBe(settings);
    }
    expect(stdout).toContain("someone used link G1 (made for anyone) and signed in to keyed (provider keyed, API key)");
    expect(stdout).toContain("Models (for --model):\n  keyed/answer");
    expect(stdout).not.toContain("sk-link");
    expect(readFileSync(join(piDir, "auth.json"), "utf8")).toContain("sk-link");
  });

  it.skipIf(process.platform === "win32")("stops its tunnel and removes its folder when Ctrl+C comes while the tunnel starts", async () => {
    const root = mkdtempSync(join(tmpdir(), "pots-test-link-int-"));
    try {
      const own = join(root, "home");
      const tmp = join(root, "tmp");
      const piDir = join(own, "pi");
      mkdirSync(piDir, { recursive: true });
      mkdirSync(tmp);
      mkdirSync(join(own, "bin"));
      writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: {} }));
      addKeyedProvider(piDir, model.url);
      writeFileSync(join(own, "settings.json"), JSON.stringify({ pagePort: await freePort() }));
      const pidFile = join(root, "cloudflared.pid");
      const fake = join(own, "bin", "cloudflared");
      writeFileSync(fake, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 600\n`);
      chmodSync(fake, 0o755);
      const cli = spawn(process.execPath, [POTS, "login", "--link"], {
        env: { ...process.env, POTS_HOME: own, PI_CODING_AGENT_DIR: piDir, TMPDIR: tmp, NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<void>((resolve) => cli.once("exit", () => resolve()));
      try {
        await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", { what: "the fake cloudflared", timeout: 30_000 });
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(running(pid)).toBe(true);
        cli.kill("SIGINT");
        await exited;
        expect(running(pid)).toBe(false);
        expect(readdirSync(tmp).filter((name) => name.startsWith("pots-login-"))).toEqual([]);
      } finally {
        cli.kill("SIGKILL");
        if (existsSync(pidFile)) {
          try {
            process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
          } catch {
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
