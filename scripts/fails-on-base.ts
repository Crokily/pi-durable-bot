// node scripts/fails-on-base.ts origin/main [report.md]
// How each test case this change adds does on the code before the change: evidence for the reviewer, not a gate. It
// fails only when it cannot make the report.
import { appendFileSync, cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, root } from "./checks.ts";
import { type Case, type Report, vitest } from "./test-cases.ts";

const [base, out] = process.argv.slice(2);
if (!base) throw new Error("usage: node scripts/fails-on-base.ts <base> [report.md]");
const id = (test: Pick<Case, "file" | "names">) => JSON.stringify([test.file, ...test.names]);
const title = (test: Pick<Case, "file" | "names">) => `\`${[test.file, ...test.names].join(" > ")}\``;
const plural = (n: number) => `${n} ${n === 1 ? "case" : "cases"}`;

function byId(cases: Case[]) {
  const tests = new Map<string, Case[]>();
  for (const test of cases) tests.set(id(test), [...(tests.get(id(test)) ?? []), test]);
  return tests;
}

// What one new case did on the old code. Cases with the same name ran together, so they are told together.
function result(cases: Case[]): string {
  const states = cases.map(({ state, errors: [first] }) => {
    if (state === "failed") return `failed: ${first ?? "no error given"}`;
    if (state === "passed") return first ? `passed, then ${first}` : "passed";
    if (first) return `no result: ${first}`;
    return state === "skipped" ? `skipped on ${process.platform}` : `no result (${state})`;
  });
  return [...new Set(states)].join("; ");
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
  symlinkSync(join(root, "node_modules"), join(old, "node_modules"), "junction");
  const before = vitest(old, "collect");
  const was = byId(before.cases);
  const runs = (cases: Case[] | undefined) => cases?.some((c) => c.state !== "skipped");
  // New: a case the old tests do not have, or had only skipped (it.skip, it.todo, it.runIf on another system).
  const added = [...head.values()].filter((cases) => !was.has(id(cases[0])) || (!runs(was.get(id(cases[0]))) && runs(cases)));
  if (!added.length) lines.push("No new tests.");
  else {
    // This change's tests and test helpers, as they are here, committed or not, on the old code.
    rmSync(join(old, "test"), { recursive: true, force: true });
    for (const path of new Set(["test", ...added.map(([t]) => t.file).filter((f) => !f.startsWith("test/"))])) {
      cpSync(join(root, path), join(old, path), { recursive: true });
    }
    console.log(`Running ${plural(added.length)} on ${mergeBase}.`);
    const run: Report = vitest(old, { added: added.map(([t]) => t) });
    const results = byId(run.cases);
    const failed: string[] = [];
    const other: string[] = [];
    const unloaded = new Map<string, number>();
    for (const [test, ...same] of added) {
      const cases = results.get(id(test));
      if (!cases && run.files[test.file]?.length) {
        unloaded.set(test.file, (unloaded.get(test.file) ?? 0) + 1);
        continue;
      }
      const what = cases ? result(cases) : `no result${run.errors.length ? `: ${run.errors[0]}` : ""}`;
      const together = same.length ? ` (${same.length + 1} cases have this name and ran together)` : "";
      (cases?.every((c) => c.state === "failed") ? failed : other).push(`- ${title(test)}: ${what}${together}`);
    }
    for (const [file, count] of unloaded) other.push(`- \`${file}\`, ${plural(count)}: no result: the file did not load: ${run.files[file][0]}`);
    lines.push(
      `${plural(added.length)}, collected on ${process.platform}, ran on ${mergeBase.slice(0, 12)} with this change's tests and test helpers.`,
      "",
      `### Did not fail on the old code (${added.length - failed.length}): the reviewer accounts for each`,
      ...(other.length ? other : ["None."]),
      "",
      `### Failed on the old code (${failed.length})`,
      ...(failed.length ? failed : ["None."]),
    );
    notes.push(...run.errors.map((e) => `- On the old code, ${e}`));
  }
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
