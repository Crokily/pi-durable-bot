import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { changedPaths, git, models, read, root } from "./checks.ts";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/changes.ts <base> | --main | --all");
const whole = new Map([
  ["--main", "--main, after a merge: every test on the three systems, which shows what a pull request's choice missed, and no model: each is as its pull request checked it"],
  ["--all", "--all, a run by hand with mode=full: every test on the three systems, and every model"],
]).get(base);
const changed = whole ? [] : [...changedPaths(base)];
const from = whole ? "" : git("merge-base", base, "HEAD").trim();
const RUN_BY_THIS_JOB = ["scripts/changes.ts", "scripts/docs.ts", "test/changes.test.ts", "test/docs.test.ts"];
const PAGE = /^(?:LICENSE|(?:README(?:\.[\w-]+)?|CONTRIBUTING|SECURITY|CHANGELOG)\.md|docs\/(?:[^/]+\.md|media\/[^/]+\.(?:png|jpe?g|gif|webp|svg|mp4|webm|mov)))$/;
const SKILL_READERS = ["test/skills.test.ts", "test/pages.test.ts"];
const LOCKFILE = "package-lock.json";
const MAC_PATH = /(?:^|[/._-])(?:mac|macos|imsg)(?:[/._-]|$)/;

interface Decision {
  value: string;
  why: string[];
}

function readerOf(page: string): string | undefined {
  const sources = git("ls-files", "-z", "src", "test", "scripts").split("\0").filter((p) => p && !RUN_BY_THIS_JOB.includes(p));
  return sources.find((file) => {
    const text = read(file);
    if (page.startsWith("docs/")) return text.replace(/["'`]\s*,\s*["'`]/g, "/").includes(page);
    return ['"', "'", "`"].some((q) => text.includes(`${q}${page}${q}`) || text.includes(`../${page}${q}`));
  });
}

function relatedTests(): string[] {
  const vitest = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "list", "--filesOnly", "--json", "--changed", from], { cwd: root, encoding: "utf8" });
  if (vitest.status !== 0) throw new Error(`vitest list failed: ${vitest.stderr}`);
  return (JSON.parse(vitest.stdout) as { file: string }[]).map(({ file }) => relative(root, file).split(sep).join("/"));
}

function tests(): Decision {
  if (whole) return { value: "all", why: [whole] };
  const code = changed.find((path) => !PAGE.test(path));
  const readPage = code ? undefined : changed.map((page) => ({ page, reader: readerOf(page) })).find(({ reader }) => reader);
  const cause = code ?? (readPage && `${readPage.page}, which ${readPage.reader} reads,`);
  if (!cause) return { value: "none", why: [changed.length ? `only documentation and media that no code reads: ${changed.join(", ")}` : "nothing changed"] };
  const related = relatedTests();
  const skills = changed.filter((path) => /^(?:skills|pi-package)\//.test(path));
  const files = [...new Set([...related, ...(skills.length ? SKILL_READERS : [])])];
  if (!files.length) return { value: "all", why: [`${cause} changed, and no test imports what changed`] };
  const changedTests = related.filter((file) => changed.includes(file));
  const importers = related.length - changedTests.length;
  return {
    value: files.join(" "),
    why: [
      ...(changedTests.length ? [`${changedTests.join(", ")} changed`] : []),
      ...(importers ? [`${importers} ${importers === 1 ? "imports" : "import"} what changed: vitest list --changed ${from.slice(0, 12)}`] : []),
      ...(skills.length ? [`${SKILL_READERS.join(" and ")} read ${skills[0]}${skills.length > 1 ? ` and ${skills.length - 1} more` : ""}`] : []),
    ],
  };
}

function namingDarwin(rev: string, paths: string[]): string[] {
  if (!paths.length) return [];
  const grep = spawnSync("git", ["grep", "-l", "-I", "-w", "darwin", rev, "--", ...paths], { cwd: root, encoding: "utf8" });
  if (grep.status !== 0 && grep.status !== 1) throw new Error(`git grep failed: ${grep.stderr}`);
  return grep.stdout.split("\n").filter(Boolean).map((line) => line.slice(rev.length + 1));
}

function macos(): Decision {
  if (whole) return { value: "true", why: [whole] };
  const files = changed.filter((path) => path !== LOCKFILE && !path.endsWith(".md"));
  const why = [
    ...files.filter((path) => MAC_PATH.test(path)).map((path) => `${path}: mac, macos or imsg is a word of its path`),
    ...[...new Set([...namingDarwin(from, files), ...namingDarwin("HEAD", files)])].map((path) => `${path} names darwin, before or after the change`),
    ...(git("diff", "--name-only", "-Gdarwin", from, "HEAD", "--", LOCKFILE) ? [`${LOCKFILE}: a changed line names darwin`] : []),
  ];
  if (why.length) return { value: "true", why };
  return { value: "false", why: ["no changed file but Markdown has mac, macos or imsg as a word of its path or names darwin, and no changed line of package-lock.json names darwin"] };
}

function tla(): Decision {
  const touched = models().flatMap((model) => {
    if (base === "--all") return [{ model, cause: "" }];
    const cause = [model.path, ...model.configs.map((c) => `spec/${c}`), ...model.code].find((p) => changed.includes(p));
    return cause ? [{ model, cause }] : [];
  });
  return {
    value: JSON.stringify(touched.flatMap(({ model }) => model.configs)),
    why:
      whole ? [whole]
      : touched.length ? touched.map(({ model, cause }) => (cause === model.path || cause.endsWith(".cfg") ? `${cause} changed` : `${model.path} names ${cause}, which changed`))
      : ["no model, configuration of one or file a model names changed"],
  };
}

const decisions = { tests: tests(), macos: macos(), tla: tla() };
const output = Object.entries(decisions)
  .map(([name, { value }]) => `${name}=${value}\n`)
  .join("");
for (const [name, { value, why }] of Object.entries(decisions)) process.stdout.write(`${name}=${value}\n${why.map((line) => `  ${line}\n`).join("")}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
if (!whole) process.exitCode = spawnSync(process.execPath, [join(root, "scripts/docs.ts"), base], { cwd: root, stdio: "inherit" }).status ?? 1;
