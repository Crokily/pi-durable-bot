import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { ScreenLeases } from "../src/agent/screen.ts";
import { PageHost } from "../src/pages/host.ts";
import { SETUP_OWNER, SetupLinks } from "../src/pages/setup.ts";
import { BotPages } from "../src/pages/store.ts";
import { chromePath, startChrome } from "./support/chrome.ts";
import { FakeVnc } from "./support/vnc.ts";
import { recordWakes } from "./support/wakes.ts";

const PUBLIC = "https://pages.example.test";
const NOT_RUNNING = /isn[’']t running|没有在运行|não está rodando/;
const chrome = chromePath();
const dirs: string[] = [];
const closing: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  // Windows does not delete a file that is still open (https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilew).
  for (const close of closing.reverse()) await close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function stores(home: string, vnc: FakeVnc): Promise<{ ada: BotPages; setupPages: BotPages; setup: SetupLinks }> {
  const secretsDir = join(home, "secrets");
  mkdirSync(secretsDir, { recursive: true });
  writeFileSync(join(secretsDir, "vnc.env"), "VNC_PASSWORD=pw\n");
  const adaDir = join(home, "bots", "ada");
  mkdirSync(adaDir, { recursive: true });
  writeFileSync(join(adaDir, "bot.json"), JSON.stringify({ name: "Ada" }));
  const setupDir = join(home, "setup");
  mkdirSync(setupDir, { recursive: true });
  const leases = new ScreenLeases(join(home, "leases.sqlite"));
  const models = await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: join(home, "models.json"), refreshOnCreate: false });
  const sql: Database = await openDatabase(join(adaDir, "bot.sqlite"));
  const setupSql: Database = await openDatabase(join(setupDir, "setup.sqlite"));
  const ada = await BotPages.open({
    id: "ada",
    dir: adaDir,
    sql,
    secretsDir,
    name: () => "Ada",
    wakes: recordWakes([]),
    print: () => {},
    login: { models: () => models },
    desktop: { vnc: () => ({ port: vnc.port, passwordFile: "vnc.env" }), screen: () => ({ key: "x11:local:91", label: "DISPLAY=:91", env: {} }), leases: () => leases },
  });
  const setupPages = await BotPages.open({ id: SETUP_OWNER, dir: setupDir, sql: setupSql, secretsDir, name: () => "Pots", wakes: recordWakes([]), print: () => {}, login: { models: () => models } });
  const setup = await SetupLinks.open({ sql: setupSql, pages: setupPages, models: () => models, botsDir: join(home, "bots"), print: () => {}, tryModel: async () => undefined, addAgy: async () => [], startBot: async () => {} });
  closing.push(async () => {
    setup.stop();
    for (const pages of [ada, setupPages]) {
      await pages.desktop.stop();
      pages.login.stop();
      pages.chat.stop();
    }
    await sql.close();
    await setupSql.close();
    leases.close();
  });
  return { ada, setupPages, setup };
}

function writePage(home: string, name: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    const path = join(home, "bots", "ada", "pages", name, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

describe("a link whose bot, or setup, does not run yet while the gateway starts", () => {
  it("says the bot is not running, on its page and to each request, and works once the bot runs", async () => {
    const home = mkdtempSync(join(tmpdir(), "pots-not-running-"));
    dirs.push(home);
    const vnc = await FakeVnc.start({ password: "pw" });
    closing.push(() => vnc.close());
    const { ada, setupPages, setup } = await stores(home, vnc);
    const login = await ada.login.create({ text: "" });
    const desktop = await ada.desktop.create({ text: "Sign in" });
    const setupLink = await setup.create({ local: false, language: "en", person: "colin" });
    const setupLogin = await setupPages.login.create({ text: "" });
    const settingsFile = join(home, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ publicUrl: PUBLIC }));
    const host = new PageHost({ home, settingsFile, binDir: join(home, "bin"), print: () => {}, botsDir: join(home, "bots"), secretsDir: join(home, "secrets") });
    closing.push(() => host.stop());
    await host.start();
    const at = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${host.port}${path}`, { ...init, headers: { "accept-language": "en", origin: PUBLIC, ...init.headers } });
    const links = [
      { path: `/g/${login.token}/`, name: "Ada", post: "start" },
      { path: `/d/${desktop.token}/`, name: "Ada", post: "start" },
      { path: `/i/${setupLink.token}/`, name: "Pots", post: "start" },
      { path: `/g/${setupLogin.token}/`, name: "Pots", post: "start" },
    ];

    for (const { path, name, post } of links) {
      const page = await at(path);
      const heading = /<h1>([^<]*)<\/h1>/.exec(await page.text())?.[1]?.replaceAll("&#39;", "'");
      expect({ path, status: page.status, heading }).toEqual({ path, status: 503, heading: expect.stringMatching(new RegExp(`^${name} isn[’']t running`)) });
      const state = await at(`${path}state`);
      expect({ path, status: state.status, answer: await state.json() }).toEqual({ path, status: 503, answer: { ok: false, code: "not-running", error: expect.stringContaining(name) } });
      const action = await at(`${path}${post}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect({ path, status: action.status, answer: await action.json() }).toMatchObject({ path, status: 503, answer: { ok: false, code: "not-running" } });
    }
    for (const kind of ["g", "d", "i"]) expect((await at(`/${kind}/AAAAAAAAAAAAAAAAAAAAAAAA/`)).status).toBe(404);

    host.register(ada);
    host.register(setupPages);
    host.serveSetup(setup);
    for (const { path } of links) expect({ path, status: (await at(path)).status }).toEqual({ path, status: 200 });
  });

  it.skipIf(!chrome)("a page already open whose button is pressed then says so, waits, and is back on its start once the bot runs, with nothing started", { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "pots-not-running-"));
    dirs.push(home);
    const vnc = await FakeVnc.start({ password: "pw" });
    closing.push(() => vnc.close());
    const { ada, setup } = await stores(home, vnc);
    const login = await ada.login.create({ text: "", local: true });
    const desktop = await ada.desktop.create({ text: "Sign in" });
    const setupLink = await setup.create({ local: true, language: "en", person: "colin" });
    const settingsFile = join(home, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ publicUrl: PUBLIC }));
    const gateway = async () => {
      const host = new PageHost({ home, settingsFile, binDir: join(home, "bin"), print: () => {}, botsDir: join(home, "bots"), secretsDir: join(home, "secrets") });
      closing.push(() => host.stop());
      await host.start();
      return host;
    };
    const before = await gateway();
    before.register(ada);
    before.serveSetup(setup);
    const browser = await startChrome(chrome!);
    closing.push(() => browser.stop());
    const buttons = { [`/g/${login.token}/`]: "#go", [`/i/${setupLink.token}/`]: "#go", [`/d/${desktop.token}/`]: "#start-button" };
    const pages = await Promise.all(
      Object.entries(buttons).map(async ([path, button]) => {
        const page = await browser.openUrl(`http://127.0.0.1:${before.port}${path}`);
        await vi.waitFor(async () => expect(await page.eval(`document.querySelector("${button}").disabled`)).toBe(false));
        const seen = async () => ({ path, ...(await page.eval<{ notRunning: boolean; ready: boolean }>(`({ notRunning: /isn[’']t running/.test(document.body.innerText), ready: !document.querySelector("${button}")?.disabled })`)) });
        return { path, seen, press: () => page.eval(`document.querySelector("${button}").click()`) };
      }),
    );

    await before.stop();
    const after = await gateway();
    for (const { press, seen } of pages) {
      await press();
      await vi.waitFor(async () => expect((await seen()).notRunning).toBe(true));
    }
    after.register(ada);
    after.serveSetup(setup);
    await vi.waitFor(async () => expect(await Promise.all(pages.map(({ seen }) => seen()))).toEqual(pages.map(({ path }) => ({ path, notRunning: false, ready: true }))), 30_000);
    expect([(await ada.login.view(login.token))?.state, (await setup.view(setupLink.token))?.state, (await ada.desktop.view(desktop.token))?.state]).toEqual(["open", "open", "open"]);
  });

  it("a report link and a password link say what the login link says, show nothing of the page, and work once the bot runs; a link that ended stays Not found", async () => {
    const home = mkdtempSync(join(tmpdir(), "pots-not-running-"));
    dirs.push(home);
    const vnc = await FakeVnc.start({ password: "pw" });
    closing.push(() => vnc.close());
    const { ada } = await stores(home, vnc);
    writePage(home, "report", { "index.html": "<h1>Quarter</h1>", "parts/one.html": "<h1>Part one</h1>", "data.json": '{"sum":"Quarter"}' });
    writePage(home, "deleted", { "index.html": "<h1>Quarter</h1>" });
    writePage(home, "replaced", { "index.html": "<h1>Quarter</h1>" });
    const report = await ada.createLink("report");
    const unlinked = await ada.createLink("report");
    await ada.revoke(unlinked.id);
    const deleted = await ada.createLink("deleted");
    rmSync(join(home, "bots", "ada", "pages", "deleted"), { recursive: true });
    const replaced = await ada.createLink("replaced");
    renameSync(join(home, "bots", "ada", "pages", "replaced"), join(home, "bots", "ada", "pages", "old"));
    writePage(home, "replaced", { "index.html": "<h1>Another</h1>" });
    const secretInput = { file: "demo.env", keys: ["DEMO_KEY"], text: "Paste the demo key" };
    const secret = await ada.createSecretLink(secretInput);
    const takenBack = await ada.createSecretLink(secretInput);
    await ada.revoke(takenBack.id);
    const used = await ada.createSecretLink(secretInput);
    await ada.submitSecret(used.token, new URLSearchParams({ DEMO_KEY: "first" }));
    const expired = await ada.createSecretLink(secretInput);
    const db = new DatabaseSync(join(home, "bots", "ada", "bot.sqlite"));
    db.prepare("UPDATE bot_secret_links SET expires_at = ? WHERE token = ?").run(Date.now() - 1, expired.token);
    const diskNumberAfterRestart = "999999";
    db.prepare("UPDATE bot_page_links SET folder = ? || substr(folder, instr(folder, ':'))").run(diskNumberAfterRestart);
    db.close();
    const login = await ada.login.create({ text: "" });
    const settingsFile = join(home, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ publicUrl: PUBLIC }));
    const host = new PageHost({ home, settingsFile, binDir: join(home, "bin"), print: () => {}, botsDir: join(home, "bots"), secretsDir: join(home, "secrets") });
    closing.push(() => host.stop());
    await host.start();
    const at = async (path: string, init: RequestInit = {}) => {
      const answer = await fetch(`http://127.0.0.1:${host.port}${path}`, { redirect: "manual", ...init, headers: { "accept-language": "zh", ...init.headers } });
      return { status: answer.status, body: await answer.text(), location: answer.headers.get("location") };
    };
    const words = (body: string) => /<main id="app">.*<\/main>/s.exec(body)?.[0];
    const said = words((await at(`/g/${login.token}/`)).body);
    expect(said).toContain("Ada 没有在运行");

    const open = { [`/p/${report.token}/`]: "Quarter", [`/p/${report.token}/parts/one.html`]: "Part one", [`/s/${secret.token}`]: "Paste the demo key" };
    for (const path of Object.keys(open)) {
      const page = await at(path);
      expect({ path, status: page.status, said: words(page.body) }).toEqual({ path, status: 503, said });
      const script = /<script type="module" src="([^"]+)"/.exec(page.body)![1]!;
      expect({ path, status: (await at(new URL(script, `http://pots${path}`).pathname)).status }).toEqual({ path, status: 200 });
    }
    expect((await at(`/p/${report.token}/data.json`)).body).not.toContain("Quarter");
    const answer = { method: "POST", body: JSON.stringify({ submission: "one", version: "v", answers: {} }) };
    expect((await at(`/p/${report.token}/__pots/submit`, answer)).status).toBe(503);
    const save = { method: "POST", body: "DEMO_KEY=second", headers: { "content-type": "application/x-www-form-urlencoded" } };
    expect(await at(`/s/${secret.token}`, save)).toMatchObject({ status: 303, location: secret.token });
    expect(readFileSync(join(home, "secrets", "demo.env"), "utf8")).not.toContain("second");

    const ended = { [`/p/${unlinked.token}/`]: "Not found", [`/p/${deleted.token}/`]: "Not found", [`/p/${replaced.token}/`]: "Not found", [`/p/${"A".repeat(24)}/`]: "Not found" };
    for (const path of [`/s/${takenBack.token}`, `/s/${used.token}`, `/s/${expired.token}`, `/s/${"A".repeat(24)}`]) ended[path] = "找不到";
    for (const [path, said] of Object.entries(ended)) expect({ path, ...(await at(path)) }).toMatchObject({ path, status: 404, body: expect.stringContaining(said) });

    host.register(ada);
    for (const [path, content] of Object.entries(open)) expect(await at(path)).toMatchObject({ status: 200, body: expect.stringContaining(content) });
    expect((await at(`/p/${report.token}/__pots/submit`, answer)).status).toBe(200);
    expect((await at(`/s/${secret.token}`, save)).status).toBe(200);
    expect(readFileSync(join(home, "secrets", "demo.env"), "utf8")).toContain("second");
  });

  it.skipIf(!chrome)("a report page that reloads on a change stays on screen, one opened then waits, a password sent then is not kept, and each is back by itself once the bot runs", { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "pots-not-running-"));
    dirs.push(home);
    const vnc = await FakeVnc.start({ password: "pw" });
    closing.push(() => vnc.close());
    const { ada } = await stores(home, vnc);
    writePage(home, "report", {
      "index.html": '<!doctype html><body data-pots-refresh="2"><h1>Quarter</h1><script src="../../__pots/kit/pots.js" defer></script></body>',
      "parts/one.html": "<!doctype html><h1>Part one</h1>",
    });
    const report = await ada.createLink("report");
    const secret = await ada.createSecretLink({ file: "demo.env", keys: ["DEMO_KEY"] });
    const settingsFile = join(home, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ publicUrl: PUBLIC }));
    const host = new PageHost({ home, settingsFile, binDir: join(home, "bin"), print: () => {}, botsDir: join(home, "bots"), secretsDir: join(home, "secrets") });
    closing.push(() => host.stop());
    await host.start();
    host.register(ada);
    const browser = await startChrome(chrome!);
    closing.push(() => browser.stop());
    const address = `http://127.0.0.1:${host.port}`;
    const shown = (page: Awaited<ReturnType<typeof browser.openUrl>>) => page.eval<string>("document.querySelector('h1')?.innerText ?? ''").catch(() => "");
    const reading = await browser.openUrl(`${address}/p/${report.token}/`);
    const typing = await browser.openUrl(`${address}/s/${secret.token}`);
    await vi.waitFor(async () => expect([await shown(reading), await shown(typing)]).toEqual(["Quarter", "Ada asks for a secret value"]));
    await reading.eval("window.loaded = 'before'");

    host.unregister("ada");
    const opened = await browser.openUrl(`${address}/p/${report.token}/parts/one.html`);
    await typing.eval("document.querySelector('input').value = 'typed'; document.querySelector('button[type=submit]').click()").catch(() => {});
    await vi.waitFor(async () => expect([await shown(opened), await shown(typing)]).toEqual([expect.stringMatching(NOT_RUNNING), expect.stringMatching(NOT_RUNNING)]));
    await pause(4_500);
    expect([await shown(reading), await reading.eval("window.loaded")]).toEqual(["Quarter", "before"]);

    host.register(ada);
    await vi.waitFor(async () => expect([await shown(opened), await shown(typing)]).toEqual(["Part one", "Ada asks for a secret value"]));
    expect((await ada.secretLink(secret.token))?.state).toBe("open");
  });
});
