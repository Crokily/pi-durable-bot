// node scripts/fails-on-base.ts origin/main [report.md]
// How each test case this change adds does on the code before the change: evidence for the reviewer, not a gate. It
// fails only when it cannot make the report.
import { execSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { git, root } from "./checks.ts";
import { type Case, type Report, vitest } from "./test-cases.ts";

const [base, out] = process.argv.slice(2);
if (!base) throw new Error("usage: node scripts/fails-on-base.ts <base> [report.md]");
const id = (test: Pick<Case, "file" | "names">) => JSON.stringify([test.file, ...test.names]);
const title = (test: Pick<Case, "file" | "names">) => `\`${[test.file, ...test.names].join(" > ")}\``;
const plural = (n: number) => `${n} ${n === 1 ? "case" : "cases"}`;
// Collected: not skipped by it.skip, it.todo or it.runIf on another system. Run: also not skipped by itself, unless an
// error around it kept it from running.
const runs = (test: Case) => test.state !== "skipped";
const ran = (test: Case) => runs(test) || test.errors.length + test.around.length > 0;

function byId(cases: Case[]) {
  const tests = new Map<string, Case[]>();
  for (const test of cases) tests.set(id(test), [...(tests.get(id(test)) ?? []), test]);
  return tests;
}

// The results of the cases of one name, which run together.
function told(cases: Case[]): string {
  const states = new Map<string, number>();
  for (const { state, errors, around } of cases) {
    const [first] = [...errors, ...around];
    const what =
      state === "failed" ? `failed: ${first ?? "no error given"}`
      : state === "passed" ? (first ? `passed, then ${first}` : "passed")
      : first ? `no result: ${first}`
      : state === "skipped" ? `skipped on ${process.platform}`
      : `no result (${state})`;
    states.set(what, (states.get(what) ?? 0) + 1);
  }
  return cases.length === 1 ? [...states.keys()][0] : [...states].map(([what, n]) => `${n} ${what}`).join("; ");
}

// The files that make a test run as it does: those in test/ and Vitest's configuration.
const config = /^vite(st)?\.config\.[cm]?[jt]s$/;
const harness = (dir: string) => [
  ...readdirSync(dir).filter((f) => config.test(f)),
  ...(existsSync(join(dir, "test")) ? readdirSync(join(dir, "test"), { recursive: true, withFileTypes: true }) : [])
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/")),
];
const content = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path)) : undefined);
// What npm ci installs: the lock file without the package's own version.
function dependencies(dir: string) {
  const lock = JSON.parse(content(dir, "package-lock.json")?.toString() ?? "{}");
  delete lock.version;
  delete lock.packages?.[""]?.version;
  return JSON.stringify(lock);
}

const collected = vitest(root, "collect");
const broken = [...collected.errors, ...Object.entries(collected.files).flatMap(([f, errors]) => errors.map((e) => `${f}: ${e}`))];
if (broken.length) throw new Error(`Cannot list the tests here:\n${broken.join("\n")}`);
const head = byId(collected.cases);
const old = mkdtempSync(join(tmpdir(), "fails-on-base-"));
const lines = ["## New tests on the old code", ""];
const notes = [
  `- The cases are collected on ${process.platform}. One defined only on another system, such as inside \`if (process.platform …)\`, is not listed.`,
  "- A case is new by its file, suites and title: a renamed file or suite makes its cases new here.",
];
try {
  const mergeBase = git("merge-base", base, "HEAD").trim();
  git("worktree", "add", "--quiet", "--detach", old, mergeBase);
  // The old code with its own dependencies.
  if (dependencies(root) === dependencies(old)) symlinkSync(join(root, "node_modules"), join(old, "node_modules"), "junction");
  else {
    console.log(`package-lock.json changed: installing the old one in ${old}.`);
    execSync("npm ci --ignore-scripts --no-audit --no-fund", { cwd: old, stdio: "inherit" });
    notes.push("- package-lock.json changed: the old code ran with its own dependencies.");
  }
  const script = join(old, ".fails-on-base-cases.ts");
  copyFileSync(join(root, "scripts", "test-cases.ts"), script);
  const before = vitest(old, "collect", script);
  if (before.errors.length) throw new Error(`Cannot list the old tests on the old code:\n${before.errors.join("\n")}`);
  const was = byId(before.cases);

  // A case that skips itself while it runs (context.skip()) is collected as one that runs. In the test files this
  // change changes, run the old tests on the old code first, to see which ones did.
  const changed = (path: string) => {
    const [now, then] = [content(root, path), content(old, path)];
    return !now || !then || !now.equals(then);
  };
  const tests = new Set([...collected.cases, ...before.cases].map((t) => t.file).concat(Object.keys(before.files)));
  const helpers = [...new Set([...harness(root), ...harness(old)])].filter((f) => !tests.has(f) && changed(f));
  if (helpers.length) {
    const named = helpers.slice(0, 3).map((f) => `\`${f}\``).join(", ") + (helpers.length > 3 ? ` and ${helpers.length - 3} more` : "");
    notes.push(`- A case that skips itself while it runs is seen only in a test file this change changes: a change to ${named} that ends such a skip is not seen here.`);
  }
  const both = [...head.values()].filter((cases) => changed(cases[0].file) && cases.some(runs) && was.get(id(cases[0]))?.some(runs));
  const ranBefore = new Map<string, Case[]>();
  if (both.length) {
    console.log(`Running ${plural(both.flatMap(([t]) => was.get(id(t)) ?? []).length)} with the old tests on ${mergeBase}.`);
    const run = vitest(old, { only: both.map(([t]) => t) }, script);
    for (const [key, cases] of byId(run.cases)) ranBefore.set(key, cases);
    notes.push(...run.errors.map((e) => `- With the old tests on the old code, ${e}. A case that skipped itself there may be missing here.`));
  }

  // New: more cases of a name than the old tests have, or more that run (it.skip removed, skip() taken out).
  const groups = [...head.values()].flatMap((cases) => {
    const o = was.get(id(cases[0])) ?? [];
    const listed = Math.max(cases.length - o.length, cases.filter(runs).length - o.filter(runs).length, 0);
    const ranThere = ranBefore.get(id(cases[0]))?.filter(ran).length ?? o.filter(runs).length;
    const maybe = Math.max(listed, cases.filter(runs).length - ranThere);
    return maybe ? [{ cases, listed, maybe, ranThere }] : [];
  });
  let run: Report | undefined;
  if (groups.length) {
    // This change's tests and test helpers, as they are here, committed or not, on the old code.
    for (const path of harness(old).filter((f) => config.test(f))) rmSync(join(old, path));
    rmSync(join(old, "test"), { recursive: true, force: true });
    const outside = groups.map(({ cases: [t] }) => t.file).filter((f) => !f.startsWith("test/"));
    for (const path of new Set(["test", ...harness(root).filter((f) => config.test(f)), ...outside])) {
      if (existsSync(join(root, path))) cpSync(join(root, path), join(old, path), { recursive: true });
    }
    console.log(`Running ${plural(groups.flatMap((g) => g.cases).length)} on ${mergeBase}.`);
    run = vitest(old, { only: groups.map(({ cases: [t] }) => t) }, script);
  }
  const results = byId(run?.cases ?? []);
  const failed: string[] = [];
  const other: string[] = [];
  const unloaded = new Map<string, number>();
  let total = 0;
  let failing = 0;
  for (const { cases, listed, maybe, ranThere } of groups) {
    const [test] = cases;
    const got = results.get(id(test));
    // A case that skipped itself on the old code is new only when this change's tests run it there. Without a result
    // there, as when the file did not load, it is not shown to skip itself: it counts as new.
    const added = got ? Math.max(listed, Math.min(maybe, got.filter(ran).length - ranThere)) : maybe;
    if (maybe > added) {
      const [them, it] = maybe - added === 1 ? ["a case of this name skips itself", "it"] : [`${maybe - added} cases of this name skip themselves`, "them"];
      notes.push(`- ${title(test)}: ${them} while running on the old code, with the old tests and with this change's: whether this change makes ${it} run is not shown here.`);
    }
    if (!added) continue;
    total += added;
    if (!got && run?.files[test.file]?.length) {
      unloaded.set(test.file, (unloaded.get(test.file) ?? 0) + added);
      continue;
    }
    const what = got ? told(got) : `no result${run?.errors.length ? `: ${run.errors[0]}` : ""}`;
    const name =
      cases.length === 1 ? title(test)
      : added === cases.length ? `${title(test)}, ${cases.length} cases with this name, which ran together`
      : `${title(test)}, ${added} new of ${cases.length} cases with this name, which ran together, so the new ones' results are not told apart`;
    const defined = got && got.length !== cases.length ? `; ${plural(got.length)} of this name ran on the old code` : "";
    const all = got?.length === cases.length && got.every((c) => c.state === "failed");
    if (all) failing += added;
    (all ? failed : other).push(`- ${name}: ${what}${defined}`);
  }
  for (const [file, count] of unloaded) other.push(`- \`${file}\`, ${plural(count)}: no result: ${run?.files[file][0]}`);
  if (!total) lines.push("No new tests.");
  else {
    lines.push(
      `${plural(total)}, collected on ${process.platform}, ran on ${mergeBase.slice(0, 12)} with this change's tests and test helpers.`,
      "",
      `### Not shown to fail on the old code (${total - failing}): the reviewer accounts for each`,
      ...(other.length ? other : ["None."]),
      "",
      `### Failed on the old code (${failing})`,
      ...(failed.length ? failed : ["None."]),
    );
  }
  notes.push(...(run?.errors ?? []).map((e) => `- On the old code, ${e}`));
  for (const [file, [e]] of Object.entries(before.files).filter(([, errors]) => errors.length)) {
    notes.push(`- \`${file}\` with its own tests did not load on the old code (${e}): its cases count as new.`);
  }
  lines.push("", "### Notes", ...notes);
} finally {
  git("worktree", "remove", "--force", old);
  rmSync(old, { recursive: true, force: true });
}
const report = lines.join("\n") + "\n";
console.log(report);
if (out) writeFileSync(out, report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
