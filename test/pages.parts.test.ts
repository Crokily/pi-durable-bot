import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { CLOUDFLARED_VERSION, downloadCloudflared, ensureCloudflared, untar } from "../src/pages/cloudflared.ts";
import { fileTestHooks, inside, openFile, pageFolder, pathSegments } from "../src/pages/files.ts";
import { PageHost, QUICK_TUNNEL_NOTE, UNCONFIRMED_NOTE } from "../src/pages/host.ts";
import { readSettings } from "../src/pages/settings.ts";
import { BotPages, PAGE_DAYS, SECRET_LINK_MS } from "../src/pages/store.ts";
import { retryTimes } from "../src/pages/links.ts";
import { recordWakes } from "./support/wakes.ts";
import { inPublicDns, QuickTunnel } from "../src/pages/tunnel.ts";
import { waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";

const DAY = 86_400_000;
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-pages-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("page paths", () => {
  it("refuses what could leave the folder or name another file", () => {
    expect(pathSegments("")).toEqual([]);
    expect(pathSegments("index.html")).toEqual(["index.html"]);
    expect(pathSegments("img/a%20b.png")).toEqual(["img", "a b.png"]);
    expect(pathSegments("sub/")).toEqual(["sub"]);
    expect(pathSegments("%252e%252e/x")).toEqual(["%2e%2e", "x"]);
    for (const bad of ["..", "../x", "a/../b", "%2e%2e/x", "%2E%2e/x", ".", "./x", "a%2fb", "a%2Fb", "a%5cb", "a\\b", "a//b", "%00", "a%00b", "%e0%a4%a"]) {
      expect({ bad, segments: pathSegments(bad) }).toEqual({ bad, segments: undefined });
    }
    if (process.platform === "win32") for (const bad of ["c:", "a:b", "CON", "nul.txt", "COM1.html", "x.", "x "]) expect(pathSegments(bad)).toBeUndefined();
  });
});

/** Windows lets only users with the Create symbolic links user right make one (https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-10/security/threat-protection/security-policy-settings/create-symbolic-links). */
function linkOrSkip(make: () => void): boolean {
  try {
    make();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}

const dirLink = process.platform === "win32" ? "junction" : "dir";

describe("opening a page file", () => {
  afterEach(() => {
    delete fileTestHooks.beforeOpen;
  });

  it("refuses a file, or a folder above it, swapped for a link between the check and the open", async () => {
    const root = realpathSync.native(temp());
    const outside = temp();
    writeFileSync(join(outside, "secret.txt"), "outside-secret");
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(outside, "sub", "a.txt"), "outside-secret");
    writeFileSync(join(root, "a.txt"), "inside");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "a.txt"), "inside");

    const plain = await openFile(root, ["a.txt"], false, true);
    expect(plain?.kind).toBe("file");
    if (plain?.kind === "file") {
      expect((await plain.handle.readFile()).toString()).toBe("inside");
      await plain.handle.close();
    }

    let swapped = false;
    fileTestHooks.beforeOpen = (path) => {
      rmSync(path);
      swapped = linkOrSkip(() => symlinkSync(join(outside, "secret.txt"), path, "file"));
    };
    expect(await openFile(root, ["a.txt"], false, true)).toBeUndefined();
    if (!swapped) writeFileSync(join(root, "a.txt"), "inside");

    fileTestHooks.beforeOpen = () => {
      renameSync(join(root, "sub"), join(root, "sub-before"));
      symlinkSync(join(outside, "sub"), join(root, "sub"), dirLink);
    };
    expect(await openFile(root, ["sub", "a.txt"], false, true)).toBeUndefined();
  });

  it("compares paths by their exact case, and a folder only with its separator", () => {
    const pages = join(sep === "/" ? "/home/bot" : "C:\\bot", "pages");
    expect(inside(join(pages, "Report"), join(pages, "report", "x.html"))).toBe(false);
    expect(inside(join(pages, "report"), join(pages, "report", "x.html"))).toBe(true);
    expect(inside(join(pages, "rep"), join(pages, "report", "x.html"))).toBe(false);
    expect(inside(join(pages, "report"), join(pages, "report"))).toBe(false);
    expect(inside(join(pages, "report"), join(pages, "report"), true)).toBe(true);
  });

  const probe = temp();
  writeFileSync(join(probe, "case-probe"), "");
  const caseSensitive = !existsSync(join(probe, "CASE-PROBE"));

  it.skipIf(!caseSensitive)("refuses a link in pages/Report to pages/report on a case-sensitive file system", async () => {
    const bot = temp();
    mkdirSync(join(bot, "pages", "report"), { recursive: true });
    mkdirSync(join(bot, "pages", "Report"), { recursive: true });
    writeFileSync(join(bot, "pages", "report", "x.html"), "the other page");
    if (!linkOrSkip(() => symlinkSync(join(bot, "pages", "report", "x.html"), join(bot, "pages", "Report", "x.html"), "file"))) return;
    const folder = await pageFolder(bot, "Report");
    expect(folder).toBe(join(realpathSync.native(bot), "pages", "Report"));
    expect(await openFile(folder!, ["x.html"], false, true)).toBeUndefined();
    expect(await pageFolder(bot, "REPORT")).toBeUndefined();
  });
});

interface Fixture {
  dir: string;
  secrets: string;
  sql: Database;
  pages: BotPages;
  woke: { note: string; requestId: string }[];
  now: number;
  failWakes: number;
}

async function fixture(): Promise<Fixture> {
  const dir = temp();
  const secrets = join(dir, "secrets");
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const state = { now: Date.now(), failWakes: 0 };
  const woke: Fixture["woke"] = [];
  const pages = await BotPages.open({
    id: "bot",
    dir,
    sql,
    secretsDir: secrets,
    name: () => "Coworker",
    wakes: recordWakes(woke, state),
    print: () => {},
    clock: () => state.now,
  });
  return Object.defineProperties({ dir, secrets, sql, pages, woke } as Omit<Fixture, "now" | "failWakes">, {
    now: { get: () => state.now, set: (value: number) => (state.now = value) },
    failWakes: { get: () => state.failWakes, set: (value: number) => (state.failWakes = value) },
  }) as Fixture;
}

const page = (f: Fixture, name: string, text = "<h1>hi</h1>") => {
  mkdirSync(join(f.dir, "pages", ...name.split("/")), { recursive: true });
  writeFileSync(join(f.dir, "pages", ...name.split("/"), "index.html"), text);
};

describe("password links", () => {
  let f: Fixture;
  beforeEach(async () => (f = await fixture()));
  afterEach(async () => {
    await f.pages.stopCleanup();
    await f.sql.close();
  });

  const form = (values: Record<string, string>) => new URLSearchParams(values);

  it("expire an hour after they were made, unsubmitted", async () => {
    const link = await f.pages.createSecretLink({ file: "a.env", keys: ["A"] });
    expect(link.expiresAt).toBe(f.now + SECRET_LINK_MS);
    f.now += SECRET_LINK_MS - 1;
    expect((await f.pages.secretLink(link.token))?.state).toBe("open");
    f.now += 1;
    expect((await f.pages.secretLink(link.token))?.state).toBe("expired");
    expect(await f.pages.submitSecret(link.token, form({ A: "x" }))).toBe("expired");
    expect(existsSync(join(f.secrets, "a.env"))).toBe(false);
    expect(f.woke).toEqual([]);
  });

  it("take one submission when two come at once", async () => {
    const link = await f.pages.createSecretLink({ file: "b.env", keys: ["A", "B"], person: "slack:@U1" });
    const results = await Promise.all([f.pages.submitSecret(link.token, form({ A: "one", B: "two" })), f.pages.submitSecret(link.token, form({ A: "three", B: "four" }))]);
    expect(results.sort()).toEqual(["saved", "used"]);
    expect(readFileSync(join(f.secrets, "b.env"), "utf8")).toMatch(/^A=(one|three)\nB=(two|four)\n$/);
    expect(f.woke).toEqual([{ note: "secret page: someone used link S1 (made for slack:@U1) and wrote A, B to b.env in the secrets folder", requestId: "secret:S1" }]);
  });

  it("refuse a value with a line break, a missing value, a bad file or key, and keep the link open", async () => {
    const link = await f.pages.createSecretLink({ file: "c.env", keys: ["A"] });
    expect(await f.pages.submitSecret(link.token, form({ A: "a\nB=injected" }))).toEqual({ problem: { control: "A" } });
    expect(await f.pages.submitSecret(link.token, form({ A: "  " }))).toEqual({ problem: "empty" });
    expect((await f.pages.secretLink(link.token))?.state).toBe("open");
    await expect(f.pages.createSecretLink({ file: "../x.env", keys: ["A"] })).rejects.toThrow('bad --file "../x.env"');
    await expect(f.pages.createSecretLink({ file: "x.env", keys: ["1A"] })).rejects.toThrow('bad key "1A"');
    await expect(f.pages.createSecretLink({ file: "x.env", keys: [] })).rejects.toThrow("give 1 to 20 keys");
    expect(await f.pages.submitSecret("nope", form({ A: "x" }))).toBe("missing");
    expect(await f.pages.revoke("S1")).toBe("S1");
    expect(await f.pages.secretLink(link.token)).toBeUndefined();
    expect(await f.pages.submitSecret(link.token, form({ A: "x" }))).toBe("missing");
  });

  it("never take an older file with the keys for the claim's write after a crash", async () => {
    mkdirSync(f.secrets, { recursive: true });
    writeFileSync(join(f.secrets, "r.env"), "A=written-a-moment-ago\n");
    const link = await f.pages.createSecretLink({ file: "r.env", keys: ["A"] });
    f.pages.crashTests.beforeSecretWrite = () => {
      throw new Error("crash");
    };
    await expect(f.pages.submitSecret(link.token, form({ A: "lost" }))).rejects.toThrow("crash");
    expect(await f.sql.all("SELECT state FROM bot_secret_links")).toEqual([{ state: "writing" }]);
    f.pages.crashTests.beforeSecretWrite = () => {};
    await f.pages.resume();
    expect(await f.sql.all("SELECT state, claim FROM bot_secret_links")).toEqual([{ state: "open", claim: null }]);
    expect(f.woke).toEqual([]);
    expect(readFileSync(join(f.secrets, "r.env"), "utf8")).toBe("A=written-a-moment-ago\n");
    expect(await f.pages.submitSecret(link.token, form({ A: "new" }))).toBe("saved");
    expect(readFileSync(join(f.secrets, "r.env"), "utf8")).toBe("A=new\n");
    const next = await f.pages.createSecretLink({ file: "r.env", keys: ["B"] });
    expect(await f.pages.submitSecret(next.token, form({ B: "b" }))).toBe("saved");
    expect(readFileSync(join(f.secrets, "r.env"), "utf8")).toBe("A=new\nB=b\n");
  });

  it("finish a submission a crash cut off: a written file counts, an unwritten one opens the link again", async () => {
    const written = await f.pages.createSecretLink({ file: "w.env", keys: ["A"] });
    const unwritten = await f.pages.createSecretLink({ file: "u.env", keys: ["A"] });
    f.pages.crashTests.afterSecretWrite = () => {
      throw new Error("crash");
    };
    await expect(f.pages.submitSecret(written.token, form({ A: "kept" }))).rejects.toThrow("crash");
    await f.sql.run("UPDATE bot_secret_links SET state = 'writing', claimed_at = ? WHERE id = 2", f.now);
    f.pages.crashTests.afterSecretWrite = () => {};
    expect(f.woke).toEqual([]);
    await f.pages.resume();
    expect(await f.sql.all("SELECT id, state FROM bot_secret_links ORDER BY id")).toEqual([
      { id: 1, state: "used" },
      { id: 2, state: "open" },
    ]);
    expect(f.woke.map((wake) => wake.requestId)).toEqual(["secret:S1"]);
    expect(await f.pages.submitSecret(unwritten.token, form({ A: "now" }))).toBe("saved");
    await f.pages.resume();
    expect(f.woke.map((wake) => wake.requestId)).toEqual(["secret:S1", "secret:S2"]);
  });

  it("keep the claim line of a submission a crash cut off when another link writes the same file", async () => {
    const first = await f.pages.createSecretLink({ file: "s.env", keys: ["A"] });
    const second = await f.pages.createSecretLink({ file: "s.env", keys: ["B"] });
    f.pages.crashTests.afterSecretWrite = () => {
      throw new Error("crash");
    };
    await expect(f.pages.submitSecret(first.token, form({ A: "a" }))).rejects.toThrow("crash");
    f.pages.crashTests.afterSecretWrite = () => {};
    expect(await f.pages.submitSecret(second.token, form({ B: "b" }))).toBe("saved");
    const claim = (await f.sql.get<{ claim: string }>("SELECT claim FROM bot_secret_links WHERE id = 1"))!.claim;
    expect(readFileSync(join(f.secrets, "s.env"), "utf8")).toBe(`A=a\n# pots-secret-claim: ${claim}\nB=b\n`);
    await f.pages.resume();
    expect(await f.sql.all("SELECT id, state FROM bot_secret_links ORDER BY id")).toEqual([
      { id: 1, state: "used" },
      { id: 2, state: "used" },
    ]);
    expect(f.woke.map((wake) => wake.requestId)).toEqual(["secret:S2", "secret:S1"]);
    expect(readFileSync(join(f.secrets, "s.env"), "utf8")).toBe("A=a\nB=b\n");
  });

  it("take out the claim line of a used link after a start, as an earlier version or a crash left it", async () => {
    const link = await f.pages.createSecretLink({ file: "v.env", keys: ["A"] });
    expect(await f.pages.submitSecret(link.token, form({ A: "a" }))).toBe("saved");
    expect(await f.sql.all("SELECT state, claim FROM bot_secret_links")).toEqual([{ state: "used", claim: null }]);
    await f.sql.run("UPDATE bot_secret_links SET claim = 'c0ffee'");
    writeFileSync(join(f.secrets, "v.env"), "A=a\n# pots-secret-claim: c0ffee\nB=b\n");
    await f.pages.resume();
    expect(readFileSync(join(f.secrets, "v.env"), "utf8")).toBe("A=a\nB=b\n");
    expect(await f.sql.all("SELECT state, claim FROM bot_secret_links")).toEqual([{ state: "used", claim: null }]);
  });

  it("mark a saved password link used, with its wake, in a while when the wake could not be written, without a restart", async () => {
    retryTimes.ms = [20];
    try {
      const link = await f.pages.createSecretLink({ file: "r.env", keys: ["A"] });
      f.failWakes = 1;
      expect(await f.pages.submitSecret(link.token, form({ A: "kept" }))).toBe("saved");
      await vi.waitFor(() => expect(f.woke.map((wake) => wake.requestId)).toEqual(["secret:S1"]), { interval: 10 });
      expect(await f.sql.get("SELECT state FROM bot_secret_links")).toEqual({ state: "used" });
    } finally {
      retryTimes.ms = [1_000, 5_000, 30_000, 60_000];
    }
  });

  it("say the values are saved when the bot's wake cannot be written, and mark the link used with its wake at the next start", async () => {
    const link = await f.pages.createSecretLink({ file: "a.env", keys: ["A"] });
    f.failWakes = 1;
    expect(await f.pages.submitSecret(link.token, form({ A: "kept" }))).toBe("saved");
    expect(f.woke).toEqual([]);
    expect(readFileSync(join(f.secrets, "a.env"), "utf8")).toContain("A=kept");
    expect(await f.sql.get("SELECT state, woken_at FROM bot_secret_links")).toEqual({ state: "writing", woken_at: null });
    expect(await f.pages.submitSecret(link.token, form({ A: "again" }))).toBe("used");
    await f.pages.resume();
    expect(f.woke.map((wake) => wake.requestId)).toEqual(["secret:S1"]);
    expect(await f.sql.get("SELECT state, woken_at IS NOT NULL AS woken, claim FROM bot_secret_links")).toEqual({ state: "used", woken: 1, claim: null });
    expect(readFileSync(join(f.secrets, "a.env"), "utf8")).toBe("A=kept\n");
  });

  it("open on a page in the person's language, picked from the pots_lang cookie, then the browser, and its form answers in the same language", async () => {
    const link = await f.pages.createSecretLink({ file: "lang.env", keys: ["A", "B"], text: "Paste <both>" });
    const host = new PageHost({ home: f.dir, settingsFile: join(f.dir, "settings.json"), binDir: join(f.dir, "bin"), print: () => {} });
    await host.start();
    try {
      host.register(f.pages);
      const at = async (headers: Record<string, string>, body?: string, action = "") => {
        const url = new URL(action, `http://127.0.0.1:${host.port}/s/${link.token}`);
        const answer = await fetch(url, body === undefined ? { headers } : { method: "POST", body, headers: { ...headers, "content-type": "application/x-www-form-urlencoded" } });
        return { status: answer.status, body: await answer.text() };
      };
      const chinese = await at({ "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" });
      expect(chinese.body).toContain('<html lang="zh-CN">');
      expect(chinese.body).toContain("<h1>Coworker 需要你填写 2 个密钥</h1>");
      expect(chinese.body).toContain("Paste &lt;both&gt;");
      const portuguese = await at({ "accept-language": "zh-CN", cookie: "pots_lang=pt" });
      expect(portuguese.body).toContain('<html lang="pt-BR">');
      expect(portuguese.body).toContain("<h1>Coworker precisa de 2 valores secretos</h1>");
      const action = /<form method="post" action="([^"]*)"/.exec(portuguese.body)![1]!;
      expect(await at({ "accept-language": "zh-CN" }, "A=one", action)).toMatchObject({ status: 400, body: expect.stringContaining("Preencha todos os valores.") });
      expect(await at({ "accept-language": "pt-BR,pt;q=0.9" }, "A=one")).toMatchObject({ status: 400, body: expect.stringContaining("Preencha todos os valores.") });
      expect(await at({ "accept-language": "zh" }, "A=one&B=two")).toMatchObject({ status: 200, body: expect.stringContaining("A、B 已写入 lang.env。") });
      expect(await at({ "accept-language": "pt" })).toMatchObject({ status: 410, body: expect.stringContaining("Este link já foi usado") });
      expect(await at({ "accept-language": "zh", cookie: "pots_lang=en" })).toMatchObject({ status: 410, body: expect.stringContaining("This link was already used") });
    } finally {
      await host.stop();
    }
  });
});

describe("page cleanup", () => {
  let f: Fixture;
  beforeEach(async () => (f = await fixture()));
  afterEach(async () => f.sql.close());

  it("deletes a page nobody opened and nothing changed for 30 days, with its links; not keep/, not one opened", async () => {
    page(f, "old");
    page(f, "opened");
    page(f, "keep/report");
    const old = await f.pages.createLink("old");
    const opened = await f.pages.createLink("opened");
    await f.pages.createLink("keep/report");
    f.now += 20 * DAY;
    expect(await f.pages.openLink(opened.token)).toMatchObject({ page: "opened" });
    f.now += (PAGE_DAYS - 20) * DAY - 1;
    expect(await f.pages.cleanup()).toEqual([]);
    f.now += 2;
    expect(await f.pages.cleanup()).toEqual(["old"]);
    expect(existsSync(join(f.dir, "pages", "old"))).toBe(false);
    expect(await f.pages.openLink(old.token)).toBeUndefined();
    f.now += 30 * DAY;
    expect(await f.pages.cleanup()).toEqual(["opened"]);
    expect(existsSync(join(f.dir, "pages", "keep", "report", "index.html"))).toBe(true);
    expect((await f.pages.list()).pages.map((item) => item.page)).toEqual(["keep/report"]);
  });

  it("keeps a page opened or changed between its first look and the delete", async () => {
    page(f, "opened-meanwhile");
    page(f, "edited-meanwhile");
    page(f, "untouched");
    const link = await f.pages.createLink("opened-meanwhile");
    expect(await f.pages.cleanup()).toEqual([]);
    f.now += (PAGE_DAYS + 1) * DAY;
    const deleted = await f.pages.cleanup({
      beforeDelete: async (name) => {
        if (name === "opened-meanwhile") await f.pages.openLink(link.token);
        if (name === "edited-meanwhile") writeFileSync(join(f.dir, "pages", name, "index.html"), "<h1>new text</h1>");
      },
    });
    expect(deleted).toEqual(["untouched"]);
    expect(readdirSync(join(f.dir, "pages")).sort()).toEqual(["edited-meanwhile", "opened-meanwhile"]);
    expect(await f.pages.openLink(link.token)).toMatchObject({ page: "opened-meanwhile" });
  });

  it("keeps an old page that gets a new link, also one made between its first look and the delete", async () => {
    page(f, "linked-before");
    page(f, "linked-meanwhile");
    page(f, "untouched");
    expect(await f.pages.cleanup()).toEqual([]);
    f.now += (PAGE_DAYS + 1) * DAY;
    const before = await f.pages.createLink("linked-before");
    let meanwhile: { token: string } | undefined;
    const deleted = await f.pages.cleanup({
      beforeDelete: async (name) => {
        if (name === "linked-meanwhile") meanwhile = await f.pages.createLink(name);
      },
    });
    expect(deleted).toEqual(["untouched"]);
    expect(await f.pages.openLink(before.token)).toMatchObject({ page: "linked-before" });
    expect(await f.pages.openLink(meanwhile!.token)).toMatchObject({ page: "linked-meanwhile" });
  });

  it("makes and opens no link of a page while the cleanup removes it", async () => {
    page(f, "old");
    const before = await f.pages.createLink("old");
    f.now += (PAGE_DAYS + 1) * DAY;
    let making: Promise<string> | undefined;
    let opening: Promise<unknown> | undefined;
    const deleted = await f.pages.cleanup({
      beforeRemove: async (name) => {
        making = f.pages.createLink(name).then(
          (link) => `made ${link.id}`,
          (error: Error) => error.message,
        );
        opening = f.pages.openLink(before.token);
        await new Promise((resolve) => setTimeout(resolve, 50));
      },
    });
    expect(deleted).toEqual(["old"]);
    expect(await making).toBe("there is no page folder pages/old/ (or it is a symbolic link); write pages/old/index.html first");
    expect(await opening).toBeUndefined();
    expect(await f.sql.all("SELECT * FROM bot_page_links")).toEqual([]);
    expect(existsSync(join(f.dir, "pages", "old"))).toBe(false);
  });

  it("takes back the links of a page whose folder is gone, and of one that a new folder of the same name replaced", async () => {
    page(f, "gone");
    const first = await f.pages.createLink("gone");
    rmSync(join(f.dir, "pages", "gone"), { recursive: true });
    expect(await f.pages.openLink(first.token)).toBeUndefined();
    page(f, "gone", "<h1>new page</h1>");
    expect(await f.pages.openLink(first.token)).toBeUndefined();
    const second = await f.pages.createLink("gone");
    expect(await f.pages.openLink(second.token)).toMatchObject({ id: "L2", page: "gone" });
    rmSync(join(f.dir, "pages", "gone"), { recursive: true });
    page(f, "gone", "<h1>third page</h1>");
    expect(await f.pages.openLink(second.token)).toBeUndefined();
    const third = await f.pages.createLink("gone");
    expect((await f.pages.list()).pages.find((item) => item.page === "gone")!.links.map((link) => link.link)).toEqual([third.id]);
  });

  it("keeps the links of a page whose disk has another number since the last start", async () => {
    page(f, "report");
    const made = await f.pages.createLink("report");
    await f.sql.run("UPDATE bot_page_links SET folder = '999999' || substr(folder, instr(folder, ':'))");
    expect(await f.pages.openLink(made.token)).toMatchObject({ id: made.id, page: "report" });
  });

  it("counts a change to any file, also one whose time was set back, and deletes nothing a page links to", async () => {
    page(f, "site");
    mkdirSync(join(f.dir, "pages", "site", "img"));
    writeFileSync(join(f.dir, "pages", "site", "img", "a.svg"), "<svg/>");
    await f.pages.cleanup();
    f.now += (PAGE_DAYS - 1) * DAY;
    writeFileSync(join(f.dir, "pages", "site", "img", "b.svg"), "<svg/>");
    utimesSync(join(f.dir, "pages", "site", "img", "b.svg"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    await f.pages.cleanup();
    f.now += 2 * DAY;
    expect(await f.pages.cleanup()).toEqual([]);

    const outside = join(f.dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep-me.txt"), "x");
    try {
      symlinkSync(outside, join(f.dir, "pages", "linked"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    f.now += 60 * DAY;
    expect(await f.pages.cleanup()).toEqual(["site"]);
    expect(existsSync(join(outside, "keep-me.txt"))).toBe(true);
  });
});

const FAKE = `
const fs = require("fs");
const [dir] = process.argv.slice(2);
const runs = Number(fs.existsSync(dir + "/runs") ? fs.readFileSync(dir + "/runs", "utf8") : 0) + 1;
fs.writeFileSync(dir + "/runs", String(runs));
fs.writeFileSync(dir + "/args-" + runs + ".json", JSON.stringify(process.argv.slice(3)));
fs.writeFileSync(dir + "/pid-" + runs, String(process.pid));
const say = (text) => process.stderr.write("2026-11-09T06:36:01Z INF " + text + "\\n");
say("Requesting new quick Tunnel on trycloudflare.com...");
say("|  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |");
say("|  https://run-" + runs + "-fake.trycloudflare.com                                       |");
if (!fs.existsSync(dir + "/silent-" + runs)) setTimeout(() => say("Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.192.7 location=syd01 protocol=quic"), 30);
if (fs.existsSync(dir + "/exit-" + runs)) setTimeout(() => process.exit(3), 200);
if (fs.existsSync(dir + "/change-" + runs)) setTimeout(() => say("|  https://changed-" + runs + "-fake.trycloudflare.com  |"), 200);
setInterval(() => {}, 1000);
`;

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the Quick Tunnel", () => {
  let dir: string;
  let script: string;
  let tunnel: QuickTunnel | undefined;
  const messages: string[] = [];
  beforeEach(() => {
    dir = temp();
    script = join(dir, "fake-cloudflared.cjs");
    writeFileSync(script, FAKE);
    messages.length = 0;
  });
  afterEach(async () => tunnel?.stop());

  const make = (options: Partial<ConstructorParameters<typeof QuickTunnel>[0]> = {}) =>
    (tunnel = new QuickTunnel({
      target: "http://127.0.0.1:41234",
      home: dir,
      program: async () => [process.execPath, script, dir],
      print: (message) => messages.push(message),
      backoff: { firstMs: 20, maxMs: 100, resetAfterMs: 60_000 },
      startTimeoutMs: 5_000,
      ready: async () => {},
      ...options,
    }));

  it("connects over HTTP/2 on Windows, where QUIC's UDP socket would make Windows' firewall ask on the person's screen", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const quick = make({ platform });
      await quick.ensure();
      await quick.stop();
      const runs = Number(readFileSync(join(dir, "runs"), "utf8"));
      const args = JSON.parse(readFileSync(join(dir, `args-${runs}.json`), "utf8")) as string[];
      expect(args.includes("--protocol")).toBe(platform === "win32");
      if (platform === "win32") expect(args.slice(-2)).toEqual(["--protocol", "http2"]);
    }
  });

  it("reads the address once a connection works, with a config file of its own", async () => {
    const quick = make();
    expect(quick.status()).toEqual({ state: "off" });
    const [first, second] = await Promise.all([quick.ensure(), quick.ensure()]);
    expect([first, second]).toEqual(["https://run-1-fake.trycloudflare.com", "https://run-1-fake.trycloudflare.com"]);
    expect(quick.status()).toEqual({ state: "ready", address: first });
    expect(readFileSync(join(dir, "runs"), "utf8")).toBe("1");
    const args = JSON.parse(readFileSync(join(dir, "args-1.json"), "utf8")) as string[];
    expect(args).toEqual(["tunnel", "--no-autoupdate", "--config", join(dir, "cloudflared.yml"), "--url", "http://127.0.0.1:41234", "--metrics", "127.0.0.1:0", ...(process.platform === "win32" ? ["--protocol", "http2"] : [])]);
    expect(readFileSync(join(dir, "cloudflared.yml"), "utf8")).toContain("no-autoupdate: true");
    await quick.stop();
    expect(running(Number(readFileSync(join(dir, "pid-1"), "utf8")))).toBe(false);
    expect(quick.status().state).toBe("off");
  });

  it("starts cloudflared again when it ends, and takes the new address; an address that changes counts too", async () => {
    writeFileSync(join(dir, "exit-1"), "");
    writeFileSync(join(dir, "change-2"), "");
    const quick = make();
    expect(await quick.ensure()).toBe("https://run-1-fake.trycloudflare.com");
    await waitFor(() => quick.address === "https://run-2-fake.trycloudflare.com", { what: "the second run's address" });
    expect(messages).toContain("quick tunnel ended");
    await waitFor(() => quick.address === "https://changed-2-fake.trycloudflare.com", { what: "the changed address" });
    expect(await quick.ensure()).toBe("https://changed-2-fake.trycloudflare.com");
  });

  it("gives a registered tunnel's link when the caller's limit ends before DNS has answered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const registered = Promise.withResolvers<void>();
      const dns = vi.fn(() => {
        registered.resolve();
        return new Promise<void>(() => {});
      });
      const quick = make({ ready: dns, startTimeoutMs: 60_000 });
      const link = quick.ensure();
      await registered.promise;
      vi.advanceTimersByTime(60_000);
      await expect(link).resolves.toBe("https://run-1-fake.trycloudflare.com");
      expect(dns).toHaveBeenCalledOnce();
      expect(quick.showRetryNote).toBe(true);
      expect(messages).toContain("quick tunnel connected; its address may not open yet");
      expect(messages).not.toContain("quick tunnel had no address in time");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why in a person's words when it gets no connection, cloudflared's own output only in the log, and when there is no cloudflared", async () => {
    writeFileSync(join(dir, "silent-1"), "");
    const error = await make({ startTimeoutMs: 400 })
      .ensure()
      .then(() => undefined, (error: Error) => error.message);
    expect(error).toBe("the Cloudflare Quick Tunnel had no address after 0 seconds: cloudflared gave no address; try again in a minute");
    expect(messages).toContain("quick tunnel had no address in time");
    await tunnel!.stop();
    const missing = make({ program: async () => Promise.reject(new Error("could not download cloudflared")) });
    await expect(missing.ensure()).rejects.toThrow("could not download cloudflared");
    expect(missing.status()).toEqual({ state: "off", error: "could not download cloudflared" });
  });

  it("starts cloudflared's time for an address when it runs, not when its download begins", async () => {
    writeFileSync(join(dir, "silent-1"), "");
    let downloaded = false;
    const program = async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      downloaded = true;
      return [process.execPath, script, dir];
    };
    await expect(make({ program, startTimeoutMs: 300 }).ensure()).rejects.toThrow("the Cloudflare Quick Tunnel had no address after 0 seconds");
    expect(downloaded).toBe(true);
  });

  it("says how far a long download is, goes on with it, and has the link for who asks again", async () => {
    const download = Promise.withResolvers<void>();
    const quick = make({
      downloadWaitMs: 100,
      program: async ({ progress }) => {
        progress({ received: 12_100_000, total: 37_667_293 });
        await download.promise;
        return [process.execPath, script, dir];
      },
    });
    const asked = await quick.ensure().catch((error: unknown) => error);
    expect(asked).toMatchObject({ controlCode: "downloading", message: "cloudflared, the program that makes the link, is still downloading (12 of 38 MB); try again in a minute" });
    expect(quick.download).toEqual({ received: 12_100_000, total: 37_667_293 });
    download.resolve();
    expect(await quick.ensure()).toBe("https://run-1-fake.trycloudflare.com");
    expect(quick.download).toBeUndefined();
    expect(readFileSync(join(dir, "runs"), "utf8")).toBe("1");
  });

  it("ends the download when it stops", async () => {
    const quick = make({ program: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) });
    const asked = quick.ensure().catch((error: Error) => error.message);
    await quick.stop();
    expect(await asked).toBe("the gateway is stopping");
    expect(messages).toEqual([]);
  });

  it("gives up on a link's wait soon when cloudflared ends at once each time, and says why", async () => {
    const quits = join(dir, "quits.cjs");
    writeFileSync(quits, 'process.stderr.write("ERR failed to request quick Tunnel: 429 Too Many Requests\\n"); process.exit(1);');
    const started = Date.now();
    const error = await make({ program: async () => [process.execPath, quits], startTimeoutMs: 30_000 })
      .ensure()
      .then(() => undefined, (error: Error) => error.message);
    expect(error).toBe("Cloudflare refused a new Quick Tunnel for now (too many requests); try again in a few minutes");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("does not take the made-up address that Clash's DNS gives every name for a name that others can open", async () => {
    vi.spyOn(Resolver.prototype, "resolve4").mockResolvedValue(["198.18.0.11"]);
    let asked = 0;
    vi.stubGlobal("fetch", async () => Response.json(++asked < 3 ? { Status: 3 } : { Status: 0, Answer: [{ type: 1, data: "104.16.230.132" }] }));
    try {
      expect(await make({ ready: undefined, startTimeoutMs: WAIT_MS }).ensure()).toBe("https://run-1-fake.trycloudflare.com");
      expect(asked).toBe(3);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it.skipIf(process.platform === "win32")("stops a cloudflared that a crashed gateway left running", async () => {
    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "cloudflared", "--config", join(dir, "cloudflared.yml")], { stdio: "ignore" });
    writeFileSync(join(dir, "cloudflared.pid"), `${left.pid}\n${join(dir, "cloudflared.yml")}\n`);
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await make().ensure();
      await waitFor(() => !running(left.pid!), { what: "the left cloudflared to stop" });
      await tunnel!.stop();
      writeFileSync(join(dir, "cloudflared.pid"), `${unrelated.pid}\n${join(dir, "cloudflared.yml")}\n`);
      await make().ensure();
      expect(running(unrelated.pid!)).toBe(true);
    } finally {
      left.kill("SIGKILL");
      unrelated.kill("SIGKILL");
    }
  });
});

describe("the wait until a new address is in public DNS", () => {
  const NAME = "https://made-just-now.trycloudflare.com";
  const NOT_FOUND = { Status: 3 };
  const FOUND = { Status: 0, Answer: [{ type: 1, data: "104.16.230.132" }] };
  let asked: string[] = [];
  const publicDns = (answer: (server: string, n: number) => object | undefined) => {
    asked = [];
    vi.stubGlobal("fetch", async (input: string) => {
      asked.push(input);
      const what = answer(new URL(input).hostname, asked.length);
      if (!what) throw new TypeError("fetch failed");
      return Response.json(what);
    });
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("goes on while DNS says that the name is not there yet", async () => {
    publicDns((_, n) => (n < 4 ? NOT_FOUND : FOUND));
    await inPublicDns(NAME, { silentMs: 100, notFoundMs: WAIT_MS });
    expect(asked).toEqual(Array(4).fill("https://1.1.1.1/dns-query?name=made-just-now.trycloudflare.com&type=A"));
  });

  it("asks the second server when the first gives no answer", async () => {
    publicDns((server, n) => (server === "1.1.1.1" ? undefined : n < 4 ? NOT_FOUND : FOUND));
    await inPublicDns(NAME, { silentMs: 100, notFoundMs: WAIT_MS });
    expect(asked.map((url) => new URL(url).hostname)).toEqual(["1.1.1.1", "8.8.8.8", "1.1.1.1", "8.8.8.8"]);
  });

  it("ends sooner when no DNS server answers", async () => {
    publicDns(() => undefined);
    await expect(inPublicDns(NAME, { silentMs: 100, notFoundMs: WAIT_MS })).rejects.toThrow("no public DNS server answered over HTTPS");
    expect(asked).toHaveLength(2);
  });

  it("ends, and says so, when DNS never gets the name", async () => {
    publicDns(() => NOT_FOUND);
    await expect(inPublicDns(NAME, { silentMs: 100, notFoundMs: 200 })).rejects.toThrow("public DNS does not have made-just-now.trycloudflare.com yet");
  });
});

describe("the page host", () => {
  let dir: string;
  let script: string;
  let hosts: PageHost[] = [];
  let f: Fixture;
  beforeEach(async () => {
    f = await fixture();
    dir = temp();
    script = join(dir, "fake-cloudflared.cjs");
    writeFileSync(script, FAKE);
    hosts = [];
  });
  afterEach(async () => {
    for (const host of hosts) await host.stop();
    await f.sql.close();
  });

  const host = (ready = async () => {}) => {
    const made = new PageHost({
      home: dir,
      settingsFile: join(dir, "settings.json"),
      binDir: join(dir, "bin"),
      print: () => {},
      cloudflared: async () => [process.execPath, script, dir],
      tunnel: { backoff: { firstMs: 20, maxMs: 100, resetAfterMs: 60_000 }, startTimeoutMs: 5_000, ready },
    });
    hosts.push(made);
    return made;
  };

  it("keeps the port it chose, and reports it taken instead of choosing another", async () => {
    const first = host();
    await first.start();
    const port = first.port!;
    expect(readSettings(join(dir, "settings.json"))).toEqual({ pagePort: port });
    const second = host();
    await second.start();
    expect(second.status()).toMatchObject({ listening: false, problem: expect.stringContaining(`port ${port} (pagePort in`) });
    expect(readSettings(join(dir, "settings.json"))).toEqual({ pagePort: port });
    await first.stop();
    const third = host();
    await third.start();
    expect(third.port).toBe(port);
  });

  it.skipIf(process.platform === "win32")("stops a tunnel a crashed gateway left, also when settings.json has a publicUrl", async () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ publicUrl: "https://coly.tail1234.ts.net" }));
    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "cloudflared", "--config", join(dir, "cloudflared.yml")], { stdio: "ignore" });
    writeFileSync(join(dir, "cloudflared.pid"), `${left.pid}\n${join(dir, "cloudflared.yml")}\n`);
    try {
      await host().start();
      await waitFor(() => !running(left.pid!), { what: "the left tunnel to stop" });
      expect(existsSync(join(dir, "cloudflared.pid"))).toBe(false);
    } finally {
      left.kill("SIGKILL");
    }
  });

  it("answers Not found for a deleted page's links and answers, and for a file swapped for a link", async () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ publicUrl: "https://coly.tail1234.ts.net" }));
    page(f, "gone");
    writeFileSync(join(f.dir, "pages", "gone", "a.txt"), "inside");
    const outside = temp();
    writeFileSync(join(outside, "secret.txt"), "outside-secret");
    const pages = host();
    await pages.start();
    pages.register(f.pages);
    const link = await pages.link(f.pages, "gone");
    const at = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${pages.port}${new URL(link.url).pathname}${path}`, init);
    const submit = () => at("__pots/submit", { method: "POST", body: JSON.stringify({ submission: "s", version: "v", answers: {} }) });
    expect((await at("")).status).toBe(200);

    fileTestHooks.beforeOpen = (path) => {
      rmSync(path);
      if (!linkOrSkip(() => symlinkSync(join(outside, "secret.txt"), path, "file"))) writeFileSync(path, "inside");
    };
    try {
      const swapped = await at("a.txt");
      const body = await swapped.text();
      expect(body).not.toContain("outside-secret");
      if (body !== "inside") expect(swapped.status).toBe(404);
    } finally {
      delete fileTestHooks.beforeOpen;
    }

    rmSync(join(f.dir, "pages", "gone"), { recursive: true });
    expect((await at("")).status).toBe(404);
    expect((await submit()).status).toBe(404);
    page(f, "gone", "<h1>someone else's page</h1>");
    const old = await at("");
    expect([old.status, await old.text()]).toEqual([404, "Not found."]);
    expect((await submit()).status).toBe(404);
  });

  describe("closes a page's file itself, and leaves none to garbage collection", () => {
    // Node 24 warns when garbage collection closes a file, and Node 25 ends the process: https://nodejs.org/api/deprecations.html#DEP0137
    const closedByGarbageCollection = async () => {
      setFlagsFromString("--expose-gc");
      const collect = runInNewContext("gc") as () => void;
      const closed: string[] = [];
      const note = ({ message }: Error) => message.includes("on garbage collection") && closed.push(message);
      process.on("warning", note);
      for (let round = 0; round < 20; round++) {
        collect();
        await sleep(10);
      }
      process.off("warning", note);
      return closed;
    };

    const served = async () => {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ publicUrl: "https://coly.tail1234.ts.net" }));
      page(f, "plan");
      writeFileSync(join(f.dir, "pages", "plan", "style.css"), "h1 { color: teal }");
      const pages = host();
      await pages.start();
      pages.register(f.pages);
      return { port: pages.port!, path: new URL((await pages.link(f.pages, "plan")).url).pathname };
    };

    afterEach(() => {
      delete fileTestHooks.beforeOpen;
    });

    it.each(["", "style.css", "__pots/kit/pots.css"])("when the person leaves before %j is sent", async (file) => {
      const { port, path } = await served();
      const person = connect(port, "127.0.0.1", () => person.write(`GET ${path}${file} HTTP/1.1\r\nhost: localhost\r\n\r\n`));
      const serverSawThemLeave = () => fetch(`http://127.0.0.1:${port}/`);
      await new Promise<void>((resolve) => {
        fileTestHooks.beforeOpen = async () => {
          person.destroy();
          await once(person, "close");
          await serverSawThemLeave();
          resolve();
        };
      });
      expect(await closedByGarbageCollection()).toEqual([]);
    });

    it("when the page's version cannot be read", async () => {
      const { port, path } = await served();
      fileTestHooks.beforeOpen = () => void vi.spyOn(f.pages, "version").mockRejectedValueOnce(new Error("database is locked"));
      expect((await fetch(`http://127.0.0.1:${port}${path}`)).status).toBe(500);
      expect(await closedByGarbageCollection()).toEqual([]);
    });
  });

  it("says with a link that it may open later when public DNS did not have its address", async () => {
    page(f, "demo");
    const pages = host(() => Promise.reject(new Error("public DNS does not have it yet")));
    await pages.start();
    pages.register(f.pages);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
    try {
      expect((await pages.link(f.pages, "demo")).note).toBe(`${UNCONFIRMED_NOTE} ${QUICK_TUNNEL_NOTE}`);
      expect((await pages.secret(f.pages, { file: "a.env", keys: ["A"] })).note).toContain(UNCONFIRMED_NOTE);
      expect(await pages.chat(f.pages, { local: false })).toMatchObject({ via: "quick-tunnel", unconfirmed: true });
      expect(await pages.chat(f.pages, { local: true })).not.toHaveProperty("unconfirmed");

      clock.mockReturnValue(now + 9 * 60_000);
      expect((await pages.link(f.pages, "demo")).note).toContain(UNCONFIRMED_NOTE);
      clock.mockReturnValue(now + 10 * 60_000);
      expect((await pages.link(f.pages, "demo")).note).toBe(QUICK_TUNNEL_NOTE);
      expect(await pages.chat(f.pages, { local: false })).not.toHaveProperty("unconfirmed");
    } finally {
      vi.unstubAllGlobals();
      clock.mockRestore();
    }
  });

  it("stops repeating the retry note when a later lookup confirms the same address", async () => {
    page(f, "demo");
    const pages = host(() => Promise.reject(new Error("public DNS does not have it yet")));
    await pages.start();
    pages.register(f.pages);
    const realNow = Date.now.bind(Date);
    let elapsed = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);
    const publicDns = vi.fn(async () => Response.json({ Status: 0, Answer: [{ type: 1, data: "104.16.230.132" }] }));
    vi.stubGlobal("fetch", publicDns);
    try {
      const first = await pages.link(f.pages, "demo");
      expect(first.note).toContain(UNCONFIRMED_NOTE);
      expect(publicDns).not.toHaveBeenCalled();
      elapsed = 60_000;
      await Promise.all([pages.link(f.pages, "demo"), pages.link(f.pages, "demo")]);
      await waitFor(async () => (await pages.link(f.pages, "demo")).note === QUICK_TUNNEL_NOTE, { what: "the warning to end after public DNS confirms the name" });
      expect(new URL((await pages.link(f.pages, "demo")).url).hostname).toBe(new URL(first.url).hostname);
      expect(publicDns).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      clock.mockRestore();
    }
  });

  it("starts the Quick Tunnel at the first link, and none while settings.json has a publicUrl", async () => {
    page(f, "demo");
    const pages = host();
    await pages.start();
    pages.register(f.pages);
    expect(pages.status()).toMatchObject({ listening: true, via: "quick-tunnel" });
    expect(existsSync(join(dir, "runs"))).toBe(false);
    const link = await pages.link(f.pages, "demo", "slack:@U1");
    expect(link).toEqual({ link: "L1", url: expect.stringMatching(/^https:\/\/run-1-fake\.trycloudflare\.com\/p\/[A-Za-z0-9_-]{24}\/$/), via: "quick-tunnel", note: QUICK_TUNNEL_NOTE });
    expect(link.note).toBe(
      "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see the page's content, and Cloudflare says Quick Tunnels are for testing and development.",
    );
    const secret = await pages.secret(f.pages, { file: "a.env", keys: ["A"] });
    expect(secret.note).toContain("Cloudflare can see what is typed on the page");
    expect(readFileSync(join(dir, "runs"), "utf8")).toBe("1");
    const form = await fetch(`http://127.0.0.1:${pages.port}${new URL(secret.url).pathname}`);
    expect(await form.text()).toContain("Cloudflare can see what you type here");

    writeFileSync(join(dir, "settings.json"), JSON.stringify({ publicUrl: "https://coly.tail1234.ts.net", pagePort: pages.port }));
    const fixed = await pages.link(f.pages, "demo");
    expect(fixed).toEqual({ link: "L2", url: expect.stringMatching(/^https:\/\/coly\.tail1234\.ts\.net\/p\/[A-Za-z0-9_-]{24}\/$/), via: "public-url" });
    expect(running(Number(readFileSync(join(dir, "pid-1"), "utf8")))).toBe(false);
    expect(pages.status()).toEqual({ port: pages.port, listening: true, via: "public-url", address: "https://coly.tail1234.ts.net" });
    const list = (await pages.list(f.pages)) as { pages: { links: { url: string }[] }[] };
    expect(list.pages[0]!.links.map((item) => new URL(item.url).host)).toEqual(["coly.tail1234.ts.net", "coly.tail1234.ts.net"]);
  });
});

function tgz(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, "utf8");
  header.write("0000755\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  header.fill(" ", 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(padded);
  return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

describe("the cloudflared download", () => {
  let server: Server;
  let base: string;
  const served = new Map<string, Buffer>();
  let requests: string[] = [];
  let cut = false;
  let piece: { bytes: number; everyMs: number } | undefined;

  beforeEach(async () => {
    requests = [];
    cut = false;
    piece = undefined;
    server = createServer((req, res) => {
      requests.push(req.url!);
      const body = served.get(req.url!.split("/").pop()!);
      if (!body) return res.writeHead(404).end();
      res.writeHead(200, { "content-length": body.length });
      if (cut) {
        res.write(body.subarray(0, 10));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      if (piece) {
        const { bytes, everyMs } = piece;
        const send = (at: number) => (at >= body.length ? res.end() : res.write(body.subarray(at, at + bytes), () => setTimeout(send, everyMs, at + bytes)));
        return void send(0);
      }
      setTimeout(() => res.end(body), 50);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const program = Buffer.from("#!/bin/sh\necho cloudflared version test\n");
  served.set("cf-raw", program);
  const archive = tgz("cloudflared", program);
  served.set("cf.tgz", archive);

  it("puts a program in place only once its SHA-256 matches, executable", async () => {
    const bin = temp();
    const path = await downloadCloudflared(bin, { releases: base, platform: "linux", arch: "x64", assets: { "linux-x64": { name: "cf-raw", sha256: sha(program) } } });
    expect(path).toBe(join(bin, "cloudflared"));
    expect(readFileSync(path)).toEqual(program);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o111).not.toBe(0);
    expect(requests).toEqual([`/${CLOUDFLARED_VERSION}/cf-raw`]);
    expect(readdirSync(bin)).toEqual(["cloudflared"]);
  });

  it("opens the macOS .tgz after checking it, and checks the program in it too", async () => {
    // A tar archive ends with two 512-byte blocks of zeros (https://pubs.opengroup.org/onlinepubs/9799919799/utilities/pax.html#tag_20_94_13_06).
    expect(untar(Buffer.alloc(1024), "cloudflared")).toBeUndefined();
    const bin = temp();
    const path = await downloadCloudflared(bin, {
      releases: base,
      platform: "darwin",
      arch: "arm64",
      assets: { "darwin-arm64": { name: "cf.tgz", sha256: sha(program), archiveSha256: sha(archive) } },
    });
    expect(readFileSync(path)).toEqual(program);
    const other = temp();
    await expect(
      downloadCloudflared(other, { releases: base, platform: "darwin", arch: "arm64", assets: { "darwin-arm64": { name: "cf.tgz", sha256: "0".repeat(64), archiveSha256: sha(archive) } } }),
    ).rejects.toThrow("cloudflared in cf.tgz does not match its SHA-256");
    expect(readdirSync(other)).toEqual([]);
  });

  it("leaves nothing when the SHA-256 does not match or the download is cut off; .exe on Windows", async () => {
    const bin = temp();
    await expect(downloadCloudflared(bin, { releases: base, platform: "linux", arch: "x64", assets: { "linux-x64": { name: "cf-raw", sha256: "0".repeat(64) } } })).rejects.toThrow(
      `could not download cloudflared ${CLOUDFLARED_VERSION} from ${base}/${CLOUDFLARED_VERSION}/cf-raw: cf-raw does not match its SHA-256`,
    );
    expect(readdirSync(bin)).toEqual([]);
    cut = true;
    await expect(downloadCloudflared(bin, { releases: base, platform: "linux", arch: "x64", assets: { "linux-x64": { name: "cf-raw", sha256: sha(program) } } })).rejects.toThrow(
      "could not download cloudflared",
    );
    expect(readdirSync(bin)).toEqual([]);
    cut = false;
    writeFileSync(join(bin, "cloudflared.0a1b2c3d4e5f.download"), "half");
    const windows = await downloadCloudflared(bin, { releases: base, platform: "win32", arch: "x64", assets: { "win32-x64": { name: "cf-raw", sha256: sha(program) } } });
    expect(windows).toBe(join(bin, "cloudflared.exe"));
    expect(readdirSync(bin)).toEqual(["cloudflared.exe"]);
    await expect(downloadCloudflared(bin, { platform: "aix" as NodeJS.Platform, arch: "ppc64" })).rejects.toThrow("there is no cloudflared release for aix-ppc64");
  });

  it("takes a slow download, says how far it is, and gives up on one that stands still", async () => {
    const bin = temp();
    const options = { releases: base, platform: "linux" as const, arch: "x64", assets: { "linux-x64": { name: "cf-raw", sha256: sha(program) } } };
    piece = { bytes: 5, everyMs: 300 };
    const told: number[] = [];
    await downloadCloudflared(bin, { ...options, stallMs: 2_000, progress: ({ received, total }) => told.push(received / total!) });
    expect(told.length).toBeGreaterThan(5);
    expect(told.at(-1)).toBe(1);
    piece = { bytes: 5, everyMs: 5_000 };
    await expect(downloadCloudflared(bin, { ...options, stallMs: 1_000 })).rejects.toThrow("cf-raw: nothing came for 1 seconds");
    const stop = new AbortController();
    await expect(downloadCloudflared(bin, { ...options, signal: stop.signal, progress: () => stop.abort(new Error("stopped by the person")) })).rejects.toThrow("cf-raw: stopped by the person");
    expect(readdirSync(bin)).toEqual(["cloudflared"]);
  });

  it("downloads once when asked twice at the same time, and not at all when there is one", async () => {
    const bin = temp();
    const options = { releases: base, platform: "linux" as const, arch: "x64", path: "", assets: { "linux-x64": { name: "cf-raw", sha256: sha(program) } } };
    const [a, b] = await Promise.all([ensureCloudflared(bin, options), ensureCloudflared(bin, options)]);
    expect(a).toBe(b);
    expect(requests).toHaveLength(1);
    expect(await ensureCloudflared(bin, options)).toBe(a);
    expect(requests).toHaveLength(1);
  });
});

describe.skipIf(!process.env.POTS_TEST_NETWORK)("the real cloudflared", { timeout: 300_000 }, () => {
  it("downloads the pinned release, checks it, runs it, and serves a page through a Quick Tunnel", async () => {
    const bin = temp();
    const path = await downloadCloudflared(bin);
    expect(execFileSync(path, ["--version"], { encoding: "utf8" })).toContain(`cloudflared version ${CLOUDFLARED_VERSION}`);
    const origin = createServer((_req, res) => res.end("hello through the tunnel"));
    const elsewhere = createServer((_req, res) => res.end("the person's own service"));
    for (const server of [origin, elsewhere]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = temp();
    // cloudflared reads ~/.cloudflared/config.yml when it is given no config file (https://github.com/cloudflare/cloudflared/blob/2026.10.7/config/configuration.go#L24-L35).
    const person = temp();
    mkdirSync(join(person, ".cloudflared"));
    writeFileSync(join(person, ".cloudflared", "config.yml"), `ingress:\n  - service: http://127.0.0.1:${(elsewhere.address() as { port: number }).port}\n`);
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = person;
    process.env.USERPROFILE = person;
    const tunnel = new QuickTunnel({
      target: `http://127.0.0.1:${(origin.address() as { port: number }).port}`,
      home,
      program: async () => [path],
      print: () => {},
    });
    try {
      const address = await tunnel.ensure();
      expect(address).toMatch(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
      let body = "";
      for (let i = 0; i < WAIT_MS / 2_000 && body !== "hello through the tunnel"; i++) {
        body = await fetch(address)
          .then((response) => response.text())
          .catch(() => "");
        if (body !== "hello through the tunnel") await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      expect(body).toBe("hello through the tunnel");
    } finally {
      await tunnel.stop();
      origin.close();
      elsewhere.close();
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
});
