import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WAIT_MS } from "./support/limits.ts";

const CLI = fileURLToPath(new URL("../scripts/docs.ts", import.meta.url));
const ENGLISH = "# Pots\n\nA bot in your chat app.\n\n## Channels\n\nSlack and email work today.\n\n```sh\nnpm install\n```\n";
const CHINESE = '# Pots\n\n聊天软件里的 bot。\n\n<a id="channels"></a>\n\n## 聊天软件\n\n现在能用 Slack 和邮件。\n\n```sh\nnpm install\n```\n';
const PORTUGUESE = "# Pots\n\nUm bot no seu app de conversa.\n\n## Canais\n\nSlack e e-mail funcionam hoje.\n\n```sh\nnpm install\n```\n";
const CHANGELOG = "# Changelog\n\n## 0.9.12 (2026-12-23)\n\n### Added\n- `pots update`.\n";
const DEVELOPMENT = "# Development\n\n`scripts/changes.ts` says which jobs run.\n";
const BEFORE = {
  "README.md": ENGLISH,
  "README.zh-CN.md": CHINESE,
  "README.pt-BR.md": PORTUGUESE,
  "CHANGELOG.md": CHANGELOG,
  "package.json": '{ "version": "0.9.12" }\n',
  "docs/development.md": DEVELOPMENT,
  "scripts/changes.ts": "export {};\n",
  ".github/workflows/release.yml": "name: Release\n",
};

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function write(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "pots-docs-"));
  folders.push(root);
  return root;
}

function branch(files: Record<string, string> = {}): string {
  const root = folder();
  git(root, "init", "-q", "-b", "main");
  write(root, BEFORE);
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "before");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  write(root, files);
  return root;
}

function check(root: string, ...args: string[]): { status: number | null; out: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: WAIT_MS });
  return { status, out: stdout + stderr };
}

const english = (from: string, to: string) => ENGLISH.replace(from, to);
const chinese = (from: string, to: string) => CHINESE.replace(from, to);
const portuguese = (from: string, to: string) => PORTUGUESE.replace(from, to);

describe("the README in its languages", () => {
  const more = english("Slack and email work today.", "Slack, email and Discord work today.");
  const moreInChinese = chinese("Slack 和邮件", "Slack、邮件和 Discord");
  const moreInPortuguese = portuguese("Slack e e-mail", "Slack, e-mail e Discord");

  it("fails a change of README.md that a translation does not follow, with both lines and what to do", () => {
    const { status, out } = check(branch({ "README.md": more }));
    expect(status).toBe(1);
    expect(out).toContain("README.zh-CN.md:9 is as it was, and README.md:7 changed: say there what it says now: Slack, email and Discord work today.");
    expect(out).toContain("README.pt-BR.md:7 is as it was, and README.md:7 changed");
    expect(out).toContain("Translate each change of README.md in the same pull request.");
  });

  it("names only the translation that stayed behind, also when the change is committed", () => {
    const root = branch({ "README.md": more, "README.zh-CN.md": moreInChinese });
    git(root, "commit", "-q", "-a", "-m", "Discord");
    const { status, out } = check(root);
    expect(status).toBe(1);
    expect(out).toContain("README.pt-BR.md:7 is as it was");
    expect(out).not.toContain("README.zh-CN.md:9");
  });

  it("passes when both follow, and when nothing changed", () => {
    expect(check(branch({ "README.md": more, "README.zh-CN.md": moreInChinese, "README.pt-BR.md": moreInPortuguese }))).toEqual({ status: 0, out: "" });
    expect(check(branch())).toEqual({ status: 0, out: "" });
  });

  it("fails a line that is only in README.md, or only in a translation, and names the heading it is under", () => {
    const meet = english("today.\n", "today.\n\nA bot takes part in calls.\n");
    const { status, out } = check(branch({ "README.md": meet, "README.zh-CN.md": chinese("邮件。\n", "邮件。\n\nbot 也能参加会议。\n") }));
    expect(status).toBe(1);
    expect(out).toContain('README.pt-BR.md:5 "## Canais" has 5 lines with text, and README.md:5 "## Channels" has 6: bring over what is new');
    expect(out).not.toContain("README.zh-CN.md:");
    expect(check(branch({ "README.zh-CN.md": chinese("邮件。\n", "邮件。\n\n很快就有更多。\n") })).status).toBe(1);
  });

  it("fails a heading that a translation does not have", () => {
    const { status, out } = check(branch({ "README.md": `${ENGLISH}\n### Calls\n\nIn Google Meet.\n`, "README.pt-BR.md": `${PORTUGUESE}\n### Chamadas\n\nNo Google Meet.\n` }));
    expect(status).toBe(1);
    expect(out).toContain('The headings part at README.zh-CN.md and README.md:13 "### Calls"');
    expect(out).not.toContain("README.pt-BR.md:");
  });

  it("does not take a space or a comment for a translation", () => {
    const { status, out } = check(branch({ "README.md": more, "README.zh-CN.md": moreInChinese, "README.pt-BR.md": portuguese("funcionam hoje.", "funcionam  hoje. <!-- in step -->") }));
    expect(status).toBe(1);
    expect(out).toContain("README.pt-BR.md:7 is as it was, and README.md:7 changed");
  });

  it("takes the same command in a code block for all languages", () => {
    const command = (text: string) => text.replace("npm install", "npm install -g pi-durable-bot");
    expect(check(branch({ "README.md": command(ENGLISH), "README.zh-CN.md": command(CHINESE), "README.pt-BR.md": command(PORTUGUESE) })).status).toBe(0);
    expect(check(branch({ "README.md": command(ENGLISH), "README.zh-CN.md": command(CHINESE) })).out).toContain("README.pt-BR.md:10 is as it was");
  });

  it("lets better English alone pass once a person approved it in a commit message, but no missing line", () => {
    const better = english("work today", "already work");
    const committed = (message: string, files: Record<string, string>) => {
      const root = branch(files);
      git(root, "commit", "-q", "-a", "-m", `Better English\n\n${message}`);
      return check(root).status;
    };
    expect(committed("Translations-unchanged, approved by Colin: the same said shorter", { "README.md": better })).toBe(0);
    expect(committed("Translations-unchanged: the same said shorter", { "README.md": better })).toBe(1);
    expect(committed("Translations-unchanged, approved by Colin:", { "README.md": better })).toBe(1);
    expect(committed("Translations-unchanged, approved by Colin: the same said shorter", { "README.md": `${better}\nMore.\n` })).toBe(1);
  });

  it("compares with the commit it is given, checks only the lines' number in a shallow clone, and says so", () => {
    const root = branch({ "README.md": more });
    git(root, "commit", "-q", "-a", "-m", "Discord");
    const shallow = folder();
    git(shallow, "clone", "-q", "--depth", "1", pathToFileURL(root).href, ".");
    const { status, out } = check(shallow);
    expect({ status, out }).toEqual({ status: 0, out: expect.stringContaining("This clone has no history to compare the documents with. CI's job `changes` compares them.") });
    git(shallow, "fetch", "-q", "--unshallow");
    expect(check(shallow, "HEAD^1").status).toBe(1);
    write(shallow, { "README.md": `${more}\nMore.\n` });
    expect(check(shallow).status).toBe(1);
  });

  it("fails when it has nothing to compare with, and says how to get it", () => {
    const root = branch();
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    const { status, out } = check(root);
    expect(status).toBe(1);
    expect(out).toContain("There is no origin/main to compare the documents with. Run `git fetch origin main`");
  });
});

describe("an entry in CHANGELOG.md", () => {
  const unreleased = CHANGELOG.replace("## 0.9.12", "## Unreleased\n\n### Changed\n- A calmer bot.\n\n## 0.9.12");
  const nextVersion = unreleased.replace("Unreleased", "0.9.13 (2026-12-30)");

  it("fails under any heading, committed or not, and says who writes it and how to take it out", () => {
    for (const changelog of [unreleased, nextVersion, CHANGELOG.replace("`pots update`.", "`pots update`, and a calmer bot.")]) {
      const root = branch({ "CHANGELOG.md": changelog });
      const { status, out } = check(root);
      expect(status).toBe(1);
      expect(out).toContain("CHANGELOG.md changed, and the version in package.json did not.");
      expect(out).toContain("Only a release changes CHANGELOG.md, with the version");
      git(root, "commit", "-q", "-a", "-m", "A calmer bot");
      expect(check(root).status).toBe(1);
      execFileSync("git", /git (checkout \w+ -- CHANGELOG\.md)/.exec(out)![1]!.split(" "), { cwd: root, stdio: "ignore" });
      expect(check(root)).toEqual({ status: 0, out: "" });
    }
  });

  it("passes in a release, which changes the version too", () => {
    expect(check(branch({ "CHANGELOG.md": nextVersion, "package.json": '{ "version": "0.9.13" }\n' }))).toEqual({ status: 0, out: "" });
    expect(check(branch({ "CHANGELOG.md": nextVersion, "package.json": '{ "version": "0.9.12", "type": "module" }\n' })).status).toBe(1);
  });
});

describe("a script or workflow in the docs for contributors", () => {
  it("fails a new line that names one outside a command, with the line and what to do", () => {
    const { status, out } = check(branch({ "docs/development.md": `${DEVELOPMENT}\nIt also waits for them on macOS when it changes a file that \`scripts/changes.ts\` takes for Mac code.\n` }));
    expect(status).toBe(1);
    expect(out).toContain("docs/development.md:5 names scripts/changes.ts: It also waits for them on macOS");
    expect(out).toContain("Make it print the decision and the reason, and give here only the command");
    expect(check(branch({ "AGENTS.md": "# Rules\n\nThe tag starts `release.yml`, which checks the commit.\n" })).out).toContain("AGENTS.md:3 names release.yml");
    expect(check(branch({ "CONTRIBUTING.md": "# Contributing\n\n[The release](.github/workflows/release.yml) checks the commit.\n" })).out).toContain("CONTRIBUTING.md:3 names .github/workflows/release.yml");
  });

  it("passes the command in a span or a block, and a line that was there before", () => {
    const command = `${DEVELOPMENT}\nRun \`node scripts/changes.ts origin/main\` to see why.\n\n\`\`\`sh\nscripts/changes.ts\n\`\`\`\n`;
    expect(check(branch({ "docs/development.md": command }))).toEqual({ status: 0, out: "" });
    expect(check(branch({ "docs/development.md": `${DEVELOPMENT}\nA new line.\n` }))).toEqual({ status: 0, out: "" });
  });
});
