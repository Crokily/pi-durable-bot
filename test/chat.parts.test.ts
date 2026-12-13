import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { type StatusFacts, statusFacts } from "../src/bot/status-facts.ts";
import { TerminalDm } from "../src/channels/terminal/dm.ts";
import { CHAT_IDLE_MS, CHAT_UNOPENED_MS, chatTimes } from "../src/pages/chat.ts";
import { PageHost } from "../src/pages/host.ts";
import { BotPages } from "../src/pages/store.ts";
import { recordWakes } from "./support/wakes.ts";

// The chat page's link (/c/<token>/) from outside, in this process: a real page server and a bot's links in a SQLite
// file, its terminal DM in the bot folder, written by the test as the terminal channel writes the bot's lines. The test
// is the person's browser, and pots chat beside it (TerminalDm, as pots chat uses it).

const PUBLIC = "https://pages.example.test";
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-chat-test-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  dir: string;
  sql: Database;
  pages: BotPages;
  host: PageHost;
  dm: TerminalDm;
  state: { now: number; status: StatusFacts };
}

async function open(dir: string): Promise<Fixture> {
  const settingsFile = join(dir, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ publicUrl: PUBLIC }));
  const state = { now: Date.now(), status: { running: true, channels: ["terminal"] } as StatusFacts };
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const pages = await BotPages.open({
    id: "ada",
    dir,
    sql,
    secretsDir: join(dir, "secrets"),
    name: () => "Ada",
    wakes: recordWakes([]),
    print: () => {},
    clock: () => state.now,
    chat: { status: async () => state.status },
  });
  const cloudflared = async (): Promise<readonly string[]> => {
    throw new Error("no cloudflared in this test");
  };
  const host = new PageHost({ home: dir, settingsFile, binDir: join(dir, "bin"), print: () => {}, cloudflared });
  await host.start();
  host.register(pages);
  await pages.resume();
  return { dir, sql, pages, host, dm: new TerminalDm(dir), state };
}

async function close(f: Fixture): Promise<void> {
  f.pages.chat.stop();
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

function http(f: Fixture, method: string, path: string, options: { body?: unknown; raw?: Buffer; headers?: Record<string, string>; cookie?: string; origin?: string | null; host?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.origin !== null) headers.origin = options.origin ?? PUBLIC;
    if (options.cookie) headers.cookie = options.cookie;
    if (options.host) headers.host = options.host;
    const req = request({ host: "127.0.0.1", port: f.host.port, method, path, headers }, (res) => {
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
    req.end(options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)));
  });
}

const cookieOf = (answer: Answer) => {
  const header = answer.headers["set-cookie"];
  return (Array.isArray(header) ? header[0]! : header!).split(";")[0]!;
};

/** A line as the terminal channel writes the bot's. */
function botLine(f: Fixture, line: Record<string, unknown>): string {
  mkdirSync(f.dm.dir, { recursive: true });
  const id = `m-${Math.random().toString(36).slice(2)}`;
  appendFileSync(f.dm.file, `${JSON.stringify({ id, type: "message", at: Date.now(), place: f.dm.place, person: "bot", ...line })}\n`);
  return id;
}

/** A chat link of pots chat --link, and a browser that pressed Start. */
async function started(f: Fixture): Promise<{ path: string; cookie: string; link: string }> {
  const made = await f.host.chat(f.pages, { local: false });
  const path = new URL(made.url).pathname;
  const start = await http(f, "POST", `${path}start`, { body: {} });
  expect(start.status).toBe(200);
  return { path, cookie: cookieOf(start), link: made.link };
}

describe("the chat link", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await open(temp());
    return () => close(f);
  });

  it("binds to the browser that pressed Start, and shows the page's facts", async () => {
    const made = await f.host.chat(f.pages, { local: false });
    expect(made).toMatchObject({ link: "C1", via: "public-url", url: expect.stringMatching(new RegExp(`^${PUBLIC}/c/[A-Za-z0-9_-]{24}/$`)) });
    const path = new URL(made.url).pathname;
    const page = await http(f, "GET", path);
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("font-src 'self'");
    const facts = JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec(page.body)![1]!);
    expect(facts).toMatchObject({ name: "Ada", lang: "en", local: false, mine: false });
    expect(page.body).toContain("<title>Chat with Ada</title>");
    expect(page.body).toContain('src="../../__pots/kit/init/chat.js"');
    expect(page.body).toContain('id="go"');
    expect((await http(f, "POST", `${path}start`, { body: {}, origin: "https://evil.example" })).status).toBe(403);
    const start = await http(f, "POST", `${path}start`, { body: {} });
    const header = String(start.headers["set-cookie"]);
    expect(header).toMatch(/^pots_chat=[A-Za-z0-9_-]+; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
    const resumed = await http(f, "GET", path, { cookie: cookieOf(start) });
    expect(resumed.body).toContain('"mine":true');
    expect(resumed.body).not.toContain('id="go"');
    expect((await http(f, "GET", path)).status).toBe(403);
    expect((await http(f, "POST", `${path}start`, { body: {} })).json).toMatchObject({ ok: false, code: "elsewhere" });
    expect((await http(f, "GET", `${path}state`)).json).toMatchObject({ ok: false, code: "elsewhere" });
    // pots page list and unlink know it, as the bot's other links.
    const listed = (await f.host.list(f.pages)) as { chatLinks: unknown[] };
    expect(listed.chatLinks).toEqual([expect.objectContaining({ link: "C1", url: made.url, state: "started" })]);
    expect(await f.host.unlink(f.pages, made.url)).toBe("Unlinked C1.");
    expect((await http(f, "GET", `${path}state`, { cookie: cookieOf(start) })).json).toMatchObject({ ok: false, code: "revoked" });
  });

  it("opens a link of the setup page only with its hand-off code, at once", async () => {
    const made = await f.pages.chat.create({ handoff: true });
    const path = `/c/${made.token}/`;
    const before = await http(f, "GET", path);
    expect(before.status).toBe(403);
    expect(before.body).not.toContain(made.handoff!);
    expect(before.body).not.toContain('id="go"');
    expect((await http(f, "POST", `${path}start`, { body: {} })).json).toMatchObject({ ok: false, code: "elsewhere" });
    expect((await http(f, "POST", `${path}start`, { body: { handoff: "wrong" } })).json).toMatchObject({ ok: false, code: "elsewhere" });
    const start = await http(f, "POST", `${path}start`, { body: { handoff: made.handoff } });
    expect(start.json).toMatchObject({ ok: true });
    // The code worked once: another browser with it is refused.
    expect((await http(f, "POST", `${path}start`, { body: { handoff: made.handoff } })).json).toMatchObject({ ok: false, code: "elsewhere" });
  });

  it("shows the page and pots chat every line, and sends a message once per ID, also while the bot does not run", async () => {
    const { path, cookie } = await started(f);
    f.dm.say("from pots chat");
    botLine(f, { text: "hello" });
    const first = (await http(f, "GET", `${path}state`, { cookie })).json;
    expect(first.lines.map((line: { from: string; text: string }) => [line.from, line.text])).toEqual([
      ["you", "from pots chat"],
      ["bot", "hello"],
    ]);
    expect(first.status).toEqual({ running: true, channels: ["terminal"] });
    f.state.status = { running: false, notRunning: "bot.json is not valid", channels: [] };
    const sent = await http(f, "POST", `${path}send`, { body: { id: "page-1", text: "from the page" }, cookie });
    expect(sent.json).toMatchObject({ ok: true, message: expect.any(String) });
    expect((await http(f, "POST", `${path}send`, { body: { id: "page-1", text: "from the page" }, cookie })).json.message).toBe(sent.json.message);
    expect(f.dm.readFrom(0).lines.map((line) => line.text)).toEqual(["from pots chat", "hello", "from the page"]);
    const next = (await http(f, "GET", `${path}state?after=${first.cursor}`, { cookie })).json;
    expect(next.lines).toEqual([{ id: sent.json.message, type: "message", at: expect.any(Number), from: "you", text: "from the page" }]);
    expect(next.status).toEqual({ running: false, notRunning: "bot.json is not valid", channels: [] });
    expect((await http(f, "POST", `${path}send`, { body: { id: "page-2", text: " " }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
    expect((await http(f, "POST", `${path}send`, { body: { text: "no id" }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
  });

  it("answers the page's question for news when the bot writes", async () => {
    chatTimes.waitMs = 5_000;
    const { path, cookie } = await started(f);
    const first = (await http(f, "GET", `${path}state`, { cookie })).json;
    const waiting = http(f, "GET", `${path}state?after=${first.cursor}`, { cookie });
    await new Promise((resolve) => setTimeout(resolve, 300));
    botLine(f, { text: "news" });
    expect((await waiting).json.lines.map((line: { text: string }) => line.text)).toEqual(["news"]);
  });

  it("reports a status change between polls even when the bot wrote no new line", async () => {
    const { path, cookie } = await started(f);
    f.state.status.busy = {};
    botLine(f, { text: "hello" });
    const first = (await http(f, "GET", `${path}state`, { cookie })).json;
    delete f.state.status.busy;
    const next = (await http(f, "GET", `${path}state?after=${first.cursor}`, { cookie })).json;
    expect(next.lines).toEqual([]);
    expect(next.cursor).not.toBe(first.cursor);
    expect(next.status).toEqual({ running: true, channels: ["terminal"] });
  });

  it("answers a request for secrets once, into its file only", async () => {
    const { path, cookie } = await started(f);
    const ask = botLine(f, { text: "Your Slack tokens, please", secret: { file: "slack.env", keys: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"] } });
    const state = (await http(f, "GET", `${path}state`, { cookie })).json;
    const file = join(f.dir, "secrets", "slack.env");
    expect(state.open).toEqual([{ message: ask, text: "Your Slack tokens, please", file: "slack.env", path: file, keys: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"] }]);
    expect((await http(f, "POST", `${path}secret`, { body: { message: ask, values: { SLACK_APP_TOKEN: "xapp-1\nx" } }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
    const answer = await http(f, "POST", `${path}secret`, { body: { message: ask, values: { SLACK_APP_TOKEN: "xapp-secret-1", SLACK_BOT_TOKEN: "" } }, cookie });
    expect(answer.json).toEqual({ ok: true, saved: ["SLACK_APP_TOKEN"], skipped: ["SLACK_BOT_TOKEN"] });
    expect(readFileSync(file, "utf8")).toBe("SLACK_APP_TOKEN=xapp-secret-1\n");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(f.dm.file, "utf8")).not.toContain("xapp-secret-1");
    expect((await http(f, "POST", `${path}secret`, { body: { message: ask, values: { SLACK_APP_TOKEN: "again" } }, cookie })).json).toMatchObject({ ok: false, code: "ended" });
    // pots chat finds it answered.
    expect(f.dm.answerSecret(ask, { SLACK_APP_TOKEN: "again" }, "pots chat", join(f.dir, "secrets"))).toBe("answered");
    expect((await http(f, "GET", `${path}state`, { cookie })).json.open).toEqual([]);
  });

  it("keeps an upload of up to 10 MB for the bot, named in the message", async () => {
    const { path, cookie } = await started(f);
    const upload = await http(f, "POST", `${path}upload`, { raw: Buffer.from("a picture"), headers: { "x-file-name": encodeURIComponent("../我的 图.png"), "content-type": "image/png" }, cookie });
    expect(upload.json).toEqual({ ok: true, file: { id: expect.stringMatching(/^f-/), name: "我的 图.png", type: "image/png", size: 9 } });
    const big = await http(f, "POST", `${path}upload`, { raw: Buffer.alloc(10 * 1024 * 1024 + 1), headers: { "x-file-name": "big.bin" }, cookie });
    expect(big.status).toBe(413);
    expect((await http(f, "POST", `${path}send`, { body: { id: "s1", text: "", files: ["f-none"] }, cookie })).json).toMatchObject({ ok: false, code: "invalid" });
    expect((await http(f, "POST", `${path}send`, { body: { id: "s1", text: "", files: [upload.json.file.id] }, cookie })).json).toMatchObject({ ok: true });
    const line = f.dm.readFrom(0).lines.at(-1)!;
    expect(line.files).toEqual([{ name: "我的 图.png", type: "image/png", url: expect.stringMatching(/^uploads\/[\w-]+\/我的 图\.png$/) }]);
    expect(readFileSync(join(f.dm.dir, line.files![0]!.url!), "utf8")).toBe("a picture");
    const shown = (await http(f, "GET", `${path}state`, { cookie })).json.lines.at(-1);
    expect(shown.files).toEqual([{ name: "我的 图.png", type: "image/png" }]);
  });

  it("works unopened for an hour, after Start until a day after the last action, and ends at Done", async () => {
    const unopened = await f.host.chat(f.pages, { local: false });
    const { path, cookie } = await started(f);
    f.state.now += CHAT_UNOPENED_MS + 1;
    expect((await http(f, "GET", new URL(unopened.url).pathname)).status).toBe(410);
    expect((await http(f, "POST", `${path}send`, { body: { id: "late", text: "still here" }, cookie })).json.ok).toBe(true);
    f.state.now += CHAT_IDLE_MS - 1_000;
    expect((await http(f, "GET", `${path}state`, { cookie })).json.ok).toBe(true);
    f.state.now += 2_000;
    expect((await http(f, "GET", `${path}state`, { cookie })).json).toMatchObject({ ok: false, code: "expired" });
    const other = await started(f);
    expect((await http(f, "POST", `${other.path}done`, { body: {}, cookie: other.cookie })).json).toEqual({ ok: true });
    expect((await http(f, "GET", other.path)).status).toBe(410);
    // A new link shows the same conversation.
    const again = await started(f);
    expect((await http(f, "GET", `${again.path}state`, { cookie: again.cookie })).json.lines.map((line: { text: string }) => line.text)).toEqual(["still here"]);
    expect(existsSync(f.dm.file)).toBe(true);
  });

  it("does not work through the public address when it is for this computer", async () => {
    const made = await f.host.chat(f.pages, { local: true });
    expect(made).toMatchObject({ via: "local", url: expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:${f.host.port}/c/`)) });
    const path = new URL(made.url).pathname;
    const refused = await http(f, "GET", path, { host: "pages.example.test" });
    expect(refused.status).toBe(403);
    // It says that the link works only in this computer's browser, and how to get one for another device.
    expect(refused.body).toContain("This link works only in this computer’s browser");
    expect(refused.body).toContain("pots chat --link");
    expect((await http(f, "GET", path)).status).toBe(200);
  });

  it("keeps the LAN warning in chat after Start, including for the secret form", async () => {
    const made = await f.pages.chat.create({ lan: true });
    const path = `/c/${made.token}/`;
    expect((await http(f, "GET", path)).body).toContain('<p class="notice">This connection is not encrypted.');
    const cookie = cookieOf(await http(f, "POST", `${path}start`, { body: {} }));
    const page = await http(f, "GET", path, { cookie });
    const facts = JSON.parse(/id="pots-facts">(.*?)<\/script>/.exec(page.body)![1]!);
    expect(facts).toMatchObject({ mine: true, lan: true, quickTunnel: false });
  });
});

describe("the chat's status facts", () => {
  it("say since when the bot works, and list the chat apps it has besides this chat", () => {
    const raw = { busy: true, busySince: 1_000, channels: [{ id: "terminal" }, { id: "slack" }] };
    expect(statusFacts(raw, "terminal")).toEqual({ running: true, busy: { since: 1_000 }, channels: ["slack"] });
    // A run whose start the gateway did not see: working, with no time.
    expect(statusFacts({ busy: true, channels: [{ id: "terminal" }] }, "terminal")).toEqual({ running: true, busy: {}, channels: [] });
    // A run that waits for its model is a wait.
    expect(statusFacts({ busy: true, busySince: 1_000, waiting: { cause: "the model does not answer" } })).toEqual({ running: true, waiting: { cause: "The model does not answer." }, channels: [] });
  });

  it("joins the bot's cause line and Pots' words as two sentences", () => {
    expect(statusFacts({ waiting: { cause: "my model's usage limit is reached" } }).waiting?.cause).toBe("My model's usage limit is reached.");
    expect(statusFacts({ waiting: { cause: "Already a sentence!" } }).waiting?.cause).toBe("Already a sentence!");
    expect(statusFacts({ waiting: { cause: "我的模型达到了用量上限" } }).waiting?.cause).toBe("我的模型达到了用量上限。");
  });

  it("shows a failed run only while no later run ended well, and its error as a short safe line", () => {
    const error = '400 {"error":{"message":"This model does not support tools"}}';
    expect(statusFacts({ lastError: { at: 5, error } }).lastError).toEqual({ at: 5, error: "400 This model does not support tools" });
    // A run that ended well since: the failure is history (pots status), not the bot's state.
    expect(statusFacts({ lastError: { at: 5, error, over: 9 } }).lastError).toBeUndefined();
    expect(statusFacts({ lastError: { at: 5, error: "401 bad key sk-abcdefghijklmnop" } }).lastError?.error).toBe("401 bad key …");
  });

  it("says that a running bot's bot.json has an error", () => {
    expect(statusFacts({ definitionError: 'unknown model "fake/nope"' })).toEqual({ running: true, definitionError: 'unknown model "fake/nope"', channels: [] });
  });
});
