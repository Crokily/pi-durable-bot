import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envApiKeyAuth, fauxAssistantMessage, fauxProvider, type Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { lanAddress, lanTimes, PageHost } from "../src/pages/host.ts";
import { qrCode } from "../src/cli/page-link.ts";
import { idFor, listBots } from "../src/bot/new-bot.ts";
import { SETUP_IDLE_MS, SETUP_OWNER, SETUP_UNOPENED_MS, SetupLinks, setupTimes } from "../src/pages/setup.ts";
import { renderChatPage } from "../src/pages/chat-page.ts";
import { renderLoginPage } from "../src/pages/login-page.ts";
import { renderSetupPage } from "../src/pages/setup-page.ts";
import { BotPages } from "../src/pages/store.ts";
import { WAIT_MS } from "./support/limits.ts";
import { recordWakes } from "./support/wakes.ts";

const PUBLIC = "https://pages.example.test";
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-setup-test-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
process.env.FAKE_SETUP_KEY = "key-for-test";
lanTimes.checkMs = 50;
/** Every 127.x.y.z address is a loopback address (https://www.rfc-editor.org/rfc/rfc1122#page-31). */
const LAN_IP = "127.0.0.2";

function chat(id: string): Provider {
  const faux = fauxProvider({ provider: id, models: [{ id: `${id}-large` }, { id: `${id}-small` }] });
  faux.appendResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("OK")));
  const getModels = () => faux.provider.getModels().map((model) => ({ ...model, baseUrl: "https://fake.example/v1" }));
  return { ...faux.provider, id, getModels, name: "Fake Key", auth: { apiKey: envApiKeyAuth("Fake Key API key", ["FAKE_SETUP_KEY"]) } };
}

interface Fixture {
  dir: string;
  botsDir: string;
  sql: Database;
  pages: BotPages;
  setup: SetupLinks;
  host: PageHost;
  state: State;
}

interface State {
  now: number;
  failStarts: number;
  started: string[];
  startGate?: Promise<void>;
  chatFails?: number;
  chats?: { bot: string; token: string; replaces?: string }[];
  botPages?: BotPages;
  tryGate?: Promise<void>;
  echo?: string;
  problem?: string;
  lan?: string;
}

async function waitUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function open(dir: string, state: State = { now: Date.now(), failStarts: 0, started: [] }): Promise<Fixture> {
  const settingsFile = join(dir, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ publicUrl: PUBLIC }));
  const botsDir = join(dir, "bots");
  mkdirSync(botsDir, { recursive: true });
  const models = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  models.registerNativeProvider(chat("fake-key"));
  const sql = await openDatabase(join(dir, "setup.sqlite"));
  const clock = () => state.now;
  const pages = await BotPages.open({ id: SETUP_OWNER, dir, sql, secretsDir: join(dir, "secrets"), name: () => "Pots", wakes: recordWakes([]), print: () => {}, clock, login: { models: () => models } });
  const setup = await SetupLinks.open({
    sql,
    pages,
    models: () => models,
    botsDir,
    print: () => {},
    clock,
    defaultModel: async () => "fake-key-small",
    tryModel: async (_models, model) => {
      await state.tryGate;
      if (state.echo) return `401 {"error":{"message":"Incorrect API key provided: ${state.echo}"}}`;
      if (state.problem) return state.problem;
      return model === "fake-key/fake-key-large" ? '400 {"error":{"message":"model is overloaded","type":"x"}}' : undefined;
    },
    addAgy: async () => [],
    chatLink: async (bot, address, replaces) => {
      if (state.botPages) return state.botPages.chat.handOff(address, replaces);
      if (!state.chats) return undefined;
      if ((state.chatFails ?? 0) > 0) {
        state.chatFails! -= 1;
        throw new Error("the bot's pages are not up yet");
      }
      const token = `chat${state.chats.length + 1}`.padEnd(24, "x");
      state.chats.push({ bot, token, ...(replaces ? { replaces } : {}) });
      return { token, handoff: `code-${state.chats.length}` };
    },
    startBot: async (id) => {
      state.started.push(id);
      await state.startGate;
      if (state.failStarts > 0) {
        state.failStarts -= 1;
        throw new Error("Slack said invalid_auth\nmore detail");
      }
    },
  });
  const cloudflared = async (): Promise<readonly string[]> => {
    throw new Error("no cloudflared in this test");
  };
  const host = new PageHost({ home: dir, settingsFile, binDir: join(dir, "bin"), print: () => {}, cloudflared, botsDir, lanAddress: () => state.lan ?? LAN_IP });
  await host.start();
  host.register(pages);
  host.serveSetup(setup);
  await setup.resume();
  return { dir, botsDir, sql, pages, setup, host, state };
}

async function close(f: Fixture): Promise<void> {
  f.setup.stop();
  f.pages.login.stop();
  await f.host.stop();
  await f.sql.close();
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: Record<string, any>;
}

function http(f: Fixture, method: string, path: string, options: { body?: unknown; cookie?: string; origin?: string | null; host?: string; lang?: string; at?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.origin !== null) headers.origin = options.origin ?? PUBLIC;
    if (options.cookie) headers.cookie = options.cookie;
    if (options.host) headers.host = options.host;
    if (options.lang) headers["accept-language"] = options.lang;
    const req = request({ host: options.at ?? "127.0.0.1", port: f.host.port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(body) as Record<string, unknown>;
        } catch {}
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

async function started(f: Fixture, local = false): Promise<{ path: string; cookie: string; login: string; link: string }> {
  const made = await f.host.setupLink({ local, language: "zh", person: "mia" });
  const path = new URL(made.url).pathname;
  const start = await http(f, "POST", `${path}start`, { body: {}, ...(local ? { origin: `http://127.0.0.1:${f.host.port}` } : {}) });
  expect(start.status).toBe(200);
  return { path, cookie: cookieOf(start), login: start.json.login as string, link: made.link };
}

describe("the setup link", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await open(temp());
    return () => close(f);
  });

  it("binds to the browser that pressed OK, with a cookie without a Path, and makes the page's login link", async () => {
    const made = await f.host.setupLink({ local: false, language: "zh", person: "mia" });
    expect(made).toMatchObject({ link: "I1", via: "public-url", url: expect.stringMatching(new RegExp(`^${PUBLIC}/i/[A-Za-z0-9_-]{24}/$`)) });
    const path = new URL(made.url).pathname;
    const page = await http(f, "GET", path, { lang: "pt-BR,pt;q=0.9" });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("font-src 'self'");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    const facts = JSON.parse(/<script type="application\/json" id="pots-facts">(.*?)<\/script>/.exec(page.body)![1]!);
    expect(facts).toMatchObject({ lang: "pt", local: false, user: "mia", others: [] });
    expect(page.body).toContain('<link rel="icon" href="../../__pots/kit/init/favicon.svg" type="image/svg+xml">');
    expect((await http(f, "GET", "/__pots/kit/init/favicon.svg")).status).toBe(200);
    mkdirSync(join(f.botsDir, "bot"));
    writeFileSync(join(f.botsDir, "bot", "bot.json"), JSON.stringify({ name: "小星" }));
    expect(JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec((await http(f, "GET", path)).body)![1]!).others).toEqual(["小星"]);
    expect(facts.words.go).toBe("Aceitar e continuar");
    expect(JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec((await http(f, "GET", path)).body)![1]!).lang).toBe("zh");
    const lang = async (cookie: string) => JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec((await http(f, "GET", path, { lang: "pt-BR", cookie })).body)![1]!).lang;
    expect(await lang("pots_lang=en")).toBe("en");
    expect(await lang("other=1; pots_lang=zh")).toBe("zh");
    expect(await lang("pots_lang=fr")).toBe("pt");
    expect((await http(f, "GET", `${path}state`)).json).toEqual({ state: "open", mine: false, v: expect.any(Number), now: expect.any(Number), expires: expect.any(Number), local: false });
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: "https://evil.example" })).status).toBe(403);
    expect(await http(f, "POST", `${path}start`, { body: {}, origin: "null" })).toMatchObject({ status: 403, json: { ok: false, code: "origin" } });
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: null })).status).toBe(403);
    const start = await http(f, "POST", `${path}start`, { body: {} });
    expect(start.status).toBe(200);
    const header = String(start.headers["set-cookie"]);
    expect(header).toMatch(/^pots_setup=[A-Za-z0-9_-]+; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
    expect(header).not.toContain("Path");
    const cookie = cookieOf(start);
    expect(start.json.login).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect((await f.pages.login.view(start.json.login))?.state).toBe("open");
    expect(await f.sql.all("SELECT local FROM bot_login_links")).toEqual([{ local: 0 }]);
    const again = await http(f, "POST", `${path}start`, { body: {}, cookie });
    expect(again.status).toBe(200);
    expect(again.json.login).toBe(start.json.login);
    const other = await http(f, "POST", `${path}start`, { body: {} });
    expect(other.json).toMatchObject({ ok: false, code: "elsewhere" });
    const state = (await http(f, "GET", `${path}state`, { cookie })).json;
    expect(state).toMatchObject({ state: "started", mine: true, login: start.json.login, choice: null, bot: null });
    expect((await http(f, "GET", `${path}state`)).json.login).toBeUndefined();
    expect((await http(f, "GET", `${path}ais`, { cookie: "pots_setup=wrong" })).json).toMatchObject({ ok: false, code: "elsewhere" });
  });

  it("tells a provider that this computer cannot connect to from a model that fails", async () => {
    const { path, cookie } = await started(f);
    f.state.problem = "Connection error.: connect ETIMEDOUT 203.0.113.9:443";
    expect((await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie })).json).toMatchObject({ ok: false, code: "no-connection" });
  });

  it("offers the AIs as structured fields, in the page's language", async () => {
    const { path, cookie } = await started(f);
    const ais = (await http(f, "GET", `${path}ais`, { cookie, lang: "en" })).json;
    expect(ais.ready).toEqual([{ id: "fake-key", name: "Fake Key", signedIn: false }]);
    expect(ais.apiKey).toContainEqual({ id: "fake-key", name: "Fake Key" });
    expect(ais.local[0]).toEqual({ id: "ollama", name: "Ollama", baseUrl: "http://localhost:11434/v1", keyOptional: true, icon: "ollama" });
    const models = (await http(f, "GET", `${path}models?provider=fake-key`, { cookie })).json;
    expect(models.models).toEqual([
      { ref: "fake-key/fake-key-small", name: expect.any(String), recommended: true },
      { ref: "fake-key/fake-key-large", name: expect.any(String) },
    ]);
  });

  it("keeps one current model with its last try, and makes the bot only with one that answered", async () => {
    const { path, cookie } = await started(f);
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie })).json).toMatchObject({ ok: false, code: "no-model" });
    const good = await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    expect(good.json).toMatchObject({ ok: true, model: "fake-key/fake-key-small" });
    const bad = await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-large" }, cookie });
    expect(bad.status).toBe(502);
    expect(bad.json).toEqual({ ok: false, code: "failed", error: "400 model is overloaded" });
    expect((await http(f, "GET", `${path}state`, { cookie })).json.choice).toEqual({ model: "fake-key/fake-key-large", name: expect.any(String), ok: false, reason: "400 model is overloaded" });
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie })).json).toMatchObject({ ok: false, code: "no-model" });
    expect((await http(f, "POST", `${path}try`, { body: { model: "nope" }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
    expect((await http(f, "POST", `${path}try`, { body: { model: "fake-key/none" }, cookie })).json).toMatchObject({ ok: false, code: "failed", error: "pi cannot use fake-key/none on this computer: sign in or add a key first." });
    expect((await http(f, "POST", `${path}local`, { body: { server: "ollama", baseUrl: "file:///etc/passwd" }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
    expect((await http(f, "POST", `${path}local`, { body: { server: "nothing", baseUrl: "http://localhost:1/v1" }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
  });

  it("makes the bot once: a press again after a failed start only starts the same bot again", async () => {
    const { path, cookie, login } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    expect((await http(f, "POST", `${path}create`, { body: { name: "  " }, cookie })).json).toMatchObject({ ok: false, code: "invalid", error: "Give it a name." });
    expect((await http(f, "POST", `${path}create`, { body: { name: "A\nB" }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
    f.state.failStarts = 1;
    const failed = await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie, lang: "pt-BR" });
    expect(failed.status).toBe(500);
    expect(failed.json).toEqual({ ok: false, code: "failed", error: "Slack said invalid_auth" });
    const dir = join(f.botsDir, "ada");
    expect(JSON.parse(readFileSync(join(dir, "bot.json"), "utf8"))).toMatchObject({ name: "Ada", model: "fake-key/fake-key-small", channels: [{ id: "terminal", type: "terminal" }] });
    expect(readFileSync(join(dir, "first-wake.md"), "utf8")).toContain("Brazilian Portuguese");
    expect((await http(f, "GET", `${path}state`, { cookie })).json.state).toBe("started");
    const made = await http(f, "POST", `${path}create`, { body: { name: "Bob", model: "fake-key/fake-key-small" }, cookie });
    expect(made.json).toEqual({ ok: true, bot: { id: "ada", name: "Ada" }, chat: null, handoff: null });
    expect(f.state.started).toEqual(["ada", "ada"]);
    expect(existsSync(join(f.botsDir, "ada-2"))).toBe(false);
    expect(existsSync(join(f.botsDir, "bob"))).toBe(false);
    const state = (await http(f, "GET", `${path}state`, { cookie })).json;
    expect(state).toMatchObject({ state: "made", bot: { id: "ada", name: "Ada" } });
    expect((await f.pages.login.view(login))?.state).toBe("revoked");
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie })).json).toMatchObject({ ok: false, code: "made" });
    expect((await http(f, "GET", path, { cookie })).status).toBe(410);
    expect(readFileSync(join(dir, "first-wake.md"), "utf8")).toContain("is waiting on the setup page, which pots init gave them as a link for another device, such as their phone:");
    const second = await started(f, true);
    const local = { cookie: `${second.cookie}; pots_lang=en`, lang: "en-US", origin: `http://127.0.0.1:${f.host.port}` };
    expect((await http(f, "POST", `${second.path}try`, { body: { model: "fake-key/fake-key-small" }, ...local })).json).toMatchObject({ ok: true });
    expect((await http(f, "POST", `${second.path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small", language: "pt" }, ...local })).json.bot).toEqual({ id: "ada-2", name: "Ada" });
    const wake = readFileSync(join(f.botsDir, "ada-2", "first-wake.md"), "utf8");
    expect(wake).toContain("They set you up in Brazilian Portuguese");
    expect(wake).toContain("is waiting on the setup page in this computer's browser, on its screen:");
  });

  it("works unopened for an hour, and after Start until an hour after the last action", async () => {
    const unopened = await f.host.setupLink({ local: false, language: "en", person: "mia" });
    const { path, cookie, login } = await started(f);
    f.state.now += SETUP_UNOPENED_MS - 1_000;
    expect((await http(f, "GET", `${path}ais`, { cookie })).status).toBe(200);
    f.state.now += 2_000;
    const ended = await http(f, "GET", new URL(unopened.url).pathname);
    expect(ended.status).toBe(410);
    expect(ended.body).toContain('<div class="welcome" aria-hidden="true"></div>');
    expect(ended.body).toContain("init/ended.js");
    expect((await http(f, "GET", `${path}state`, { cookie })).json.state).toBe("started");
    f.state.now += SETUP_IDLE_MS;
    expect((await http(f, "GET", `${path}state`, { cookie })).json.state).toBe("expired");
    expect((await http(f, "GET", `${path}ais`, { cookie })).json).toMatchObject({ ok: false, code: "expired" });
    expect((await f.pages.login.view(login))!.state).toBe("revoked");
  });

  it("ends when the person says no, and makes nothing", async () => {
    const { path, cookie } = await started(f);
    expect((await http(f, "POST", `${path}cancel`, { body: {}, cookie })).json).toEqual({ ok: true });
    expect((await http(f, "GET", `${path}state`, { cookie })).json.state).toBe("cancelled");
    expect((await http(f, "GET", path)).status).toBe(410);
  });

  it("answers the page's question for news when something changes", async () => {
    setupTimes.waitMs = 5_000;
    const { path, cookie } = await started(f);
    const first = (await http(f, "GET", `${path}state`, { cookie })).json;
    const waiting = http(f, "GET", `${path}state?after=${first.v}`, { cookie });
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    const news = (await waiting).json;
    expect(news.v).toBeGreaterThan(first.v);
    expect(news.choice).toMatchObject({ model: "fake-key/fake-key-small" });
    expect((await http(f, "GET", `${path}state?after=${first.v}`, { cookie })).json.choice).toMatchObject({ ok: true });
  });

  it("opens a local link only at this computer's address, with a login link that shows every way of pi's", async () => {
    const made = await f.host.setupLink({ local: true, language: "en", person: "mia" });
    expect(made).toMatchObject({ via: "local", url: `http://127.0.0.1:${f.host.port}/i/${made.url.split("/")[4]}/` });
    const path = new URL(made.url).pathname;
    const refused = await http(f, "GET", path, { host: "pages.example.test" });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("This link works only in this computer’s browser");
    expect((await http(f, "POST", `${path}start`, { body: {}, host: "pages.example.test" })).json).toMatchObject({ ok: false, code: "local" });
    const local = await started(f, true);
    expect(await f.sql.all("SELECT local FROM bot_login_links ORDER BY id")).toEqual([{ local: 1 }]);
    expect((await http(f, "GET", `${local.path}state`, { cookie: local.cookie, origin: `http://127.0.0.1:${f.host.port}` })).json.local).toBe(true);
  });

  it("says how a link for another device would go, before it starts anything", async () => {
    expect(f.host.addresses()).toEqual({ via: "public-url", address: PUBLIC, lan: LAN_IP });
    writeFileSync(join(f.dir, "settings.json"), JSON.stringify({ pagePort: f.host.port }));
    expect(f.host.addresses()).toEqual({ via: "quick-tunnel", lan: LAN_IP });
  });

  it("keeps the setup pages' owner apart from every bot ID, which never starts with ~", () => {
    const dir = mkdtempSync(join(tmpdir(), "pots-ids-"));
    for (const name of [SETUP_OWNER, "~", "~bot", "~~", "-~setup"]) expect(idFor(name, dir)).not.toMatch(/^~/);
    mkdirSync(join(dir, SETUP_OWNER, "workspace"), { recursive: true });
    writeFileSync(join(dir, SETUP_OWNER, "bot.json"), "{}");
    expect(listBots(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("has a LAN address only on a private network: never a public one, where plain HTTP would cross the internet", () => {
    const nic = (address: string, family: "IPv4" | "IPv6" = "IPv4", internal = false) => ({ address, family, internal, netmask: "", mac: "", cidr: null }) as never;
    expect(lanAddress({ eth0: [nic("203.0.113.7"), nic("2001:db8::7", "IPv6")], lo: [nic("127.0.0.1", "IPv4", true)] })).toBeUndefined();
    expect(lanAddress({ eth0: [nic("203.0.113.7")], wlan0: [nic("192.168.1.20")] })).toBe("192.168.1.20");
    expect(lanAddress({ eth0: [nic("172.32.0.1"), nic("172.20.0.5")] })).toBe("172.20.0.5");
    expect(lanAddress({ eth0: [nic("fd12:3456::1", "IPv6"), nic("10.0.0.3")] })).toBe("10.0.0.3");
    expect(lanAddress({ eth0: [nic("fd12:3456::1", "IPv6")] })).toBe("fd12:3456::1");
  });

  it("keeps a local link and its login link to this computer's address, also behind a proxy that rewrites Host", async () => {
    const local = `http://127.0.0.1:${f.host.port}`;
    const made = await f.host.setupLink({ local: true, language: "en", person: "mia" });
    const path = new URL(made.url).pathname;
    expect((await http(f, "POST", `${path}start`, { body: {} })).json).toMatchObject({ ok: false, code: "origin" });
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: `http://localhost.evil.example:${f.host.port}` })).json).toMatchObject({ ok: false, code: "origin" });
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: local, headers: { "x-forwarded-host": "pages.example.test" } })).json).toMatchObject({ ok: false, code: "local" });
    const start = await http(f, "POST", `${path}start`, { body: {}, origin: local });
    expect(start.json).toMatchObject({ ok: true });
    const login = `/g/${start.json.login}/`;
    expect((await http(f, "GET", login, { host: "pages.example.test", origin: null })).status).toBe(403);
    expect((await http(f, "POST", `${login}start`, { body: {}, host: "pages.example.test" })).json).toMatchObject({ ok: false, code: "local" });
    expect((await http(f, "POST", `${login}start`, { body: {} })).status).toBe(403);
    expect((await http(f, "POST", `${login}start`, { body: {}, origin: local })).json).toMatchObject({ ok: true });
  });

  it("lists each chat and login link at the address of its own scope, also when no Quick Tunnel runs", async () => {
    writeFileSync(join(f.dir, "settings.json"), JSON.stringify({ pagePort: f.host.port }));
    const local = await f.host.chat(f.pages, { local: true });
    const login = await f.pages.login.create({ local: true });
    const listed = (await f.host.list(f.pages)) as { addressNote?: string; chatLinks: { url: string | null; scope: string }[]; loginLinks: { url: string | null; scope: string }[] };
    expect(listed.chatLinks).toEqual([expect.objectContaining({ url: local.url, scope: "local" })]);
    expect(listed.loginLinks).toEqual([expect.objectContaining({ url: `http://127.0.0.1:${f.host.port}/g/${login.token}/`, scope: "local" })]);
    expect(listed.addressNote).toContain("a local link works at 127.0.0.1");
  });

  it("takes a public link's actions only from the public address's page", async () => {
    const made = await f.host.setupLink({ local: false, language: "en", person: "mia" });
    const path = new URL(made.url).pathname;
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: `http://127.0.0.1:${f.host.port}` })).json).toMatchObject({ ok: false, code: "origin" });
    expect((await http(f, "POST", `${path}start`, { body: {}, headers: { "x-forwarded-host": "pages.example.test" } })).json).toMatchObject({ ok: true });
  });

  it.runIf(process.platform === "linux")("serves a link over the local network at the LAN address, and nothing else there, while one lives", async () => {
    const made = await f.host.setupLink({ local: false, lan: true, language: "en", person: "mia" });
    expect(made).toMatchObject({ via: "lan", url: `http://${LAN_IP}:${f.host.port}/i/${made.url.split("/")[4]}/` });
    const path = new URL(made.url).pathname;
    const origin = `http://${LAN_IP}:${f.host.port}`;
    const page = await http(f, "GET", path, { at: LAN_IP, origin: null });
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('<p class="notice">');
    expect(JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec(page.body)![1]!).note).toBe("This connection is not encrypted. Only use it on a network you trust.");
    expect((await http(f, "GET", path, { origin: null })).status).toBe(404);
    expect((await http(f, "POST", `${path}start`, { body: {}, at: LAN_IP })).json).toMatchObject({ ok: false, code: "origin" });
    const start = await http(f, "POST", `${path}start`, { body: {}, at: LAN_IP, origin });
    expect(start.json).toMatchObject({ ok: true, login: expect.any(String) });
    expect((await http(f, "GET", `/g/${start.json.login}/state`, { at: LAN_IP, origin: null })).status).toBe(200);
    expect((await http(f, "GET", `/g/${start.json.login}/`, { at: LAN_IP, origin: null })).body).toContain('"note":"This connection is not encrypted.');
    expect((await http(f, "GET", `/g/${start.json.login}/state`, { origin: null })).status).toBe(404);
    const other = await started(f);
    expect((await http(f, "GET", other.path, { at: LAN_IP, origin: null })).status).toBe(404);
    expect((await http(f, "GET", `/g/${other.login}/state`, { at: LAN_IP, origin: null })).status).toBe(404);
    expect((await http(f, "GET", "/__pots/kit/init/init.js", { at: LAN_IP, origin: null })).status).toBe(200);
    await http(f, "POST", `${path}cancel`, { body: {}, cookie: cookieOf(start), at: LAN_IP, origin });
    await vi.waitFor(async () => expect((await http(f, "GET", path, { at: LAN_IP, origin: null }).catch(() => ({ status: 0 }))).status).toBe(0), { interval: 50 });
  });

  it.runIf(process.platform === "linux")("listens on the LAN address again after a restart while a LAN link lives", async () => {
    const made = await f.host.setupLink({ local: false, lan: true, language: "en", person: "mia" });
    const path = new URL(made.url).pathname;
    await close(f);
    f = await open(f.dir, f.state);
    await vi.waitFor(async () => expect((await http(f, "GET", path, { at: LAN_IP, origin: null }).catch(() => ({ status: 0 }))).status).toBe(200), { interval: 50 });
  });

  it.runIf(process.platform === "linux")("gives a LAN link the address of the network this computer is on now, and goes on serving the earlier ones", async () => {
    const ask = { local: false, lan: true, language: "en", person: "mia" } as const;
    const answers = async (url: string) => (await http(f, "GET", new URL(url).pathname, { at: new URL(url).hostname, origin: null }).catch(() => ({ status: 0 }))).status;
    const home = await f.host.setupLink(ask);
    f.state.lan = "127.0.0.3";
    const away = await f.host.setupLink(ask);
    expect(new URL(away.url).hostname).toBe("127.0.0.3");
    expect(await answers(away.url)).toBe(200);
    expect(await answers(home.url)).toBe(200);
  });

  it("never keeps or shows a key the person typed in a reason, nor raw JSON", async () => {
    const { path, cookie } = await started(f);
    const key = "my-local-server-key-123";
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "m1" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const before = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = f.dir;
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
      f.state.echo = key;
      const answer = await http(f, "POST", `${path}local`, { body: { server: "local", baseUrl, apiKey: key, model: "m1" }, cookie });
      expect(answer.json.ok).toBe(false);
      expect(JSON.stringify(answer.json)).not.toContain(key);
      expect(JSON.stringify(await f.sql.all("SELECT model_reason FROM setup_links"))).not.toContain(key);
      expect(answer.json.error).toBe("401 Incorrect API key provided: …");
    } finally {
      if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = before;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("runs a link's actions one after another: Cancel waits for a create, and is refused while it runs", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    let release!: () => void;
    f.state.startGate = new Promise((resolve) => (release = resolve));
    const making = http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie });
    await waitUntil(() => f.state.started.length === 1);
    expect((await f.sql.get<{ creating: number }>("SELECT creating FROM setup_links"))!.creating).toBe(1);
    const cancel = http(f, "POST", `${path}cancel`, { body: {}, cookie });
    release();
    expect((await making).json).toMatchObject({ ok: true, bot: { id: "ada" } });
    expect((await cancel).json).toMatchObject({ ok: false, code: "made" });
    expect((await http(f, "GET", `${path}state`, { cookie })).json.state).toBe("made");
  });

  it("refreshes the login link once when two requests ask at the same time, and ends the old one", async () => {
    const { path, cookie, login } = await started(f);
    await f.pages.revoke(login);
    const [a, b] = await Promise.all([http(f, "POST", `${path}login`, { body: {}, cookie }), http(f, "POST", `${path}login`, { body: {}, cookie })]);
    expect(a.json.login).toBe(b.json.login);
    expect(a.json.login).not.toBe(login);
    expect(await f.sql.all("SELECT state FROM bot_login_links ORDER BY id")).toEqual([{ state: "revoked" }, { state: "open" }]);
  });

  it("makes the bot only with the model the page shows, which a new try clears until it answers", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    let release!: () => void;
    f.state.tryGate = new Promise((resolve) => (release = resolve));
    const trying = http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-large" }, cookie });
    await waitUntil(async () => (await http(f, "GET", `${path}state`, { cookie })).json.choice?.model === "fake-key/fake-key-large");
    expect((await http(f, "GET", `${path}state`, { cookie })).json.choice).toMatchObject({ model: "fake-key/fake-key-large", ok: false });
    const making = http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie });
    release();
    await trying;
    expect((await making).json).toMatchObject({ ok: false, code: "no-model" });
    f.state.tryGate = undefined;
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-large" }, cookie })).json).toMatchObject({ ok: false, code: "no-model" });
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada" }, cookie })).json).toMatchObject({ ok: false, code: "no-model" });
    expect(f.state.started).toEqual([]);
  });

  it("after a failed start, tells the page the bot it began, its name and model, until it starts", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    f.state.failStarts = 1;
    await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie });
    const state = (await http(f, "GET", `${path}state`, { cookie })).json;
    expect(state.reserved).toEqual({ id: "ada", name: "Ada", model: "fake-key/fake-key-small", modelName: expect.any(String) });
    expect((await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-large" }, cookie })).json).toMatchObject({ ok: false, code: "creating" });
    expect((await http(f, "POST", `${path}cancel`, { body: {}, cookie })).json).toEqual({ ok: true });
  });

  it("gives the browser that made the bot a fresh hand-off when the first could not be made or was lost", async () => {
    f.state.chats = [];
    f.state.chatFails = 1;
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    const made = await http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie });
    expect(made.json).toMatchObject({ ok: true, chat: null, handoff: null });
    expect((await http(f, "GET", path, { cookie })).body).toContain('id="resume"');
    expect((await http(f, "POST", `${path}handoff`, { body: {}, cookie: "pots_setup=other" })).json).toMatchObject({ ok: false, code: "elsewhere" });
    const first = await http(f, "POST", `${path}handoff`, { body: {}, cookie });
    expect(first.json).toEqual({ ok: true, chat: `../../c/${f.state.chats[0]!.token}/`, handoff: "code-1" });
    const second = await http(f, "POST", `${path}handoff`, { body: {}, cookie });
    expect(second.json).toMatchObject({ ok: true, handoff: "code-2" });
    expect(f.state.chats[1]).toMatchObject({ bot: "ada", replaces: f.state.chats[0]!.token });
    expect((await http(f, "GET", `${path}state`, { cookie })).json.bot).toMatchObject({ chat: second.json.chat, handoff: "code-2" });
    f.state.now += SETUP_IDLE_MS + 1;
    expect((await http(f, "POST", `${path}handoff`, { body: {}, cookie })).json).toMatchObject({ ok: false, code: "made" });
  });

  it("hands out no new chat once the one it handed out ended with Done or pots page unlink, also after a try that found the bot stopped", async () => {
    const sql = await openDatabase(join(f.dir, "bot.sqlite"));
    const bot = await BotPages.open({ id: "ada", dir: join(f.dir, "ada"), sql, secretsDir: join(f.dir, "secrets"), name: () => "Ada", wakes: recordWakes([]), print: () => {}, clock: () => f.state.now, chat: { status: async () => ({ running: true, channels: ["terminal"] }) } });
    f.host.register(bot);
    f.state.botPages = bot;
    const made = async (name: string) => {
      const { path, cookie } = await started(f);
      await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
      const created = await http(f, "POST", `${path}create`, { body: { name, model: "fake-key/fake-key-small" }, cookie });
      return { path, cookie, chat: created.json.chat as string, handoff: created.json.handoff as string };
    };
    const chatStart = async (chat: string, handoff: string) => {
      const start = await http(f, "POST", `${new URL(chat, "http://x/i/t/").pathname}start`, { body: { handoff } });
      expect(start.json).toMatchObject({ ok: true });
      return cookieOf(start);
    };
    try {
      const done = await made("Ada");
      const chatCookie = await chatStart(done.chat, done.handoff);
      expect((await http(f, "POST", `${new URL(done.chat, "http://x/i/t/").pathname}done`, { body: {}, cookie: chatCookie })).json).toEqual({ ok: true });
      const afterDone = await http(f, "POST", `${done.path}handoff`, { body: {}, cookie: done.cookie });
      expect(afterDone.status).toBe(410);
      expect(afterDone.json).toMatchObject({ ok: false, code: "made" });
      f.state.botPages = undefined;
      expect((await http(f, "POST", `${done.path}handoff`, { body: {}, cookie: done.cookie })).json).toMatchObject({ ok: false, code: "failed" });
      f.state.botPages = bot;
      expect((await http(f, "POST", `${done.path}handoff`, { body: {}, cookie: done.cookie })).json).toMatchObject({ ok: false, code: "made" });

      const unlinked = await made("Bea");
      await chatStart(unlinked.chat, unlinked.handoff);
      const lost = await http(f, "POST", `${unlinked.path}handoff`, { body: {}, cookie: unlinked.cookie });
      expect(lost.json).toMatchObject({ ok: true, chat: expect.any(String) });
      expect(lost.json.chat).not.toBe(unlinked.chat);
      expect(await f.host.unlink(bot, lost.json.chat)).toMatch(/^Unlinked C\d+\.$/);
      expect((await http(f, "POST", `${unlinked.path}handoff`, { body: {}, cookie: unlinked.cookie })).json).toMatchObject({ ok: false, code: "made" });
      expect((await bot.chat.list()).filter((link) => link.state === "open" || link.state === "started")).toEqual([]);
    } finally {
      bot.chat.stop();
      bot.login.stop();
      await sql.close();
    }
  });

  it("finishes a create a restart cut off as made when the bot's folder is whole", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    let release!: () => void;
    f.state.startGate = new Promise((resolve) => (release = resolve));
    const making = http(f, "POST", `${path}create`, { body: { name: "Ada", model: "fake-key/fake-key-small" }, cookie }).catch(() => undefined);
    await waitUntil(() => f.state.started.length === 1);
    f.setup.stop();
    await f.host.stop();
    await f.sql.close();
    release();
    await making;
    f = await open(f.dir, { ...f.state, startGate: undefined });
    expect((await http(f, "GET", `${path}state`, { cookie })).json).toMatchObject({ state: "made", bot: { id: "ada" } });
  });

  it("keeps its links across a restart", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    await close(f);
    f = await open(f.dir, f.state);
    expect((await http(f, "GET", `${path}state`, { cookie })).json).toMatchObject({ state: "started", choice: { model: "fake-key/fake-key-small", ok: true } });
  });
});

describe("the note on a page reached through a Cloudflare Quick Tunnel", () => {
  const facts = (html: string) => JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec(html)![1]!) as { note?: string };

  it("is no banner, and says what Cloudflare sees and this page's way around it, for the script to show where a key or a code is typed", () => {
    const setup = renderSetupPage({ person: "mia", local: false }, { lang: "en", quickTunnel: true, others: [] });
    const chat = renderChatPage({ name: "Ada", lang: "en", quickTunnel: true });
    const login = renderLoginPage({ state: "open", text: "", provider: null } as unknown as Parameters<typeof renderLoginPage>[0], "Ada", { lang: "en", quickTunnel: true, minutes: 15 });
    for (const page of [setup, chat, login]) {
      expect(page).not.toContain('<p class="notice">');
      expect(facts(page).note).toMatch(/^This link goes through Cloudflare’s free tunnel, as many websites do\. Cloudflare relays what you type and can technically see it\. If that matters to you, /);
    }
    expect(facts(setup).note).toContain("run pots init again on the computer");
    expect(facts(login).note).toContain("run pots login on the computer");
    expect(facts(chat).note).toContain("run pots chat on the computer");
    expect(facts(renderChatPage({ name: "Ada", lang: "zh", quickTunnel: true })).note).toBe("这个链接经过 Cloudflare 的免费通道，很多网站都这样用。Cloudflare 转发你输入的内容，技术上能看到。如果你在意，可以在 Pots 所在的电脑上运行 pots chat，在那里填写。");
    expect(facts(renderChatPage({ name: "Ada", lang: "en", local: true })).note).toBeUndefined();
  });
});

describe("a provider that the computer Pots runs on cannot connect to", () => {
  const said = (html: string) => (JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec(html)![1]!) as { noConnection: string }).noConnection;
  const setProxy = process.platform === "win32" ? '$env:https_proxy="http://127.0.0.1:7890"' : "export https_proxy=http://127.0.0.1:7890";

  afterEach(() => void vi.unstubAllEnvs());

  it("is said on the page with what to do, and with the proxy that Pots uses", () => {
    for (const name of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) vi.stubEnv(name, undefined);
    const setup = (lang: "en" | "zh") => said(renderSetupPage({ person: "mia", local: false }, { lang, others: [] }));
    expect(setup("en")).toBe(`The computer Pots runs on can’t connect to this provider. If that computer needs a proxy, run ${setProxy} in its terminal, with your proxy’s address, and then run pots init there.`);
    vi.stubEnv("https_proxy", "http://mia:secret@127.0.0.1:7897");
    expect(setup("zh")).toBe(`Pots 所在的电脑通过代理 http://127.0.0.1:7897 连不上这家服务商。请确认代理已打开。如果代理地址变了，请在那台电脑的终端里运行 ${setProxy}（换成新的地址），再在那里运行 pots init，它会替 Pots 记下新地址。`);
    const login = renderLoginPage({ state: "open", text: "", provider: null } as unknown as Parameters<typeof renderLoginPage>[0], "Ada", { lang: "en", minutes: 15 });
    expect(said(login)).toMatch(/ and then run pots login there: it keeps the new address for Pots\.$/);
  });
});

describe("the QR code of a link in the terminal", () => {
  it("draws its own black and white, so it reads the same on light and dark terminals, with a quiet zone of four modules", async () => {
    const url = "https://example.trycloudflare.com/i/AbCdEfGhIjKlMnOpQrStUvWx/";
    const { encode } = await import("uqr");
    const { data, size } = encode(url, { border: 4 });
    const drawn = await qrCode(url, true);
    const modules: boolean[][] = [];
    for (const line of drawn.split("\n")) {
      const cells = [...line.matchAll(/\x1b\[38;5;(\d+);48;5;(\d+)m\u2580/g)];
      expect(cells).toHaveLength(size);
      modules.push(cells.map((cell) => cell[1] === "16"), cells.map((cell) => cell[2] === "16"));
    }
    expect(modules.slice(0, size)).toEqual(data);
    for (const row of [...modules.slice(0, 4), ...modules.slice(size - 4, size)]) expect(row.every((dark) => !dark)).toBe(true);
    for (const row of modules.slice(0, size)) expect([...row.slice(0, 4), ...row.slice(size - 4)].every((dark) => !dark)).toBe(true);
    expect((await qrCode(url, false)).split("\n")[0]).toBe("\u2588".repeat(size));
  });
});
