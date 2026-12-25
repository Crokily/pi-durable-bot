import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { withoutSentences } from "./support/related.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const TYPES_ONLY = ["src/core/wake.ts"];

const SELECT = `
const { createVitest } = await import("vitest/node");
const [files, options] = JSON.parse(process.argv[1]);
const vitest = await createVitest("test", { watch: false, ...options });
const selected = {};
for (const file of files) {
  vitest.config.related = [process.cwd().replaceAll("\\\\", "/") + "/" + file];
  selected[file] = (await vitest.getRelevantTestSpecifications()).map((test) => test.moduleId.split("/").at(-1));
}
process.stdout.write("\\n" + JSON.stringify(selected));
await vitest.close();
process.exit(0);
`;

function testsOf(files: string[], options: { changed?: string } = {}): Record<string, string[]> {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", SELECT, JSON.stringify([files, options])], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.trim().split("\n").at(-1)!) as Record<string, string[]>;
}

describe("the tests that a change runs", () => {
  const program = execFileSync("git", ["ls-files", "src", "kit"], { cwd: repo, encoding: "utf8" }).trim().split("\n");
  const others = ["skills/pages/SKILL.md", "skills/wechat-channel/login.mjs", "scripts/comments.ts"];
  let selected: Record<string, string[]>;
  beforeAll(() => {
    selected = testsOf([...program, ...others]);
  }, 240_000);

  it("are at least one for every file of the program", () => {
    expect(program.filter((file) => selected[file]!.length === 0)).toEqual(TYPES_ONLY);
  });

  it("are the ones that start pots for a file that only the running program loads", () => {
    for (const file of ["src/bot/bot.ts", "src/main.ts", "src/cli/trace.ts", "kit/desktop/desktop.js"]) {
      expect(selected[file], file).toEqual(expect.arrayContaining(["typing.test.ts", "gateway.behavior.test.ts", "terminal.test.ts"]));
    }
  });

  it("are a channel's own and those whose bot has the channel", () => {
    expect(selected["src/channels/feishu/comments.ts"]!.sort()).toEqual(["connection.behavior.test.ts", "feishu-comments.behavior.test.ts", "feishu.test.ts", "silent-path.test.ts"]);
  });

  it("are the ones that read a skill or run a script", () => {
    expect(selected["skills/pages/SKILL.md"]!.sort()).toEqual(["pages.test.ts", "skills.test.ts"]);
    expect(selected["skills/wechat-channel/login.mjs"]!.sort()).toEqual(["skills.test.ts", "wechat.test.ts"]);
    expect(selected["scripts/comments.ts"]).toEqual(["comments.test.ts"]);
  });
});

describe("a sentence of the prompt", () => {
  const PROMPT = ["src/bot/prompt.ts", "src/bot/model-notes.ts"];
  const editedHere = execFileSync("git", ["diff", "--name-only", "HEAD", "--", ...PROMPT], { cwd: repo, encoding: "utf8" }) !== "";

  it.skipIf(editedHere)("runs the tests that import the prompt, and none that start pots", { timeout: 240_000 }, () => {
    for (const tests of Object.values(testsOf(PROMPT, { changed: "HEAD" }))) {
      expect(tests).toContain("model-notes.test.ts");
      expect(tests).not.toContain("typing.test.ts");
      expect(tests.length).toBeLessThan(20);
    }
  });
});

describe("the prompt's code", () => {
  const prompt = (sentence: string, code = "facts.name") => `export const who = (facts) => facts.kind === "dm" ? \`You are \${${code}}. ${sentence}\` : "Say who you are.";`;

  it("is the same when only a sentence changes", () => {
    expect(withoutSentences(prompt("People read your messages in a chat app."))).toBe(withoutSentences(prompt("Say first what they need.")));
  });

  it("is another when what it puts in a sentence or compares changes", () => {
    const before = withoutSentences(prompt("Say first what they need."));
    expect(withoutSentences(prompt("Say first what they need.", "facts.id"))).not.toBe(before);
    expect(withoutSentences(prompt("Say first what they need.").replace('"dm"', '"channel"'))).not.toBe(before);
  });
});
