import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuthInteraction, envApiKeyAuth, fauxAssistantMessage, fauxProvider, type OAuthCredential, type Provider } from "@earendil-works/pi-ai";
import { CredentialSynchronizationError, ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Cause, Effect, Exit, Layer } from "effect";
import { TestTerminal } from "effect/testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { PageHost, QUICK_TUNNEL_LOGIN_NOTE } from "../src/pages/host.ts";
import { LOGIN_MINUTES, LOGIN_UNOPENED_MS, type LoginState, loginTimes, optionsForAnotherDevice } from "../src/pages/login.ts";
import { BotPages } from "../src/pages/store.ts";
import { aiChoices } from "../src/agent/ai-choices.ts";
import { Availability } from "../src/agent/availability.ts";
import { signIn, usable } from "../src/cli/ai.ts";
import { words } from "../src/cli/words.ts";
import { KeyRefused, tryingKeys } from "../src/agent/models.ts";
import { waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";
import { recordWakes } from "./support/wakes.ts";

const PUBLIC = "https://pages.example.test";
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-login-test-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

class FakeSite {
  approved = false;
  polls = 0;
  beforeCode: Promise<void> | undefined;
  readonly code = "good-code#state-1";
}

function chat(id: string, name: string, auth: Provider["auth"]): Provider {
  const faux = fauxProvider({ provider: id, models: [{ id: `${id}-large` }, { id: `${id}-small` }] });
  // OpenAI answers a wrong key with 401 "Incorrect API key provided" and too many requests with 429 (https://platform.openai.com/docs/guides/error-codes).
  const answer = (_context: unknown, options: { apiKey?: string } | undefined) =>
    options?.apiKey?.includes("refused")
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: `401 {"error":{"message":"Incorrect API key provided: ${options.apiKey}"}}` })
      : options?.apiKey?.includes("busy")
        ? fauxAssistantMessage("", { stopReason: "error", errorMessage: '429 {"error":{"message":"Rate limit reached"}}' })
        : options?.apiKey?.includes("spent")
          ? fauxAssistantMessage("", { stopReason: "error", errorMessage: '429 {"error":{"message":"Monthly usage limit reached"}}' })
          : fauxAssistantMessage("OK");
  faux.appendResponses(Array.from({ length: 200 }, () => answer));
  return { ...faux.provider, id, name, auth };
}

const credential = (access: string): OAuthCredential => ({ type: "oauth", access, refresh: `${access}-refresh`, expires: Date.now() + 3_600_000 });

function providers(site: FakeSite): Provider[] {
  const refresh = { refresh: async (current: OAuthCredential) => current, toAuth: async (current: OAuthCredential) => ({ apiKey: current.access }) };
  return [
    chat("fake-device", "Fake Device", {
      oauth: {
        name: "Fake Device (subscription)",
        isSubscription: true,
        loginLabel: "Sign in with Fake Device",
        ...refresh,
        async login(interaction: AuthInteraction) {
          const way = await interaction.prompt({
            type: "select",
            message: "Select Fake login method:",
            options: [
              { id: "browser", label: "Browser login (default)" },
              { id: "device_code", label: "Device code login (headless)" },
            ],
          });
          if (way !== "device_code") throw new Error(`the test chose ${way}`);
          await site.beforeCode;
          interaction.notify({ type: "device_code", userCode: "WXYZ-1234", verificationUri: "https://fake.example/device", expiresInSeconds: 900 });
          for (;;) {
            interaction.signal?.throwIfAborted();
            site.polls += 1;
            if (site.approved) break;
            interaction.notify({ type: "progress", message: `Waiting for the code (${site.polls})…` });
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          interaction.notify({ type: "progress", message: "Exchanging the code…" });
          return credential("device-token");
        },
      },
    }),
    chat("fake-paste", "Fake Paste", {
      oauth: {
        name: "Fake Paste (subscription)",
        isSubscription: true,
        ...refresh,
        async login(interaction: AuthInteraction) {
          interaction.notify({ type: "auth_url", url: "https://fake.example/authorize?challenge=c1&state=state-1", instructions: "Sign in, then paste the code." });
          interaction.notify({ type: "info", message: "Help", links: [{ url: "javascript:alert(1)", label: "bad" }, { url: "https://fake.example/help", label: "Help page" }] });
          const input = await interaction.prompt({ type: "manual_code", message: "Paste the code:", placeholder: "code#state" });
          if (input === "offline") await fetch("http://127.0.0.1:1/");
          if (input !== site.code) throw new Error(`Token exchange failed: {"error":"invalid_grant","echo":"${input}"}`);
          return credential("paste-token");
        },
      },
    }),
    chat("fake-key", "Fake Key", { apiKey: envApiKeyAuth("Fake Key API key", ["FAKE_KEY_FOR_TEST"]) }),
    chat("fake-aws", "Fake AWS", {
      apiKey: {
        name: "Fake AWS credentials",
        async login(interaction) {
          const way = await interaction.prompt({
            type: "select",
            message: "Select authentication method:",
            options: [
              { id: "bearer-token", label: "Bearer token" },
              { id: "aws-profile", label: "AWS profile" },
              { id: "credential-chain", label: "Existing AWS credential chain" },
            ],
          });
          return { type: "api_key", key: `${way}:${await interaction.prompt({ type: "secret", message: "Enter bearer token" })}` };
        },
        resolve: async ({ credential: stored }) => (stored?.key ? { auth: { apiKey: stored.key } } : undefined),
      },
    }),
  ];
}

interface Fixture {
  dir: string;
  sql: Database;
  pages: BotPages;
  host: PageHost;
  models: ModelRuntime;
  site: FakeSite;
  woke: { note: string; requestId: string }[];
  state: State;
}

interface State {
  now: number;
  failWakes: number;
  probe?: Promise<void>;
}

async function open(dir: string, site: FakeSite, settings: Record<string, unknown> = { publicUrl: PUBLIC }, state: State = { now: Date.now(), failWakes: 0 }, woke: Fixture["woke"] = []): Promise<Fixture> {
  const settingsFile = join(dir, "settings.json");
  writeFileSync(settingsFile, JSON.stringify(settings));
  const models = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  for (const provider of providers(site)) models.registerNativeProvider(provider);
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const pages = await BotPages.open({
    id: "bot",
    dir,
    sql,
    secretsDir: join(dir, "secrets"),
    name: () => "Coworker",
    wakes: recordWakes(woke, state),
    print: () => {},
    clock: () => state.now,
    login: {
      models: () => models,
      defaultModel: async (provider) => (provider === "fake-device" ? "fake-device-small" : undefined),
      tryModel: async (models, model) => {
        await state.probe;
        const key = (await models.getAuth(model.split("/")[0]!).catch(() => undefined))?.auth.apiKey;
        if (key?.includes("busy")) return '429 {"error":{"message":"Rate limit reached"}}';
        return model === "fake-key/fake-key-large" ? '400 {"error":{"message":"model is overloaded"}}' : undefined;
      },
    },
  });
  const cloudflared = async (): Promise<readonly string[]> => {
    throw new Error("no cloudflared in this test");
  };
  const host = new PageHost({ home: dir, settingsFile, binDir: join(dir, "bin"), print: () => {}, cloudflared });
  await host.start();
  host.register(pages);
  await pages.resume();
  return { dir, sql, pages, host, models, site, woke, state };
}

async function close(f: Fixture): Promise<void> {
  f.pages.login.stop();
  await f.pages.stopCleanup();
  await f.host.stop();
  await f.sql.close();
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: Record<string, any>;
}

function http(f: Fixture, method: string, path: string, options: { body?: unknown; cookie?: string; origin?: string | null; lang?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.origin !== null) headers.origin = options.origin ?? PUBLIC;
    if (options.cookie) headers.cookie = options.cookie;
    if (options.lang) headers["accept-language"] = options.lang;
    const req = request({ host: "127.0.0.1", port: f.host.port, method, path, headers }, (res) => {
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

const pathOf = (url: string) => new URL(url).pathname;
const cookieOf = (answer: Answer) => {
  const header = answer.headers["set-cookie"];
  return (Array.isArray(header) ? header[0]! : header!).split(";")[0]!;
};

async function started(f: Fixture, input: { provider?: string; text?: string; person?: string; local?: boolean } = {}): Promise<{ path: string; cookie: string; link: string }> {
  const made = input.local ? await f.pages.login.create(input).then((link) => ({ link: link.id, path: `/g/${link.token}/` })) : await f.host.login(f.pages, input).then((link) => ({ link: link.link, path: pathOf(link.url) }));
  const path = made.path;
  const start = await http(f, "POST", `${path}start`, { body: {}, ...(input.local ? { origin: `http://127.0.0.1:${f.host.port}` } : {}) });
  expect(start.status).toBe(200);
  return { path, cookie: cookieOf(start), link: made.link };
}

const stateOf = async (f: Fixture, path: string, cookie: string, after?: number) => (await http(f, "GET", `${path}state${after === undefined ? "" : `?after=${after}`}`, { cookie })).json as LoginState;

async function until(f: Fixture, path: string, cookie: string, check: (state: LoginState) => boolean, what: string): Promise<LoginState> {
  let state = await stateOf(f, path, cookie);
  const deadline = Date.now() + WAIT_MS;
  while (!check(state)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(state)}`);
    state = await stateOf(f, path, cookie, state.version);
  }
  return state;
}

describe("the ways a page offers", () => {
  it("puts the way that works from another device first, marked, and leaves out the ways for the computer itself", () => {
    expect(
      optionsForAnotherDevice([
        { id: "browser", label: "Browser login (default)" },
        { id: "copy_code", label: "Copy code login (headless)" },
      ]).options,
    ).toEqual([
      { id: "copy_code", label: "Copy code login (headless)", recommended: true },
      { id: "browser", label: "Browser login" },
    ]);
    expect(optionsForAnotherDevice([{ id: "browser", label: "Sign in with browser (recommended)" }, { id: "device-code", label: "Device code" }]).options[0]).toEqual({ id: "device-code", label: "Device code", recommended: true });
    expect(optionsForAnotherDevice([{ id: "one", label: "One (default)" }, { id: "two", label: "Two" }])).toEqual({ options: [{ id: "one", label: "One (default)" }, { id: "two", label: "Two" }], hidden: [] });
    expect(
      optionsForAnotherDevice([
        { id: "api-key", label: "Google Cloud API key" },
        { id: "adc", label: "Application Default Credentials" },
        { id: "service-account", label: "Service account credentials file" },
      ]),
    ).toEqual({ options: [{ id: "api-key", label: "Google Cloud API key" }], hidden: ["Application Default Credentials", "Service account credentials file"] });
  });
});

describe("login pages", { timeout: 60_000 }, () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await open(temp(), new FakeSite());
  });
  afterEach(async () => {
    await close(f);
  });

  it("make a link that shows nothing of the login before Start, and binds it to the first browser", async () => {
    await expect(f.host.login(f.pages, { provider: "nope" })).rejects.toThrow('bad --provider "nope": pi has no login or API key for it');
    // Google does not let one app use another app's Google AI Ultra client (https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/oauth/google-ai-ultra.ts#L16-L17).
    expect(f.models.getProvider("google-ai-ultra")?.auth.oauth).toBeDefined();
    await expect(f.host.login(f.pages, { provider: "google-ai-ultra" })).rejects.toThrow('bad --provider "google-ai-ultra": Pots does not offer its login');
    const made = await f.host.login(f.pages, { provider: "fake-paste", text: "Sign in to Fake for me, please.", person: "test:@alice" });
    expect(made).toEqual({ link: "G1", url: expect.stringMatching(new RegExp(`^${PUBLIC}/g/[A-Za-z0-9_-]{24}/$`)), expires: new Date(f.state.now + LOGIN_UNOPENED_MS).toISOString(), via: "public-url" });
    const path = pathOf(made.url);
    const page = await http(f, "GET", path, { origin: null });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'; script-src 'self'");
    expect(page.headers["content-security-policy"]).toContain("font-src 'self'");
    expect(page.headers["content-security-policy"]).toContain("connect-src 'self';");
    expect(page.headers["x-frame-options"]).toBe("DENY");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.body).toContain("Coworker asks you to sign in to Fake Paste");
    expect(page.body).toContain("Sign in to Fake for me, please.");
    expect(page.body).toContain('src="../../__pots/kit/login/login.js"');
    expect((await http(f, "GET", path, { origin: null, lang: "zh-CN,zh;q=0.9" })).body).toContain("Coworker 请你登录 Fake Paste");
    const pt = await http(f, "GET", path, { origin: null, lang: "de, en;q=0.4, pt-BR;q=0.9" });
    expect(pt.body).toContain('<html lang="pt-BR">');
    expect(pt.body).toContain("Coworker pediu que você entre em Fake Paste");
    for (const file of ["login.js", "login.css"]) expect((await http(f, "GET", `/__pots/kit/login/${file}`)).status).toBe(200);
    const before = await stateOf(f, path, "");
    expect(before).toMatchObject({ id: "G1", state: "open", mine: false, provider: "fake-paste" });
    expect(before.choices).toBeUndefined();
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: "https://elsewhere.example" })).status).toBe(403);
    const refused = await http(f, "POST", `${path}start`, { body: {}, origin: "null", lang: "pt-BR" });
    expect(refused).toMatchObject({ status: 403, json: { ok: false, code: "origin", error: expect.stringContaining("de qual site") } });
    const start = await http(f, "POST", `${path}start`, { body: {} });
    expect(start.status).toBe(200);
    expect(start.headers["set-cookie"]).toEqual([expect.stringMatching(/^pots_login=[A-Za-z0-9_-]{43}; Max-Age=\d+; HttpOnly; SameSite=Strict$/)]);
    const cookie = cookieOf(start);
    const mine = await stateOf(f, path, cookie);
    expect(mine).toMatchObject({ state: "started", mine: true, expires: f.state.now + LOGIN_MINUTES * 60_000 });
    expect(mine.choices!.oauth.map((choice) => [choice.id, choice.name])).toEqual(expect.arrayContaining([["fake-device", "Fake Device"], ["fake-paste", "Fake Paste (subscription)"]]));
    expect(mine.choices!.api_key.map((choice) => choice.id)).toEqual(expect.arrayContaining(["fake-key", "fake-aws"]));
    expect([...mine.choices!.oauth, ...mine.choices!.api_key].map((choice) => choice.id)).not.toContain("google-ai-ultra");
    expect((await http(f, "POST", `${path}start`, { body: {}, cookie: "pots_login=someone-else" })).json).toMatchObject({ ok: false, code: "elsewhere" });
    expect(await stateOf(f, path, "pots_login=someone-else")).not.toHaveProperty("choices");
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: "pots_login=someone-else" })).status).toBe(403);
    expect((await http(f, "POST", `${path}start`, { body: {}, cookie })).status).toBe(200);
    expect((await f.host.list(f.pages)) as { loginLinks: unknown[] }).toMatchObject({ loginLinks: [{ link: "G1", for: "test:@alice", provider: "fake-paste", state: "started", signedIn: [] }] });
  });

  it("follows a device code while pi polls, and wakes the bot once with the provider and its models", async () => {
    const { path, cookie } = await started(f, { person: "test:@alice" });
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie })).json).toEqual({ ok: true });
    const asked = await until(f, path, cookie, (state) => state.login?.question !== undefined, "pi's question");
    expect(asked.login).toMatchObject({ provider: "fake-device", name: "Fake Device", way: "oauth", replaces: false });
    expect(asked.login!.question).toEqual({
      id: expect.any(String),
      type: "select",
      message: "Select Fake login method:",
      options: [
        { id: "device_code", label: "Device code login (headless)", recommended: true },
        { id: "browser", label: "Browser login" },
      ],
      hidden: [],
    });
    expect((await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: "other" }, cookie })).status).toBe(400);
    expect((await http(f, "POST", `${path}answer`, { body: { question: "old", value: "device_code" }, cookie })).json).toMatchObject({ code: "gone" });
    expect((await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: "device_code" }, cookie })).json).toEqual({ ok: true });
    const code = await until(f, path, cookie, (state) => state.login?.events.some((event) => event.type === "device_code") === true, "the device code");
    expect(code.login!.events).toContainEqual({ type: "device_code", userCode: "WXYZ-1234", verificationUri: "https://fake.example/device", expiresAt: f.state.now + 900_000 });
    const polled = await until(f, path, cookie, (state) => state.login?.events.some((event) => event.type === "progress" && /\(3\)/.test(event.message)) === true, "pi's polls");
    expect(polled.login!.events.filter((event) => event.type === "progress")).toHaveLength(1);
    const asking = Date.now();
    loginTimes.waitMs = 300;
    try {
      f.site.approved = true;
      const done = await until(f, path, cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the outcome");
      expect(Date.now() - asking).toBeLessThan(5_000);
      expect(done.outcomes).toEqual([{ ok: true, provider: "fake-device", name: "Fake Device", way: "oauth", replaced: false, model: "fake-device/fake-device-small", models: 2 }]);
    } finally {
      loginTimes.waitMs = 20_000;
    }
    await waitFor(() => f.woke.length === 1, { what: "the wake" });
    expect(f.woke[0]).toEqual({
      note: "login page: someone used link G1 (made for test:@alice) and signed in to Fake Device (provider fake-device, subscription), for every bot and pi on this computer. Usable now: fake-device/fake-device-large, fake-device/fake-device-small. fake-device/fake-device-small answered when Pots tried it.",
      requestId: "login:G1:1",
    });
    expect(await f.models.listCredentials()).toContainEqual({ providerId: "fake-device", type: "oauth" });
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie })).json).toEqual({ ok: true });
    const key = await until(f, path, cookie, (state) => state.login?.question?.type === "secret", "the key question");
    expect((await http(f, "POST", `${path}answer`, { body: { question: key.login!.question!.id, value: "   " }, cookie })).json).toMatchObject({ error: "It cannot be empty." });
    expect((await http(f, "POST", `${path}answer`, { body: { question: key.login!.question!.id, value: "sk-test\nmore" }, cookie })).status).toBe(400);
    expect((await http(f, "POST", `${path}answer`, { body: { question: key.login!.question!.id, value: "  sk-secret-123 " }, cookie })).json).toEqual({ ok: true });
    const second = await until(f, path, cookie, (state) => (state.outcomes?.length ?? 0) === 2, "the second outcome");
    expect(second.outcomes![1]).toEqual({ ok: true, provider: "fake-key", name: "Fake Key", way: "api_key", replaced: false, model: "fake-key/fake-key-large", modelProblem: "400 model is overloaded", models: 2 });
    await waitFor(() => f.woke.length === 2, { what: "the second wake" });
    expect(f.woke[1]!.requestId).toBe("login:G1:2");
    expect(f.woke[1]!.note).toContain("signed in to Fake Key (provider fake-key, API key)");
    expect(f.woke[1]!.note).toContain("fake-key/fake-key-large did not answer when Pots tried it with this login.");
    expect(JSON.stringify(f.woke)).not.toContain("sk-secret");
    expect(JSON.stringify(await f.models.getAuth("fake-key"))).toContain("sk-secret-123");
    expect((await http(f, "POST", `${path}done`, { body: {}, cookie })).json).toEqual({ ok: true, signedIn: 2 });
    expect((await http(f, "GET", path, { origin: null })).status).toBe(410);
    expect((await http(f, "GET", path, { origin: null })).body).toContain("All set");
    expect(f.woke).toHaveLength(2);
    expect(((await f.host.list(f.pages)) as { loginLinks: unknown[] }).loginLinks).toMatchObject([{ link: "G1", state: "done", signedIn: ["fake-device (subscription)", "fake-key (API key)"] }]);
  });

  it("takes a pasted code, shows the person pi's error but tells the bot no more than that it failed, and says a login is replaced", async () => {
    const { path, cookie } = await started(f, { provider: "fake-paste" });
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-paste", way: "oauth" }, cookie })).json).toEqual({ ok: true });
    const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "manual_code", "the code question");
    expect(asked.login!.events).toEqual([
      { type: "auth_url", url: "https://fake.example/authorize?challenge=c1&state=state-1", instructions: "Sign in, then paste the code." },
      { type: "info", message: "Help", links: [{ url: "https://fake.example/help", label: "Help page" }] },
    ]);
    expect(asked.login!.question).toEqual({ id: expect.any(String), type: "manual_code", message: "Paste the code:", placeholder: "code#state" });
    await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: "wrong#state-1" }, cookie });
    const failed = await until(f, path, cookie, (state) => (state.outcomes?.length ?? 0) === 1, "the failure");
    expect(failed.outcomes![0]).toMatchObject({ ok: false, cancelled: false, error: "Token exchange failed: invalid_grant" });
    await http(f, "POST", `${path}login`, { body: { provider: "fake-paste", way: "oauth" }, cookie });
    const again = await until(f, path, cookie, (state) => state.login?.question?.type === "manual_code", "the code question again");
    await http(f, "POST", `${path}answer`, { body: { question: again.login!.question!.id, value: f.site.code }, cookie });
    await until(f, path, cookie, (state) => state.outcomes?.[1]?.ok === true, "the login");
    await waitFor(() => f.woke.length === 1, { what: "the wake" });
    expect(f.woke[0]!.note).not.toMatch(/invalid_grant|wrong|good-code|challenge|authorize/);
    const next = await started(f);
    const choices = await stateOf(f, next.path, next.cookie);
    expect(choices.choices!.oauth.find((choice) => choice.id === "fake-paste")).toMatchObject({ replaces: true });
    expect(choices.choices!.oauth.find((choice) => choice.id === "fake-device")).toMatchObject({ replaces: false });
    const stored = choices.choices!.oauth.find((choice) => choice.id === "fake-paste")!.stored;
    await http(f, "POST", `${next.path}login`, { body: { provider: "fake-paste", way: "oauth", replace: stored }, cookie: next.cookie });
    const replacing = await until(f, next.path, next.cookie, (state) => state.login?.question !== undefined, "the code question");
    expect(replacing.login!.replaces).toBe(true);
    await http(f, "POST", `${next.path}answer`, { body: { question: replacing.login!.question!.id, value: f.site.code }, cookie: next.cookie });
    await waitFor(() => f.woke.length === 2, { what: "the wake" });
    expect(f.woke[1]!.note).toContain("It replaced the fake-paste login that pi had before.");
    f.state.now += LOGIN_MINUTES * 60_000 + 1;
    await f.pages.login.checkExpiry();
    expect(f.woke).toHaveLength(2);
  });

  it("says a sign-in replaced pi's login only when what pi stores changed, and passes on what the provider said", async () => {
    let signedIn = false;
    const kept = "Fake Outside is already signed in on this computer and keeps that sign-in.";
    f.models.registerNativeProvider(
      chat("fake-outside", "Fake Outside", {
        oauth: {
          name: "Fake Outside (subscription)",
          isSubscription: true,
          refresh: async (current: OAuthCredential) => current,
          toAuth: async () => ({}),
          async login(interaction: AuthInteraction) {
            if (signedIn) interaction.notify({ type: "info", message: kept });
            signedIn = true;
            return { type: "oauth", access: "marker", refresh: "marker", expires: Number.MAX_SAFE_INTEGER };
          },
        },
      }),
    );
    const shown: unknown[] = [];
    const signIn = async (provider: string, way: "oauth" | "api_key", key?: string) => {
      const { path, cookie } = await started(f);
      const stored = (await stateOf(f, path, cookie)).choices![way].find((choice) => choice.id === provider)!.stored;
      expect((await http(f, "POST", `${path}login`, { body: { provider, way, ...(stored ? { replace: stored } : {}) }, cookie })).json).toEqual({ ok: true });
      if (key !== undefined) {
        const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "secret", "the key question");
        await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: key }, cookie });
      }
      const outcome = (await until(f, path, cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the outcome")).outcomes![0];
      shown.push(outcome);
      return outcome;
    };
    expect(await signIn("fake-outside", "oauth")).toMatchObject({ ok: true, replaced: false });
    expect(await signIn("fake-outside", "oauth")).toMatchObject({ ok: true, replaced: false, said: [{ message: kept, links: [] }] });
    await waitFor(() => f.woke.length === 2, { what: "two wakes" });
    expect(f.woke[1]!.note).not.toContain("replaced");
    expect(f.woke[1]!.note).toContain(`fake-outside said during the sign-in: "${kept}"`);
    expect(await signIn("fake-key", "api_key", "sk-one")).toMatchObject({ ok: true, replaced: false });
    expect(await signIn("fake-key", "api_key", "sk-one")).toMatchObject({ ok: true, replaced: false });
    expect(await signIn("fake-key", "api_key", "sk-two")).toMatchObject({ ok: true, replaced: true });
    await waitFor(() => f.woke.length === 5, { what: "five wakes" });
    expect(f.woke[3]!.note).not.toContain("replaced");
    expect(f.woke[4]!.note).toContain("It replaced the fake-key key that pi had before.");
    expect(JSON.stringify([shown, f.woke])).not.toMatch(/marker|sk-one|sk-two/);
  });

  it("leaves out the ways for the computer itself, and lets the person cancel a sign-in", async () => {
    const { path, cookie } = await started(f);
    await http(f, "POST", `${path}login`, { body: { provider: "fake-aws", way: "api_key" }, cookie });
    const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "select", "the question");
    expect(asked.login!.question).toMatchObject({ options: [{ id: "bearer-token", label: "Bearer token" }], hidden: ["AWS profile", "Existing AWS credential chain"] });
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie })).json).toMatchObject({ code: "busy" });
    expect((await http(f, "POST", `${path}cancel`, { body: {}, cookie })).json).toEqual({ ok: true });
    const cancelled = await until(f, path, cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) === 1, "the cancel");
    expect(cancelled.outcomes![0]).toMatchObject({ ok: false, cancelled: true, error: "Cancelled." });
    expect((await http(f, "POST", `${path}done`, { body: {}, cookie })).json).toEqual({ ok: true, signedIn: 0 });
    expect((await http(f, "GET", path, { origin: null })).body).toContain("Sign-in link closed");
    await waitFor(() => f.woke.length === 1, { what: "the wake" });
    expect(f.woke[0]).toEqual({ note: "login page: someone pressed Done on link G1 (made for anyone) without signing in to anything.", requestId: "login:G1:end" });
  });

  it("offers every way of pi's on a link of the setup page opened on this computer", async () => {
    const { path, cookie } = await started(f, { local: true });
    await http(f, "POST", `${path}login`, { body: { provider: "fake-aws", way: "api_key" }, cookie, origin: `http://127.0.0.1:${f.host.port}` });
    const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "select", "the question");
    expect(asked.login!.question).toMatchObject({
      options: [
        { id: "bearer-token", label: "Bearer token" },
        { id: "aws-profile", label: "AWS profile" },
        { id: "credential-chain", label: "Existing AWS credential chain" },
      ],
      hidden: [],
    });
  });

  it("ends at its time: unopened after an hour, and 15 minutes after Start, stopping the sign-in that runs", async () => {
    const unopened = await f.host.login(f.pages, {});
    const { path, cookie } = await started(f, { person: "test:@bob" });
    await http(f, "POST", `${path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie });
    const asked = await until(f, path, cookie, (state) => state.login?.question !== undefined, "the question");
    await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: "device_code" }, cookie });
    await until(f, path, cookie, (state) => state.login?.events.some((event) => event.type === "device_code") === true, "the device code");
    const polls = () => f.site.polls;
    f.state.now += LOGIN_MINUTES * 60_000 + 1;
    await f.pages.login.checkExpiry();
    expect((await stateOf(f, path, cookie)).state).toBe("expired");
    const after = polls();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(polls()).toBeLessThanOrEqual(after + 1);
    expect((await http(f, "POST", `${path}answer`, { body: { question: "x", value: "y" }, cookie })).status).toBe(410);
    const page = await http(f, "GET", path, { origin: null });
    expect([page.status, page.body.includes("This link has ended")]).toEqual([410, true]);
    expect(f.woke).toEqual([{ note: expect.stringMatching(/^login page: link G2 \(made for test:@bob\) ended at .+, 15 minutes after Start, and nobody signed in\.$/), requestId: "login:G2:end" }]);
    f.state.now += LOGIN_UNOPENED_MS;
    await f.pages.login.checkExpiry();
    expect(f.woke[1]).toEqual({ note: expect.stringMatching(/^login page: link G1 \(made for anyone\) expired at .+: nobody pressed Start within an hour\.$/), requestId: "login:G1:end" });
    expect((await http(f, "GET", pathOf(unopened.url), { origin: null })).status).toBe(410);
  });

  it("is taken back with pots page unlink, which stops the sign-in and wakes nobody", async () => {
    const { path, cookie, link } = await started(f);
    await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie });
    await until(f, path, cookie, (state) => state.login?.question !== undefined, "the question");
    expect(await f.host.unlink(f.pages, `${PUBLIC}${path}`)).toBe(`Unlinked ${link}.`);
    expect((await stateOf(f, path, cookie)).state).toBe("revoked");
    expect((await http(f, "GET", path, { origin: null })).body).toContain("Coworker took this link back");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(f.woke).toEqual([]);
  });

  it("is taken back when the Quick Tunnel cannot give an address, and has its own note for one", async () => {
    await close(f);
    f = await open(f.dir, f.site, {});
    await expect(f.host.login(f.pages, {})).rejects.toThrow("no cloudflared in this test");
    expect(((await f.host.list(f.pages)) as { loginLinks: unknown[] }).loginLinks).toEqual([]);
    expect(QUICK_TUNNEL_LOGIN_NOTE).toContain("An API key typed on the page is seen as on the password page");
    expect(QUICK_TUNNEL_LOGIN_NOTE).toContain("A copy code or a pasted address is not");
    expect(QUICK_TUNNEL_LOGIN_NOTE).not.toContain("copy code is safe");
  });
});

describe("an API key typed in pots login's terminal", () => {
  it("is tried before pi gets it: a refused key is never written, an accepted one is, and another problem lets it through", async () => {
    const dir = temp();
    const auth = join(dir, "auth.json");
    const models = await ModelRuntime.create({ authPath: auth, modelsPath: join(dir, "models.json"), refreshOnCreate: false });
    for (const provider of providers(new FakeSite())) models.registerNativeProvider(provider);
    const tried: string[] = [];
    const typing = (key: string): AuthInteraction => ({ prompt: async () => key, notify: () => {} });
    const login = (key: string) => models.login("fake-key", "api_key", tryingKeys(models, "fake-key", typing(key), "fake-key-small", (model) => tried.push(model)));
    writeFileSync(auth, JSON.stringify({ "fake-paste": credential("paste-token") }, null, 2));
    const before = readFileSync(auth, "utf8");
    await expect(login("sk-refused-1")).rejects.toBeInstanceOf(KeyRefused);
    expect(readFileSync(auth, "utf8")).toBe(before);
    expect(tried).toEqual(["fake-key/fake-key-small"]);
    await login("sk-good-1");
    const good = readFileSync(auth, "utf8");
    expect(good).toContain("sk-good-1");
    await expect(login("sk-refused-2")).rejects.toBeInstanceOf(KeyRefused);
    expect(readFileSync(auth, "utf8")).toBe(good);
    await login("sk-busy-1");
    expect(readFileSync(auth, "utf8")).toContain("sk-busy-1");
  });
});

describe("pots login with an API key that pi saved but could not synchronize", () => {
  it("says it is signed in, as the login page does", async () => {
    const dir = temp();
    const models = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
    for (const provider of providers(new FakeSite())) models.registerNativeProvider(provider);
    const login = models.login.bind(models);
    models.login = async (provider, type, interaction, options) => {
      const saved = await login(provider, type, interaction, options);
      throw new CredentialSynchronizationError(provider, "login", saved, { cause: new Error("models did not refresh") });
    };
    const offered = await aiChoices(models, words(), false);
    const said: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void said.push(args.join(" ")));
    try {
      await Effect.runPromiseExit(
        Effect.gen(function* () {
          for (let n = 0; n < offered.ready.length + offered.subscriptions.length + 1; n++) yield* TestTerminal.inputKey("down");
          yield* TestTerminal.inputKey("enter");
          yield* TestTerminal.inputKey("enter");
          for (let n = 0; n < offered.apiKey.findIndex((item) => item.id === "fake-key"); n++) yield* TestTerminal.inputKey("down");
          yield* TestTerminal.inputKey("enter");
          yield* TestTerminal.inputText("sk-good-1");
          yield* TestTerminal.inputKey("enter");
          yield* TestTerminal.endInput;
          yield* signIn(models);
        }).pipe(Effect.provide(Layer.mergeAll(TestTerminal.layer(), NodeFileSystem.layer, NodePath.layer))),
      );
    } finally {
      log.mockRestore();
    }
    expect(said).toContain(words().signInDone);
    expect(said.join("\n")).not.toContain("synchroniz");
    expect((await models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-good-1");
  });

  it("says that the key is saved and what failed when its models cannot be read, and pots login ends without a crash", async () => {
    const dir = temp();
    const models = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
    for (const provider of providers(new FakeSite())) {
      const unread: Provider["auth"] = {
        apiKey: {
          ...provider.auth.apiKey!,
          check: async ({ credential }) => {
            if (credential) throw new Error("the model list did not load");
            return undefined;
          },
        },
      };
      models.registerNativeProvider(provider.id === "fake-key" ? { ...provider, auth: unread } : provider);
    }
    const offered = await aiChoices(models, words(), false);
    const said: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void said.push(args.join(" ")));
    let exit: Exit.Exit<void, unknown>;
    try {
      exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          for (let n = 0; n < offered.ready.length + offered.subscriptions.length + 1; n++) yield* TestTerminal.inputKey("down");
          yield* TestTerminal.inputKey("enter");
          yield* TestTerminal.inputKey("enter");
          for (let n = 0; n < offered.apiKey.findIndex((item) => item.id === "fake-key"); n++) yield* TestTerminal.inputKey("down");
          yield* TestTerminal.inputKey("enter");
          yield* TestTerminal.inputText("sk-good-1");
          yield* TestTerminal.inputKey("enter");
          yield* TestTerminal.endInput;
          yield* signIn(models);
        }).pipe(Effect.provide(Layer.mergeAll(TestTerminal.layer(), NodeFileSystem.layer, NodePath.layer))),
      );
    } finally {
      log.mockRestore();
    }
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false);
    const [saved] = words().modelsUnread(true, "\0").split("\0");
    expect(said).toContain(words().signInDone);
    expect(said.filter((text) => text.includes(saved!) && text.includes("the model list did not load"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))["fake-key"]).toEqual({ type: "api_key", key: "sk-good-1" });
    const listed = await Effect.runPromiseExit(usable(models));
    expect(Exit.isFailure(listed) && Cause.hasDies(listed.cause)).toBe(false);
    expect(Exit.isFailure(listed) && (Cause.squash(listed.cause) as Error).message).toContain("the model list did not load");
  });
});

describe("an API key typed on a gateway's login or setup page", () => {
  it("is tried with the provider itself while Pots holds the provider's model: a refused key is not written, and the hold stays", async () => {
    const dir = temp();
    const auth = join(dir, "auth.json");
    const models = await ModelRuntime.create({ authPath: auth, modelsPath: join(dir, "models.json"), refreshOnCreate: false });
    for (const provider of providers(new FakeSite())) models.registerNativeProvider(provider);
    const typing = (key: string): AuthInteraction => ({ prompt: async () => key, notify: () => {} });
    await models.login("fake-key", "api_key", typing("sk-spent-1"));
    const availability = new Availability({ authFile: auth });
    const watched = availability.wrap(models);
    await watched.completeSimple(models.getModel("fake-key", "fake-key-small")!, { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] });
    expect(availability.held("fake-key", "fake-key-small")).toMatchObject({ cause: "limit" });
    const before = readFileSync(auth, "utf8");
    await expect(watched.login("fake-key", "api_key", tryingKeys(watched, "fake-key", typing("sk-refused-1"), "fake-key-small"))).rejects.toBeInstanceOf(KeyRefused);
    expect(readFileSync(auth, "utf8")).toBe(before);
    expect(availability.held("fake-key", "fake-key-small")).toMatchObject({ cause: "limit" });
  });
});

describe("login pages under load and with odd keys", { timeout: 60_000 }, () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await open(temp(), new FakeSite());
  });
  afterEach(async () => {
    await close(f);
  });

  async function signInKey(path: string, cookie: string, key: string): Promise<LoginState> {
    const now = await stateOf(f, path, cookie);
    const before = now.outcomes?.length ?? 0;
    const stored = now.choices!.api_key.find((choice) => choice.id === "fake-key")!.stored;
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key", ...(stored ? { replace: stored } : {}) }, cookie })).json).toEqual({ ok: true });
    const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "secret", "the key question");
    expect((await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: key }, cookie })).json).toEqual({ ok: true });
    return until(f, path, cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > before, "the outcome");
  }

  it("stores a key that looks like a command or a variable as it was typed, and runs nothing", async () => {
    const marker = join(f.dir, "ran");
    process.env.POTS_LOGIN_TEST_VAR = "from-the-environment";
    try {
      const { path, cookie } = await started(f);
      // pi runs a key that starts with ! as a shell command and uses its output (https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/resolve-config-value.ts#L140).
      const command = `!touch ${marker} && echo from-a-command`;
      expect((await signInKey(path, cookie, command)).outcomes!.at(-1)).toMatchObject({ ok: true, provider: "fake-key" });
      expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe(command);
      expect(existsSync(marker)).toBe(false);
      // pi reads $NAME and ${NAME} as environment variables, and $$ and $! as a literal $ and ! (https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/resolve-config-value.ts#L141-L142).
      const variable = "sk-$POTS_LOGIN_TEST_VAR-${POTS_LOGIN_TEST_VAR}-$$-$!x";
      expect((await signInKey(path, cookie, variable)).outcomes!.at(-1)).toMatchObject({ ok: true, provider: "fake-key", replaced: true });
      expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe(variable);
      const fresh = await ModelRuntime.create({ authPath: join(f.dir, "auth.json"), modelsPath: join(f.dir, "models.json"), refreshOnCreate: false });
      for (const provider of providers(f.site)) fresh.registerNativeProvider(provider);
      expect((await fresh.getAuth("fake-key"))?.auth.apiKey).toBe(variable);
      expect(readFileSync(join(f.dir, "auth.json"), "utf8")).not.toContain("from-the-environment");
      expect(existsSync(marker)).toBe(false);
      expect(f.woke.map((wake) => wake.note).join("\n")).not.toMatch(/POTS_LOGIN_TEST_VAR|from-a-command|touch/);
    } finally {
      delete process.env.POTS_LOGIN_TEST_VAR;
    }
  });

  it("tries a key with $ or ! with the provider as it was typed, and stores it so pi reads back the same key", async () => {
    const typed = "sk-pay$day!x";
    const complete = f.models.completeSimple.bind(f.models);
    f.models.completeSimple = async (model, context, options) =>
      options?.apiKey === undefined || options.apiKey === typed
        ? complete(model, context, options)
        : fauxAssistantMessage("", { stopReason: "error", errorMessage: '401 {"error":{"message":"Incorrect API key provided"}}' });
    const { path, cookie } = await started(f);
    expect((await signInKey(path, cookie, typed)).outcomes!.at(-1)).toMatchObject({ ok: true, provider: "fake-key" });
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe(typed);
  });

  it("never saves a key the provider refuses, leaves the login before it as it was, says so, and wakes nobody", async () => {
    const { path, cookie } = await started(f);
    const auth = join(f.dir, "auth.json");
    const file = () => (existsSync(auth) ? readFileSync(auth, "utf8") : undefined);
    writeFileSync(auth, JSON.stringify({ "fake-paste": credential("paste-token") }, null, 2));
    const untouched = file();
    const refused = await signInKey(path, cookie, "sk-refused-1");
    expect(refused.outcomes!.at(-1)).toEqual({ ok: false, provider: "fake-key", name: "Fake Key", way: "api_key", cancelled: false, refused: true, error: "The provider refused this key." });
    expect(file()).toBe(untouched);
    expect(await f.models.getAvailable("fake-key")).toEqual([]);
    expect((await signInKey(path, cookie, "sk-good-1")).outcomes!.at(-1)).toMatchObject({ ok: true, provider: "fake-key" });
    await waitFor(() => f.woke.length === 1, { what: "the good key's wake" });
    const good = file();
    expect(good).toContain("sk-good-1");
    expect((await signInKey(path, cookie, "sk-refused-2")).outcomes!.at(-1)).toMatchObject({ ok: false, refused: true });
    expect(file()).toBe(good);
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-good-1");
    expect(f.woke).toHaveLength(1);
    expect(JSON.stringify(await stateOf(f, path, cookie))).not.toContain("sk-");
    expect((await http(f, "POST", `${path}done`, { body: {}, cookie })).json).toEqual({ ok: true, signedIn: 1 });
  });

  it("says when this computer cannot connect to the provider, so the page can say what to do", async () => {
    const { path, cookie } = await started(f);
    const signIn = async (code: string, outcomes: number) => {
      await http(f, "POST", `${path}login`, { body: { provider: "fake-paste", way: "oauth" }, cookie });
      const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "manual_code", "the code question");
      await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: code }, cookie });
      return (await until(f, path, cookie, (state) => state.outcomes?.length === outcomes, "the outcome")).outcomes!.at(-1);
    };
    expect(await signIn("offline", 1)).toMatchObject({ ok: false, noConnection: true, error: "fetch failed" });
    expect(await signIn("wrong", 2)).not.toHaveProperty("noConnection");
  });

  it("saves a key whose try fails for another reason, and says why", async () => {
    const { path, cookie } = await started(f);
    const busy = await signInKey(path, cookie, "sk-busy-1");
    expect(busy.outcomes!.at(-1)).toMatchObject({ ok: true, provider: "fake-key", modelProblem: expect.stringContaining("429") });
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-busy-1");
    expect(readFileSync(join(f.dir, "auth.json"), "utf8")).toContain("sk-busy-1");
    await waitFor(() => f.woke.length === 1, { what: "the wake of the saved key" });
  });

  it("names the providers as the setup page does, in the page's language, with their icons", async () => {
    const { path, cookie } = await started(f);
    const zh = (await http(f, "GET", `${path}state`, { cookie, lang: "zh-CN" })).json as LoginState;
    const oauth = zh.choices!.oauth.map((choice) => choice.name);
    expect(new Set(oauth).size).toBe(oauth.length);
    expect(oauth).toEqual(expect.arrayContaining(["Fake Device", "Fake Paste (subscription)"]));
  });

  it("waits for news on a started link also after a restart", async () => {
    const { path, cookie } = await started(f);
    const first = await stateOf(f, path, cookie);
    await close(f);
    f = await open(f.dir, f.site, { publicUrl: PUBLIC }, f.state, f.woke);
    loginTimes.waitMs = 300;
    try {
      const began = Date.now();
      await stateOf(f, path, cookie, (await stateOf(f, path, cookie)).version);
      expect(Date.now() - began).toBeGreaterThanOrEqual(250);
      expect(first.state).toBe("started");
    } finally {
      loginTimes.waitMs = 20_000;
    }
  });

  it("starts one sign-in when a page asks twice at once, and unlink stops it", async () => {
    const { path, cookie, link } = await started(f);
    const list = f.models.listCredentials.bind(f.models);
    let listed!: () => void;
    const held = new Promise<void>((resolve) => (listed = resolve));
    f.models.listCredentials = async (...args) => {
      await held;
      return list(...args);
    };
    const asking = [1, 2].map(() => http(f, "POST", `${path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    listed();
    const asks = await Promise.all(asking);
    expect(asks.map((ask) => ask.status).sort()).toEqual([200, 409]);
    const running = await until(f, path, cookie, (state) => state.login?.question?.type === "select", "the way question");
    await http(f, "POST", `${path}answer`, { body: { question: running.login!.question!.id, value: "device_code" }, cookie });
    await waitFor(() => f.site.polls > 0, { what: "pi to poll" });
    expect(await f.host.unlink(f.pages, link)).toBe(`Unlinked ${link}.`);
    const polls = f.site.polls;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(f.site.polls).toBeLessThanOrEqual(polls + 1);
    const next = await started(f);
    expect((await http(f, "POST", `${next.path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie: next.cookie })).json).toEqual({ ok: true });
    await until(f, next.path, next.cookie, (state) => state.login?.question?.type === "select", "the way question on a new link");
  });

  it("refuses a sign-in when the link ends while pi lists its providers", async () => {
    const { path, cookie, link } = await started(f);
    const list = f.models.listCredentials.bind(f.models);
    let listed!: () => void;
    const held = new Promise<void>((resolve) => (listed = resolve));
    f.models.listCredentials = async (...args) => {
      await held;
      return list(...args);
    };
    const asked = http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await f.pages.revoke(link);
    listed();
    expect((await asked).status).toBe(410);
  });

  it("tells the bot of a login once pi has it, also when the link ends or Pots restarts while a model is tried", async () => {
    let answer!: () => void;
    f.state.probe = new Promise<void>((resolve) => (answer = resolve));
    const { path, cookie } = await started(f);
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie })).json).toEqual({ ok: true });
    const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "secret", "the key question");
    await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: "sk-slow" }, cookie });
    await waitFor(async () => (await f.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM bot_logins"))!.n > 0, { what: "the login's row" });
    f.state.now += LOGIN_MINUTES * 60_000 + 1;
    await f.pages.login.checkExpiry();
    expect(f.woke.map((wake) => wake.note).join("\n")).not.toContain("nobody signed in");
    const { dir, site, state, woke } = f;
    await close(f);
    answer();
    f = await open(dir, site, { publicUrl: PUBLIC }, { ...state, probe: undefined }, woke);
    await waitFor(() => woke.length > 0, { what: "the login's wake" });
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note).toContain("signed in to Fake Key (provider fake-key, API key)");
    expect(woke[0]!.note).not.toMatch(/restarted|lost|nobody/);
  });

  it("writes the login down before pi lists its models, so the link's end says nothing of nobody, and wakes once", async () => {
    let saved = false;
    let listed!: () => void;
    const held = new Promise<void>((resolve) => (listed = resolve));
    const login = f.models.login.bind(f.models);
    f.models.login = async (...args) => {
      const credential = await login(...args);
      saved = true;
      return credential;
    };
    for (const name of ["getAvailable", "getAvailableOfType"] as const) {
      const list = (f.models[name] as (...args: unknown[]) => Promise<unknown>).bind(f.models);
      (f.models as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        if (saved) await held;
        return list(...args);
      };
    }
    const { path, cookie } = await started(f);
    expect((await http(f, "POST", `${path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie })).json).toEqual({ ok: true });
    const asked = await until(f, path, cookie, (state) => state.login?.question?.type === "secret", "the key question");
    await http(f, "POST", `${path}answer`, { body: { question: asked.login!.question!.id, value: "sk-listed-later" }, cookie });
    await waitFor(async () => (await f.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM bot_logins"))!.n > 0, { what: "the login's row while pi lists" });
    expect(saved).toBe(true);
    f.state.now += LOGIN_MINUTES * 60_000 + 1;
    await f.pages.login.checkExpiry();
    expect(f.woke.map((wake) => wake.note).join("\n")).not.toContain("nobody signed in");
    listed();
    await waitFor(() => f.woke.length > 0, { what: "the login's wake" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(f.woke).toHaveLength(1);
    expect(f.woke[0]!.note).toContain("signed in to Fake Key (provider fake-key, API key)");
  });

  it("asks before replacing a login the page did not show, or one that changed after the person confirmed", async () => {
    const quiet = await started(f);
    expect((await stateOf(f, quiet.path, quiet.cookie)).choices!.api_key.find((choice) => choice.id === "fake-key")).toEqual({ id: "fake-key", name: "Fake Key", replaces: false });
    const other = await started(f);
    await signInKey(other.path, other.cookie, "sk-first");
    expect((await http(f, "POST", `${quiet.path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: quiet.cookie })).json).toEqual({ ok: true });
    const ask = await until(f, quiet.path, quiet.cookie, (state) => state.login?.question !== undefined, "a question");
    expect(ask.login!.question).toMatchObject({ type: "replace", provider: "Fake Key" });
    await http(f, "POST", `${quiet.path}answer`, { body: { question: ask.login!.question!.id, value: "cancel" }, cookie: quiet.cookie });
    await until(f, quiet.path, quiet.cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the cancel");
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-first");

    const confirmed = (await stateOf(f, quiet.path, quiet.cookie)).choices!.api_key.find((choice) => choice.id === "fake-key")!.stored;
    expect(confirmed).toEqual(expect.any(String));
    await signInKey(other.path, other.cookie, "sk-second");
    expect((await http(f, "POST", `${quiet.path}login`, { body: { provider: "fake-key", way: "api_key", replace: confirmed }, cookie: quiet.cookie })).json).toEqual({ ok: true });
    const again = await until(f, quiet.path, quiet.cookie, (state) => state.login?.question !== undefined, "a question");
    expect(again.login!.question).toMatchObject({ type: "replace" });
    await http(f, "POST", `${quiet.path}answer`, { body: { question: again.login!.question!.id, value: "replace" }, cookie: quiet.cookie });
    const key = await until(f, quiet.path, quiet.cookie, (state) => state.login?.question?.type === "secret", "the key question");
    await http(f, "POST", `${quiet.path}answer`, { body: { question: key.login!.question!.id, value: "sk-third" }, cookie: quiet.cookie });
    await until(f, quiet.path, quiet.cookie, (state) => state.login === undefined && state.outcomes?.at(-1)?.ok === true, "the login");
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-third");
    await waitFor(() => f.woke.length === 3, { what: "three wakes" });
    expect(f.woke[2]!.note).toContain("It replaced the fake-key key that pi had before.");
  });

  it("counts a login that pi saved but whose models did not follow", async () => {
    const login = f.models.login.bind(f.models);
    f.models.login = async (provider, type, interaction, options) => {
      const saved = await login(provider, type, interaction, options);
      throw new CredentialSynchronizationError(provider, "login", saved, { cause: new Error("models did not refresh") });
    };
    const { path, cookie } = await started(f);
    expect((await signInKey(path, cookie, "sk-synced-later")).outcomes!.at(-1)).toMatchObject({ ok: true, provider: "fake-key" });
    await waitFor(() => f.woke.length === 1, { what: "the login's wake" });
    expect(f.woke[0]!.note).toContain("signed in to Fake Key");
  });

  function holdLogins(): () => void {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const login = f.models.login.bind(f.models);
    f.models.login = async (...args) => {
      const saved = await login(...args);
      await held;
      return saved;
    };
    return release;
  }

  it("asks before replacing a login that came while this one waited for its turn, and says it replaced it", async () => {
    const first = await started(f);
    const second = await started(f);
    for (const page of [first, second]) expect((await stateOf(f, page.path, page.cookie)).choices!.api_key.find((choice) => choice.id === "fake-key")!.replaces).toBe(false);
    const release = holdLogins();
    expect((await http(f, "POST", `${first.path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: first.cookie })).json).toEqual({ ok: true });
    const one = await until(f, first.path, first.cookie, (state) => state.login?.question?.type === "secret", "the first key question");
    await http(f, "POST", `${first.path}answer`, { body: { question: one.login!.question!.id, value: "sk-first" }, cookie: first.cookie });
    expect((await http(f, "POST", `${second.path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: second.cookie })).json).toEqual({ ok: true });
    const waiting = await until(f, second.path, second.cookie, (state) => state.login?.events.some((event) => event.type === "progress" && event.message.includes("Waiting")) === true, "the second to wait");
    expect(waiting.login!.question).toBeUndefined();
    release();
    const ask = await until(f, second.path, second.cookie, (state) => state.login?.question?.type === "replace", "the replace question");
    expect(ask.login!.question).toMatchObject({ type: "replace", provider: "Fake Key" });
    expect(ask.login!.replaces).toBe(true);
    await http(f, "POST", `${second.path}answer`, { body: { question: ask.login!.question!.id, value: "replace" }, cookie: second.cookie });
    const two = await until(f, second.path, second.cookie, (state) => state.login?.question?.type === "secret", "the second key question");
    await http(f, "POST", `${second.path}answer`, { body: { question: two.login!.question!.id, value: "sk-second" }, cookie: second.cookie });
    const done = await until(f, second.path, second.cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the second outcome");
    expect(done.outcomes![0]).toMatchObject({ ok: true, replaced: true });
    expect((await stateOf(f, first.path, first.cookie)).outcomes![0]).toMatchObject({ ok: true, replaced: false });
    await waitFor(() => f.woke.length === 2, { what: "two wakes" });
    expect(f.woke[0]!.note).not.toContain("It replaced");
    expect(f.woke[1]!.note).toContain("It replaced the fake-key key that pi had before.");
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-second");
  });

  it("replaces nothing when the person says no on the replace question", async () => {
    const first = await started(f);
    const second = await started(f);
    const release = holdLogins();
    await http(f, "POST", `${first.path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: first.cookie });
    const one = await until(f, first.path, first.cookie, (state) => state.login?.question?.type === "secret", "the first key question");
    await http(f, "POST", `${first.path}answer`, { body: { question: one.login!.question!.id, value: "sk-kept" }, cookie: first.cookie });
    await http(f, "POST", `${second.path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: second.cookie });
    release();
    const ask = await until(f, second.path, second.cookie, (state) => state.login?.question?.type === "replace", "the replace question");
    await http(f, "POST", `${second.path}answer`, { body: { question: ask.login!.question!.id, value: "cancel" }, cookie: second.cookie });
    const done = await until(f, second.path, second.cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the second outcome");
    expect(done.outcomes![0]).toMatchObject({ ok: false, cancelled: true });
    expect((await f.models.getAuth("fake-key"))?.auth.apiKey).toBe("sk-kept");
  });

  it("lets a sign-in on a new link take the place of one someone started and left on another link", async () => {
    const left = await started(f);
    const fresh = await started(f);
    expect((await http(f, "POST", `${left.path}login`, { body: { provider: "fake-paste", way: "oauth" }, cookie: left.cookie })).json).toEqual({ ok: true });
    await until(f, left.path, left.cookie, (state) => state.login?.question?.type === "manual_code", "the first code question");
    expect((await http(f, "POST", `${fresh.path}login`, { body: { provider: "fake-paste", way: "oauth" }, cookie: fresh.cookie })).json).toEqual({ ok: true });
    const asked = await until(f, fresh.path, fresh.cookie, (state) => state.login?.question?.type === "manual_code", "the new code question");
    const gone = await until(f, left.path, left.cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the first to end");
    expect(gone.outcomes![0]).toMatchObject({ ok: false, provider: "fake-paste", cancelled: false, superseded: true });
    await http(f, "POST", `${fresh.path}answer`, { body: { question: asked.login!.question!.id, value: f.site.code }, cookie: fresh.cookie });
    const done = await until(f, fresh.path, fresh.cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the new outcome");
    expect(done.outcomes![0]).toMatchObject({ ok: true, provider: "fake-paste" });
    await waitFor(() => f.woke.length === 1, { what: "the login's wake" });
    expect((await http(f, "POST", `${left.path}done`, { body: {}, cookie: left.cookie })).json).toEqual({ ok: true, signedIn: 0 });
    await waitFor(() => f.woke.length === 2, { what: "the first link's end" });
    expect(f.woke[1]!.note).toContain("pressed Done");
    expect(f.woke[1]!.note).not.toContain("failed");
  });

  it("lets a sign-in that waits for its turn take the place of the one before, once that one waits for its person again", async () => {
    let shown!: () => void;
    f.site.beforeCode = new Promise<void>((resolve) => (shown = resolve));
    const first = await started(f);
    const second = await started(f);
    expect((await http(f, "POST", `${first.path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie: first.cookie })).json).toEqual({ ok: true });
    const way = await until(f, first.path, first.cookie, (state) => state.login?.question?.type === "select", "the way question");
    await http(f, "POST", `${first.path}answer`, { body: { question: way.login!.question!.id, value: "device_code" }, cookie: first.cookie });
    expect((await http(f, "POST", `${second.path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie: second.cookie })).json).toEqual({ ok: true });
    await until(f, second.path, second.cookie, (state) => state.login?.events.some((event) => event.type === "progress" && event.message.includes("Waiting")) === true, "the second to wait");
    shown();
    const gone = await until(f, first.path, first.cookie, (state) => state.login === undefined && (state.outcomes?.length ?? 0) > 0, "the first to end");
    expect(gone.outcomes![0]).toMatchObject({ ok: false, superseded: true });
    await until(f, second.path, second.cookie, (state) => state.login?.question?.type === "select", "the second's way question");
  });
});

describe("login pages after a restart", { timeout: 60_000 }, () => {
  it("end a link whose sign-in a restart lost, wake the bot once, and send a wake that failed again", async () => {
    const dir = temp();
    const site = new FakeSite();
    const woke: Fixture["woke"] = [];
    const state = { now: Date.now(), failWakes: 0 };
    let f = await open(dir, site, { publicUrl: PUBLIC }, state, woke);
    const running = await started(f, { person: "test:@alice" });
    const idle = await started(f);
    await http(f, "POST", `${running.path}login`, { body: { provider: "fake-device", way: "oauth" }, cookie: running.cookie });
    await until(f, running.path, running.cookie, (s) => s.login?.question !== undefined, "the question");
    state.failWakes = 1;
    await close(f);
    f = await open(dir, site, { publicUrl: PUBLIC }, state, woke);
    expect(woke).toEqual([]);
    expect(await f.sql.get("SELECT state FROM bot_login_links WHERE id = 1")).toEqual({ state: "started" });
    await close(f);
    f = await open(dir, site, { publicUrl: PUBLIC }, state, woke);
    expect(woke).toEqual([
      {
        note: "login page: Pots restarted while someone was signing in to fake-device on link G1 (made for test:@alice), so that sign-in was lost and the link ended. A new link (pots page login) lets them try again.",
        requestId: "login:G1:end",
      },
    ]);
    expect((await http(f, "GET", running.path, { origin: null })).body).toContain("Pots restarted");
    expect(await stateOf(f, idle.path, idle.cookie)).toMatchObject({ state: "started", mine: true });
    await http(f, "POST", `${idle.path}login`, { body: { provider: "fake-key", way: "api_key" }, cookie: idle.cookie });
    const key = await until(f, idle.path, idle.cookie, (s) => s.login?.question !== undefined, "the question");
    await http(f, "POST", `${idle.path}answer`, { body: { question: key.login!.question!.id, value: "sk-1" }, cookie: idle.cookie });
    await waitFor(() => woke.length === 2, { what: "the login's wake" });
    expect(woke[1]!.requestId).toBe("login:G2:1");
    await close(f);
    f = await open(dir, site, { publicUrl: PUBLIC }, state, woke);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(woke).toHaveLength(2);
    await http(f, "POST", `${idle.path}done`, { body: {}, cookie: idle.cookie });
    state.now += 8 * 86_400_000;
    await f.pages.cleanup();
    expect(((await f.host.list(f.pages)) as { loginLinks: unknown[] }).loginLinks).toEqual([]);
    await close(f);
  });
});
