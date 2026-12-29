import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const repo = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "pots-bundle-"));
const dist = join(work, "dist");
const env = { ...process.env, POTS_HOME: join(work, "home"), PI_CODING_AGENT_DIR: join(work, "pi") };
const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string };

function node(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd: repo, env, encoding: "utf8" });
  return { status, stdout, stderr };
}

beforeAll(() => {
  cpSync(join(repo, "package.json"), join(work, "package.json"));
  symlinkSync(join(repo, "node_modules"), join(work, "node_modules"), "junction");
  for (const [script, ...args] of [
    [join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json", "--outDir", dist],
    [join(repo, "scripts", "bundle.ts"), dist],
  ]) {
    const { status, stdout, stderr } = node(script!, ...args);
    if (status !== 0) throw new Error(`${script} failed: ${stdout}${stderr}`);
  }
  writeFileSync(
    join(work, "count.mjs"),
    `import { registerHooks } from "node:module";
import { writeSync } from "node:fs";
let files = 0;
registerHooks({ load: (url, context, next) => (url.startsWith("file:") && files++, next(url, context)) });
process.on("exit", () => writeSync(2, \`loaded \${files} files\`));`,
  );
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

it.each([
  [["send", "--help"], "Send a message."],
  [["status"], "gateway: not running"],
  [["bot", "list"], ""],
  [["wake", "--list"], ""],
  [["trace", "--help"], "USAGE"],
])("the packed pots reads a few files for pots %j", (command, says) => {
  const { stdout, stderr } = node("--import", pathToFileURL(join(work, "count.mjs")).href, join(dist, "cli", "pots.js"), ...command);
  expect(stdout).toContain(says);
  expect(Number(/loaded (\d+) files$/.exec(stderr)?.[1])).toBeLessThan(40);
});

it("the packed pots knows its version, and signs in and sets up MCP servers through pi's own files", () => {
  const pots = (...args: string[]) => node(join(dist, "cli", "pots.js"), ...args);
  expect(pots("--version")).toEqual({ status: 0, stdout: `pots v${version}\n`, stderr: "" });
  expect(pots("mcp", "add", "here", "--", "node").stdout).toContain('Added global MCP server "here"');
  expect(pots("login", "--list")).toMatchObject({ status: 0, stderr: "" });
});

it("the bundle carries the licenses of the code in it, and of the runtime that rolldown adds", () => {
  const licenses = readFileSync(join(dist, "cli", "LICENSES.txt"), "utf8");
  for (const holder of ["Effectful Technologies Inc", "Vercel, Inc.", "VoidZero Inc.", "Evan Wallace"]) expect(licenses).toContain(holder);
});
