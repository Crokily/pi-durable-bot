import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
        await vi.waitFor(async () => expect(await page.eval(`document.querySelector("${button}").disabled`)).toBe(false), 5_000);
        const seen = async () => ({ path, ...(await page.eval<{ notRunning: boolean; ready: boolean }>(`({ notRunning: /isn[’']t running/.test(document.body.innerText), ready: !document.querySelector("${button}")?.disabled })`)) });
        return { path, seen, press: () => page.eval(`document.querySelector("${button}").click()`) };
      }),
    );

    await before.stop();
    const after = await gateway();
    for (const { press, seen } of pages) {
      await press();
      await vi.waitFor(async () => expect((await seen()).notRunning).toBe(true), 5_000);
    }
    after.register(ada);
    after.serveSetup(setup);
    await vi.waitFor(async () => expect(await Promise.all(pages.map(({ seen }) => seen()))).toEqual(pages.map(({ path }) => ({ path, notRunning: false, ready: true }))), 10_000);
    expect([(await ada.login.view(login.token))?.state, (await setup.view(setupLink.token))?.state, (await ada.desktop.view(desktop.token))?.state]).toEqual(["open", "open", "open"]);
  });
});
