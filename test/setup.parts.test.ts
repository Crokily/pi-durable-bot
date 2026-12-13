import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envApiKeyAuth, fauxAssistantMessage, fauxProvider, type Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { LAN_NOTE, lanAddress, lanTimes, PageHost, QUICK_TUNNEL_SETUP_NOTE } from "../src/pages/host.ts";
import { SETUP_IDLE_MS, SETUP_OWNER, SETUP_UNOPENED_MS, SetupLinks, setupTimes } from "../src/pages/setup.ts";
import { BotPages } from "../src/pages/store.ts";
import { recordWakes } from "./support/wakes.ts";

// The setup page's link (/i/<token>/) from outside, in this process: a real page server with the gateway's setup store
// in a SQLite file, pi's own ModelRuntime with fake providers, and a fake start of the bot. The test is the person's
// browser: HTTP to the page server, with the Origin of the public address and the cookie Start set.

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

function chat(id: string): Provider {
  const faux = fauxProvider({ provider: id, models: [{ id: `${id}-large` }, { id: `${id}-small` }] });
  faux.appendResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("OK")));
  return { ...faux.provider, id, name: "Fake Key", auth: { apiKey: envApiKeyAuth("Fake Key API key", ["FAKE_SETUP_KEY"]) } };
}

interface Fixture {
  dir: string;
  botsDir: string;
  sql: Database;
  pages: BotPages;
  setup: SetupLinks;
  host: PageHost;
  state: { now: number; failStarts: number; started: string[] };
}

async function open(dir: string, state: Fixture["state"] = { now: Date.now(), failStarts: 0, started: [] }): Promise<Fixture> {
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
    tryModel: async (_models, model) => (model === "fake-key/fake-key-large" ? '400 {"error":{"message":"model is overloaded","type":"x"}}' : undefined),
    addAgy: async () => [],
    startBot: async (id) => {
      state.started.push(id);
      if (state.failStarts > 0) {
        state.failStarts -= 1;
        throw new Error("Slack said invalid_auth\nmore detail");
      }
    },
  });
  const cloudflared = async (): Promise<readonly string[]> => {
    throw new Error("no cloudflared in this test");
  };
  const host = new PageHost({ home: dir, settingsFile, binDir: join(dir, "bin"), print: () => {}, cloudflared, botsDir });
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

function http(f: Fixture, method: string, path: string, options: { body?: unknown; cookie?: string; origin?: string | null; host?: string; lang?: string; at?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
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
        } catch {
          // HTML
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

/** A setup link, and a browser that pressed Start on it. */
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
    // The page: the shell with its facts, in the browser's language, else the computer's; the CSP lets in its fonts.
    const page = await http(f, "GET", path, { lang: "pt-BR,pt;q=0.9" });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("font-src 'self'");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    const facts = JSON.parse(/<script type="application\/json" id="pots-facts">(.*?)<\/script>/.exec(page.body)![1]!);
    expect(facts).toMatchObject({ lang: "pt", local: false, user: "mia", others: [] });
    expect(facts.words.go).toBe("Aceitar e continuar");
    expect(JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec((await http(f, "GET", path)).body)![1]!).lang).toBe("zh");
    // Before Start the state says nothing of the setup.
    expect((await http(f, "GET", `${path}state`)).json).toEqual({ state: "open", mine: false, v: expect.any(Number), now: expect.any(Number), expires: expect.any(Number), local: false });
    // A request from another site is refused.
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: "https://evil.example" })).status).toBe(403);
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: null })).status).toBe(403);
    const start = await http(f, "POST", `${path}start`, { body: {} });
    expect(start.status).toBe(200);
    const header = String(start.headers["set-cookie"]);
    expect(header).toMatch(/^pots_setup=[A-Za-z0-9_-]+; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
    expect(header).not.toContain("Path");
    const cookie = cookieOf(start);
    expect(start.json.login).toMatch(/^[A-Za-z0-9_-]{24}$/);
    // The login link is the setup store's, at /g/, and not local: it shapes pi's choices as the login page does.
    expect((await f.pages.login.view(start.json.login))?.state).toBe("open");
    expect(await f.sql.all("SELECT local FROM bot_login_links")).toEqual([{ local: 0 }]);
    // The same browser again keeps its cookie; another one is refused.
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
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada" }, cookie })).json).toMatchObject({ ok: false, code: "no-model" });
    const good = await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    expect(good.json).toMatchObject({ ok: true, model: "fake-key/fake-key-small" });
    const bad = await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-large" }, cookie });
    // A short reason for the person, never the provider's raw JSON.
    expect(bad.status).toBe(502);
    expect(bad.json).toEqual({ ok: false, code: "failed", error: "400 model is overloaded" });
    expect((await http(f, "GET", `${path}state`, { cookie })).json.choice).toEqual({ model: "fake-key/fake-key-large", name: expect.any(String), ok: false, reason: "400 model is overloaded" });
    // The one that answered before is not the choice any more.
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada" }, cookie })).json).toMatchObject({ ok: false, code: "no-model" });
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
    const failed = await http(f, "POST", `${path}create`, { body: { name: "Ada" }, cookie, lang: "pt-BR" });
    expect(failed.status).toBe(500);
    expect(failed.json).toEqual({ ok: false, code: "failed", error: "Slack said invalid_auth" });
    const dir = join(f.botsDir, "ada");
    expect(JSON.parse(readFileSync(join(dir, "bot.json"), "utf8"))).toMatchObject({ name: "Ada", model: "fake-key/fake-key-small", channels: [{ id: "terminal", type: "terminal" }] });
    // The bot greets in the language the person set it up in.
    expect(readFileSync(join(dir, "first-wake.md"), "utf8")).toContain("Brazilian Portuguese");
    expect((await http(f, "GET", `${path}state`, { cookie })).json.state).toBe("started");
    // Another name on the second press changes nothing: the link keeps the bot it began.
    const made = await http(f, "POST", `${path}create`, { body: { name: "Bob" }, cookie });
    expect(made.json).toEqual({ ok: true, bot: { id: "ada", name: "Ada" }, chat: null, handoff: null });
    expect(f.state.started).toEqual(["ada", "ada"]);
    expect(existsSync(join(f.botsDir, "ada-2"))).toBe(false);
    expect(existsSync(join(f.botsDir, "bob"))).toBe(false);
    // The link ended when the bot was made, with its login link.
    const state = (await http(f, "GET", `${path}state`, { cookie })).json;
    expect(state).toMatchObject({ state: "made", bot: { id: "ada", name: "Ada" } });
    expect((await f.pages.login.view(login))?.state).toBe("revoked");
    expect((await http(f, "POST", `${path}create`, { body: { name: "Ada" }, cookie })).json).toMatchObject({ ok: false, code: "made" });
    expect((await http(f, "GET", path, { cookie })).status).toBe(410);
    // A second setup link takes the next free ID.
    const second = await started(f);
    await http(f, "POST", `${second.path}try`, { body: { model: "fake-key/fake-key-small" }, cookie: second.cookie });
    expect((await http(f, "POST", `${second.path}create`, { body: { name: "Ada" }, cookie: second.cookie })).json.bot).toEqual({ id: "ada-2", name: "Ada" });
  });

  it("works unopened for an hour, and after Start until an hour after the last action", async () => {
    const unopened = await f.host.setupLink({ local: false, language: "en", person: "mia" });
    const { path, cookie, login } = await started(f);
    f.state.now += SETUP_UNOPENED_MS - 1_000;
    expect((await http(f, "GET", `${path}ais`, { cookie })).status).toBe(200);
    f.state.now += 2_000;
    expect((await http(f, "GET", new URL(unopened.url).pathname)).status).toBe(410);
    // The action a moment ago moved the end.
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
    expect(news.choice).toMatchObject({ ok: true });
  });

  it("opens a local link only at this computer's address, with a login link that shows every way of pi's", async () => {
    const made = await f.host.setupLink({ local: true, language: "en", person: "mia" });
    expect(made).toMatchObject({ via: "local", url: `http://127.0.0.1:${f.host.port}/i/${made.url.split("/")[4]}/` });
    expect(made.note).toBeUndefined();
    const path = new URL(made.url).pathname;
    // Through the public address, by Host or by X-Forwarded-Host, a local link does not work.
    const refused = await http(f, "GET", path, { host: "pages.example.test" });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("This link works only in this computer’s browser");
    expect((await http(f, "POST", `${path}start`, { body: {}, host: "pages.example.test" })).json).toMatchObject({ ok: false, code: "local" });
    const local = await started(f, true);
    expect(await f.sql.all("SELECT local FROM bot_login_links ORDER BY id")).toEqual([{ local: 1 }]);
    expect((await http(f, "GET", `${local.path}state`, { cookie: local.cookie, origin: `http://127.0.0.1:${f.host.port}` })).json.local).toBe(true);
  });

  it("says how a link for another device would go, before it starts anything", async () => {
    expect(f.host.addresses()).toEqual({ via: "public-url", address: PUBLIC, ...(lanAddress() ? { lan: lanAddress() } : {}), lanNote: LAN_NOTE });
    writeFileSync(join(f.dir, "settings.json"), JSON.stringify({ pagePort: f.host.port }));
    expect(f.host.addresses()).toMatchObject({ via: "quick-tunnel", note: QUICK_TUNNEL_SETUP_NOTE });
  });

  it.runIf(lanAddress() !== undefined)("serves a link over the local network at the LAN address, and nothing else there, while one lives", async () => {
    lanTimes.checkMs = 200;
    const ip = lanAddress()!;
    const made = await f.host.setupLink({ local: false, lan: true, language: "en", person: "mia" });
    expect(made).toMatchObject({ via: "lan", url: `http://${ip}:${f.host.port}/i/${made.url.split("/")[4]}/`, note: LAN_NOTE });
    const path = new URL(made.url).pathname;
    const origin = `http://${ip}:${f.host.port}`;
    const page = await http(f, "GET", path, { at: ip, origin: null });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<p class="notice">This connection is not encrypted.');
    const start = await http(f, "POST", `${path}start`, { body: {}, at: ip, origin });
    expect(start.json).toMatchObject({ ok: true, login: expect.any(String) });
    // The page signs in on the setup store's login link, at the same address.
    expect((await http(f, "GET", `/g/${start.json.login}/state`, { at: ip, origin: null })).status).toBe(200);
    expect((await http(f, "GET", `/g/${start.json.login}/`, { at: ip, origin: null })).body).toContain('<p class="notice">This connection is not encrypted.');
    // Another link, of the public address, is not served there.
    const other = await f.host.setupLink({ local: false, language: "en", person: "mia" });
    expect((await http(f, "GET", new URL(other.url).pathname, { at: ip, origin: null })).status).toBe(404);
    // The kit the page loads is.
    expect((await http(f, "GET", "/__pots/kit/init/init.js", { at: ip, origin: null })).status).toBe(200);
    // The link ends: the page server stops listening there.
    await http(f, "POST", `${path}cancel`, { body: {}, cookie: cookieOf(start), at: ip, origin });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await http(f, "GET", path, { at: ip, origin: null }).catch(() => ({ status: 0 }))).status).toBe(0);
  });

  it("keeps its links across a restart", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}try`, { body: { model: "fake-key/fake-key-small" }, cookie });
    await close(f);
    f = await open(f.dir, f.state);
    expect((await http(f, "GET", `${path}state`, { cookie })).json).toMatchObject({ state: "started", choice: { model: "fake-key/fake-key-small", ok: true } });
  });
});
