import { appendFileSync } from "node:fs";
import { type Report, vitest } from "./test-cases.ts";

const { FILE: file, NAME: pattern = "", TIMES, GITHUB_STEP_SUMMARY } = process.env;
const times = Number(TIMES);
if (!file || !Number.isSafeInteger(times) || times < 1) throw new Error("Set FILE to a test file and TIMES to a positive integer.");
try {
  new RegExp(pattern);
} catch (error) {
  throw new Error(`NAME is a regular expression, as vitest -t takes it: ${(error as Error).message}`);
}
const failures = new Map<string, number>();
let failed = 0;
let empty = 0;
for (let i = 1; i <= times; i++) {
  let report: Report;
  try {
    report = vitest(process.cwd(), { file, pattern });
  } catch (error) {
    report = { cases: [], files: {}, errors: [(error as Error).message] };
  }
  const { cases, files, errors } = report;
  // Each error of a failed test, and each error outside a test: a file that did not load, a hook, an unhandled error,
  // the teardown, a test process that ended without a report.
  const problems = [
    ...Object.entries(files).flatMap(([f, list]) => list.map((e) => `${f}: ${e}`)),
    ...cases.filter((t) => t.state === "failed").flatMap((t) => (t.errors.length ? t.errors : ["failed"]).map((e) => `${t.names.join(" > ")}: ${e}`)),
    ...errors,
  ];
  if (problems.length) {
    failed++;
    console.log(`run ${i}: failed\n${problems.map((p) => `  ${p}`).join("\n")}`);
    for (const p of new Set(problems)) failures.set(p, (failures.get(p) ?? 0) + 1);
  } else if (cases.some((t) => t.state === "passed")) console.log(`run ${i}: passed`);
  else {
    empty++;
    console.log(`run ${i}: no test ran`);
  }
}

const ran = times - empty;
const summary = [`## ${file} on ${process.platform}: ${ran ? `${failed} of ${ran} runs failed` : `no test ran in ${times} runs`}`];
if (empty) summary.push(`No test ran, and nothing failed, in ${empty} runs. Check the path, the name filter and the system.`);
if (ran) summary.push(failed === 0 ? "Not reproduced." : failed === ran ? "Fails every time." : "Fails sometimes.");
for (const [failure, count] of failures) summary.push(`- ${count} × ${failure}`);
console.log(summary.join("\n"));
if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary.join("\n") + "\n");
