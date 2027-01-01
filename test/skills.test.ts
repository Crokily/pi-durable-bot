import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { piModule } from "../src/agent/models.ts";
import { botPaths } from "../src/bot/definition.ts";
import { folderSection, logSection, type PromptFacts, workSection } from "../src/bot/prompt.ts";
import { findShell } from "../src/windows/admin.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const SKILLS = ["desktop-page", "discord-channel", "email-channel", "feishu-channel", "imessage-channel", "meetings", "pages", "slack-channel", "teams-channel", "telegram-channel", "wechat-channel", "whatsapp-channel"];
const PI_SKILLS = ["pots-setup"];
const work = realpathSync(mkdtempSync(join(tmpdir(), "pots-skills-")));

afterAll(() => rmSync(work, { recursive: true, force: true }));

/** pi's rules for a skill name (https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/skills.ts#L92-L112). */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const { parseFrontmatter } = (await import(piModule("./utils/frontmatter.js"))) as {
  parseFrontmatter(content: string): { frontmatter: Record<string, string> };
};

function frontMatter(file: string): Record<string, string> {
  return parseFrontmatter(readFileSync(file, "utf8")).frontmatter;
}

interface Loaded {
  skills: string;
  warnings: { message: string; warnings?: string }[];
}

function loadSkills(moduleUrl: string, name: string, piDirs: string[]): Loaded[] {
  const home = join(work, name, "home");
  const workspace = join(work, name, "workspace");
  for (const dir of [home, workspace, ...piDirs]) mkdirSync(dir, { recursive: true });
  const script = [
    "const [moduleUrl, cwd, ...piDirs] = process.argv.slice(1);",
    "const { openResources } = await import(moduleUrl);",
    "const out = [];",
    "for (const pi of piDirs) {",
    "  process.env.PI_CODING_AGENT_DIR = pi;",
    "  const warnings = [];",
    "  const resources = await openResources(cwd, (message, data) => warnings.push({ message, ...data }));",
    '  out.push({ skills: resources.skills() ?? "", warnings });',
    "}",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, moduleUrl, workspace, ...piDirs], {
    cwd: workspace,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`loading the skills failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as Loaded[];
}

function locations(section: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of section.matchAll(/<name>([^<]+)<\/name>[\s\S]*?<location>([^<]+)<\/location>/g)) out[match[1]!] = match[2]!;
  return out;
}

function unpack(tarball: string, dest: string): void {
  const tar = gunzipSync(readFileSync(tarball));
  let longPath: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longPath = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
      continue;
    }
    if (type !== "0" && type !== "") continue;
    const prefix = field(345, 155);
    const path = longPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longPath = undefined;
    const target = resolve(dest, path.split("/").slice(1).join("/"));
    if (relative(dest, target).startsWith("..")) throw new Error(`${path} leaves the package`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

describe("the skills that come with Pots", () => {
  it("each names its folder, says when to use it, and links only to files that exist", () => {
    expect(readdirSync(join(repo, "skills")).sort()).toEqual(SKILLS);
    expect(readdirSync(join(repo, "pi-package", "skills")).sort()).toEqual(PI_SKILLS);
    const files = [...SKILLS.map((name) => join(repo, "skills", name, "SKILL.md")), ...PI_SKILLS.map((name) => join(repo, "pi-package", "skills", name, "SKILL.md"))];
    for (const file of files) {
      const name = basename(dirname(file));
      const meta = frontMatter(file);
      expect(meta.name).toBe(name);
      expect(meta.name).toMatch(NAME);
      expect(meta.description!.length).toBeGreaterThan(80);
      expect(meta.description!.length).toBeLessThanOrEqual(1024);
      expect(meta.description).toMatch(/Use when/);
      const text = readFileSync(file, "utf8");
      for (const link of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = link[1]!;
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        expect(existsSync(resolve(dirname(file), target)), `${name}: ${target}`).toBe(true);
      }
      expect(text).not.toContain("docs/channels");
      for (const line of text.split("\n")) expect(line, `${name} sources a file: ${line}`).not.toMatch(/(^|[\s;&|(`])(source|\.)\s+["']?[~$/\w.-]*(\.env|secrets)/);
    }
  });

  it("are found for every bot from the source tree, and a person's own skill of the same name is used instead", { timeout: 60_000 }, () => {
    const source = pathToFileURL(join(repo, "src", "agent", "resources.ts")).href;
    const ownPi = join(work, "source", "own-pi");
    const own = join(ownPi, "skills", "pages", "SKILL.md");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, "---\nname: pages\ndescription: My own pages. Use when I say so.\n---\n\nMine.\n");
    const [plain, overridden] = loadSkills(source, "source", [join(work, "source", "pi"), ownPi]);

    const found = locations(plain!.skills);
    for (const name of SKILLS) expect(found[name]).toBe(join(repo, "skills", name, "SKILL.md"));
    expect(plain!.warnings).toEqual([]);

    const mine = locations(overridden!.skills);
    expect(mine.pages).toBe(own);
    expect(mine["slack-channel"]).toBe(join(repo, "skills", "slack-channel", "SKILL.md"));
    expect(overridden!.warnings.map((warning) => warning.message)).toEqual(["skill warnings"]);
    expect(overridden!.warnings[0]!.warnings).toContain('name "pages" collision');
  });

  it(
    "are in the package as npm packs it, with the kit, found from the installed package, and pots-setup is found by pi through the package manifest",
    () => {
      const packed = join(work, "packed");
      mkdirSync(packed);
      const build = spawnSync(process.execPath, [join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: repo, encoding: "utf8" });
      if (build.status !== 0) throw new Error(`the build failed: ${build.stdout}${build.stderr}`);
      const windows = process.platform === "win32";
      const pack = spawnSync(windows ? "npm.cmd" : "npm", ["pack", "--ignore-scripts", "--pack-destination", windows ? `"${packed}"` : packed], {
        cwd: repo,
        encoding: "utf8",
        shell: windows,
      });
      if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr}`);
      const tarball = readdirSync(packed).find((file) => file.endsWith(".tgz"));
      expect(tarball).toBeDefined();

      const installed = join(work, "app", "node_modules", "pi-durable-bot");
      unpack(join(packed, tarball!), installed);
      symlinkSync(join(repo, "node_modules"), join(installed, "node_modules"), "junction");

      for (const name of SKILLS) expect(existsSync(join(installed, "skills", name, "SKILL.md")), name).toBe(true);
      expect(existsSync(join(installed, "skills", "slack-channel", "slack-app-manifest.json"))).toBe(true);
      expect(existsSync(join(installed, "skills", "pages", "shot.mjs"))).toBe(true);
      const register = spawnSync(process.execPath, [join(installed, "skills", "feishu-channel", "register.mjs"), "--help"], { cwd: work, encoding: "utf8" });
      expect(register.stderr).toBe("");
      expect(register.stdout).toContain("usage: node register.mjs --env");
      const login = spawnSync(process.execPath, [join(installed, "skills", "wechat-channel", "login.mjs"), "--help"], { cwd: work, encoding: "utf8" });
      expect(login.stderr).toBe("");
      expect(login.stdout).toContain("usage: node login.mjs --env");
      expect(readFileSync(join(installed, "kit", "pots.js"), "utf8")).toBe(readFileSync(join(repo, "kit", "pots.js"), "utf8"));
      expect(readFileSync(join(installed, "kit", "pots.css"), "utf8")).toBe(readFileSync(join(repo, "kit", "pots.css"), "utf8"));
      expect(readFileSync(join(installed, "kit", "pots-ui.js"), "utf8")).toBe(readFileSync(join(repo, "kit", "pots-ui.js"), "utf8"));
      for (const file of ["desktop.js", "touch.js", "desktop.css", "novnc.js", "novnc/LICENSE.txt", "novnc/LICENSE.MPL-2.0", "novnc/LICENSE.pako"]) {
        expect(readFileSync(join(installed, "kit", "desktop", file), "utf8"), file).toBe(readFileSync(join(repo, "kit", "desktop", file), "utf8"));
      }
      expect(existsSync(join(installed, "docs", "channels"))).toBe(false);

      const piUser = join(work, "installed", "pi-user");
      mkdirSync(piUser, { recursive: true });
      writeFileSync(join(piUser, "settings.json"), JSON.stringify({ packages: [installed] }));
      for (const name of PI_SKILLS) expect(existsSync(join(installed, "pi-package", "skills", name, "SKILL.md")), name).toBe(true);
      expect(existsSync(join(installed, "docs", "for-agents.md"))).toBe(true);

      const [loaded, asPiPackage] = loadSkills(pathToFileURL(join(installed, "dist", "agent", "resources.js")).href, "installed", [join(work, "installed", "pi"), piUser]);
      const found = locations(loaded!.skills);
      for (const name of SKILLS) expect(found[name]).toBe(join(installed, "skills", name, "SKILL.md"));
      expect(found["pots-setup"]).toBeUndefined();
      expect(loaded!.warnings).toEqual([]);

      const fromPackage = locations(asPiPackage!.skills);
      for (const name of PI_SKILLS) expect(fromPackage[name]).toBe(join(installed, "pi-package", "skills", name, "SKILL.md"));
      expect(asPiPackage!.warnings).toEqual([]);
    },
    120_000,
  );
});

describe("the pages skill", () => {
  const text = readFileSync(join(repo, "skills", "pages", "SKILL.md"), "utf8");
  const display = text.slice(text.indexOf("## Display pages"), text.indexOf("## Answer pages"));

  it("starts from the goal: get information across better than plain text, in a better form only when it fits", () => {
    const goal = display.indexOf("**The goal.**");
    expect(goal).toBeGreaterThan(0);
    expect(display.indexOf("**The text.**")).toBeGreaterThan(goal);
    expect(display).toContain("A display page exists to get information across better than plain text in a chat can.");
    expect(display).toContain("Never put in a chart, a card or a widget for show");
  });

  it("asks for Simplified Technical words in the reader's ubiquitous language", () => {
    expect(display).toContain(
      "Always write in ASD-STE100 Simplified Technical <the reader's language>, and use the reader's ubiquitous language.",
    );
  });

  it("pairs kinds of information with a form, and says how to write a component of its own", () => {
    for (const form of ["bar chart", "Parts of a whole", "line chart", "sorting and a search box", "A calendar", "Numbered steps", "A checklist", "A slider", "SVG", "Folded away"]) expect(display, form).toContain(form);
    expect(display).toContain("When a sentence says it faster, write the sentence.");
    expect(display).toContain("Write the full content in the HTML first, so the page reads well without your script");
    expect(display).toContain("Put the script in a file of the page");
    expect(display).toContain("On a computer, put text next to its chart");
  });

  it("leaves each page its own layout and look: no shared stylesheet, no set opening, and no page as a template", () => {
    const kit = text.slice(text.indexOf("## The kit"), text.indexOf("## Display pages"));
    expect(kit).toContain("There is no shared stylesheet. Write each page's HTML and CSS yourself, for its content");
    expect(display).toContain("decide who reads this page and what they do with it");
    expect(display).toContain("There is no set opening, and an earlier page is not a template for the next one.");
    expect(text).not.toMatch(/(?<!data-)pots-(eyebrow|meta|stats?|toc|cols|grid|card|note|steps|points|wide|approve|comment)\b/);
    expect(text).not.toContain('href="../../__pots/kit/pots.css"');
    expect(text).not.toMatch(/meal|Coly/i);
  });

  it("has an answer page example with its own stylesheet, whose answers pots.js sends", () => {
    const html = /```html\r?\n([\s\S]*?)```/.exec(text.slice(text.indexOf("## Answer pages")))![1]!;
    expect(html).toContain('<link rel="stylesheet" href="page.css">');
    expect(html).toContain('<script src="../../__pots/kit/pots.js" defer></script>');
    expect(html).toContain("<form data-pots ");
    expect(html).not.toContain('class="');
  });

  it("says how to take screenshots as a phone, as a computer and in dark mode, with its script that sets the width", () => {
    const check = text.slice(text.indexOf("### Look at it before you send it"), text.indexOf("## Answer pages"));
    expect(check).not.toMatch(/^[^`]*--window-size=390/m);
    expect(check).toContain('shot.mjs "$url" 390 ');
    expect(check).toContain('shot.mjs "$url" 1440 ');
    expect(check).toMatch(/shot\.mjs "\$url" 390 \S+ dark/);
    expect(check).toContain("innerWidth");
    const script = readFileSync(join(repo, "skills", "pages", "shot.mjs"), "utf8");
    for (const part of ["--headless=new", "--user-data-dir=", "Emulation.setDeviceMetricsOverride", "prefers-color-scheme", "innerWidth"]) expect(script, part).toContain(part);
    expect(check).toContain("http://127.0.0.1:<pagePort>");
    expect(check).toContain("use `bash`");
  });

  it("names every kit file it tells to link, and each is in the kit", () => {
    const files = new Set([...text.matchAll(/__pots\/kit\/([\w.-]+\.(?:css|js))/g)].map((match) => match[1]!));
    expect([...files].sort()).toEqual(["pots.js"]);
    for (const file of files) expect(existsSync(join(repo, "kit", file)), file).toBe(true);
  });
});

describe("the prompt", () => {
  const facts: PromptFacts = {
    id: "ada",
    name: "Ada",
    paths: botPaths(join(work, "bots", "ada")),
    botsDir: join(work, "bots"),
    pots: "pots",
    machine: { os: "Linux 6.8 (arm64)", hostname: "box", user: "ada", shell: "bash" },
    secretsDir: join(work, "secrets"),
    sharedMemory: join(work, "memory"),
  };

  const awkward = join(work, "Ada's $HOME\\b");
  const inBash = (command: string) => spawnSync(findShell(), ["-c", command], { encoding: "utf8" });

  it("gives a message log example that its bash runs also when the path has a space, a quote, a $ and a backslash", () => {
    const paths = botPaths(join(awkward, "bots", "ada"));
    mkdirSync(paths.dir, { recursive: true });
    const db = new DatabaseSync(paths.db);
    db.exec("CREATE TABLE gw_messages (at INTEGER, address TEXT, place TEXT, thread TEXT, person TEXT, text TEXT); INSERT INTO gw_messages VALUES (1, 'test:#a/1', 'test:#a', NULL, 'test:@ana', 'the first'), (2, 'test:#b/2', 'test:#b', NULL, 'test:@ana', 'the second')");
    db.close();
    const example = logSection({ ...facts, paths }).split("\n").find((line) => line.trimStart().startsWith("node -e "))!;
    const read = inBash(example.replace("<address>", "test:#b/2"));
    expect(read.stderr).toBe("");
    expect(read.stdout).toContain("text: 'the second'");
    expect(read.stdout).not.toContain("the first");
  });

  it("writes pots in full so that a shell runs it also when the path has a space, a quote, a $ and a backslash", () => {
    const pots = join(awkward, "bin", "pots");
    mkdirSync(dirname(pots), { recursive: true });
    writeFileSync(pots, '#!/bin/sh\necho "pots $*"\n', { mode: 0o755 });
    const inFull = /write it in full: (.+)$/m.exec(workSection({ ...facts, pots }))![1]!;
    const called = inBash(inFull.replace("<command>", "status"));
    expect(called.stderr).toBe("");
    expect(called.stdout).toBe("pots status --bot ada\n");
  });

  it("points to the channel skills and the pages skill, and to docs only for the outage lines' keys, on a page that exists", () => {
    const folder = folderSection(facts);
    expect(folder).toContain("slack-channel, discord-channel, telegram-channel, teams-channel, feishu-channel, wechat-channel");
    expect(folder).toContain("the pages skill");
    expect(folder).toContain("pots page secret");
    const outage = /the keys and their defaults are in (.+?when-the-model-cannot-answer\.md)\)/.exec(folder)?.[1];
    expect(outage && existsSync(outage)).toBe(true);
    expect(folder.replace(outage!, "")).not.toMatch(/docs[\\/]|channels[\\/]/);
    expect(folderSection(facts, true)).not.toContain("pots page secret");
  });

  it("names a token file for this bot, says how to make another bot, and asks before an action that may cost money", () => {
    for (const folder of [folderSection(facts), folderSection(facts, true)]) {
      expect(folder).toContain("such as slack-ada.env");
      expect(folder).toContain('pots bot new <name> --about "<what it is for>"');
      expect(folder).toContain('pots chat --bot <its id> -m "<text>"');
      expect(folder).not.toContain("A new folder with a bot.json is a new bot");
    }
    expect(folderSection(facts)).toContain('"file": "<app>-ada.env"');
    expect(workSection(facts)).toContain("Bots that share a screen wait for each other, so a screen per bot works best.");
    expect(workSection(facts)).toContain("Your actions need no approval, with one exception: before an action, make sure whether it may cost money; if it may, get the person's OK on what it costs, and do the work yourself up to the payment. There, stop: show them the amount and what it will be paid with, and pay only once they confirm.");
    expect(workSection(facts)).toContain("Looking something up, measuring or drafting needs no OK");
    expect(workSection(facts)).toContain("When you need them, ask once, first in your message, and go on with the rest.");
  });

  it("names the repository of the Pots that runs, and lets the bot fix Pots itself and send the fix after its person agrees", () => {
    const { repository } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { repository: { url: string } };
    const work = workSection(facts);
    expect(work).toContain(`- Pots is open source (${repository.url.replace(/^git\+/, "").replace(/\.git$/, "")}). When something goes wrong and the cause is in Pots itself`);
    expect(work).toContain("Then ask the person who runs Pots here whether to send the fix to Pots as a pull request");
    expect(work).toContain("Send it only after they agree.");
  });

  it("says how to run a command as administrator: sudo, or on Windows pots admin, and that programs there can be in the user's folder", () => {
    expect(workSection(facts)).toContain("sudo -n true tells you whether sudo works without a password");
    expect(workSection(facts)).not.toContain("pots admin");
    const windows = workSection({ ...facts, machine: { os: "Windows 10.0.26300 (x64)", hostname: "box", user: "ada", shell: "Git Bash" } });
    expect(windows).toContain("pots admin <command> runs a command as administrator without Windows' prompt, and pots admin --check tells whether that works here");
    expect(windows).toContain("Programs can be installed in the system's folders or in the user's own.");
    expect(windows).not.toContain("sudo -n true");
  });

  it("lists the page, desktop and form commands", () => {
    const work = workSection(facts);
    expect(work).toContain("pots page link <name> [--for <person address>]");
    expect(work).toContain("pots page unlink <link ID or URL> | list");
    expect(work).toContain("pots page secret --file <name>.env --keys A,B [--text <text>] [--for <person address>]");
    expect(work).toContain("pots page desktop --text <text> [--for <person address>] [--input password|code|text] [--area x,y,w,h] [--minutes 15]");
    expect(work).toContain("the desktop-page skill");
    expect(work).toContain("pots form add <name> <JSON, or -> | remove <name> | list");
  });
});

describe("the feishu-channel skill", () => {
  it("lists the same scopes, events and callback that register.mjs asks Feishu for", () => {
    const text = readFileSync(join(repo, "skills", "feishu-channel", "SKILL.md"), "utf8");
    const script = readFileSync(join(repo, "skills", "feishu-channel", "register.mjs"), "utf8");
    const list = (name: string) => [...new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(script)![1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
    const line = (label: string) => [...text.split("\n").find((each) => each.includes(`- ${label}`))!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
    expect(line("Scopes (tenant):")).toEqual(list("SCOPES"));
    expect(line("Events:")).toEqual(list("EVENTS"));
    expect(line("Callback:")).toEqual(list("CALLBACKS"));
  });
});
