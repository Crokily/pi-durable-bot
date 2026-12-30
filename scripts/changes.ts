import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { changedPaths, git, models, read, root } from "./checks.ts";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/changes.ts <base> | --all");
const all = base === "--all";
const changed = all ? new Set<string>() : changedPaths(base);
const RUN_BY_THIS_JOB = ["scripts/changes.ts", "scripts/docs.ts", "test/docs.test.ts"];

function pagesOnly(): boolean {
  const page = /^(?:LICENSE|(?:README(?:\.[\w-]+)?|CONTRIBUTING|SECURITY|CHANGELOG)\.md|docs\/(?:[^/]+\.md|media\/[^/]+\.(?:png|jpe?g|gif|webp|svg|mp4|webm|mov)))$/;
  if (![...changed].every((p) => page.test(p))) return false;
  const sources = git("ls-files", "-z", "src", "test", "scripts").split("\0").filter((p) => p && !RUN_BY_THIS_JOB.includes(p));
  return !sources.some((file) => {
    const text = read(file);
    const paths = text.replace(/["'`]\s*,\s*["'`]/g, "/");
    return [...changed].some((path) => {
      if (path.startsWith("docs/")) return paths.includes(path);
      return ['"', "'", "`"].some((q) => text.includes(`${q}${path}${q}`) || text.includes(`../${path}${q}`));
    });
  });
}

const LOCKFILE = "package-lock.json";
const MAC_PATH = /(?:^|[/._-])(?:mac|macos|imsg)(?:[/._-]|$)/;

function namesMacos(rev: string, paths: string[]): boolean {
  if (!paths.length) return false;
  const { status, stderr } = spawnSync("git", ["grep", "--quiet", "-I", "-w", "darwin", rev, "--", ...paths], { cwd: root, encoding: "utf8" });
  if (status !== 0 && status !== 1) throw new Error(`git grep failed: ${stderr}`);
  return status === 0;
}

function macos(): boolean {
  if (all) return true;
  const from = git("merge-base", base, "HEAD").trim();
  const files = [...changed].filter((path) => path !== LOCKFILE && !path.endsWith(".md"));
  return (
    files.some((path) => MAC_PATH.test(path)) ||
    namesMacos(from, files) ||
    namesMacos("HEAD", files) ||
    git("diff", "--name-only", "-Gdarwin", from, "HEAD", "--", LOCKFILE) !== ""
  );
}

const touched = (model: ReturnType<typeof models>[number]) =>
  all || changed.has(model.path) || [...model.configs.map((c) => `spec/${c}`), ...model.code].some((p) => changed.has(p));
const tla = models()
  .filter(touched)
  .flatMap((m) => m.configs);
const output = `tests=${all || !pagesOnly()}\nmacos=${macos()}\ntla=${JSON.stringify(tla)}\n`;
process.stdout.write(output);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
if (!all) process.exitCode = spawnSync(process.execPath, [join(root, "scripts/docs.ts"), base], { cwd: root, stdio: "inherit" }).status ?? 1;
