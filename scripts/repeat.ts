import { appendFileSync } from "node:fs";
import { vitest } from "./test-cases.ts";

const { FILE: file, NAME: pattern = "", TIMES, GITHUB_STEP_SUMMARY } = process.env;
const times = Number(TIMES);
if (!file || !Number.isSafeInteger(times) || times < 1) throw new Error("Set FILE to a test file and TIMES to a positive integer.");
const failures = new Map<string, number>();
let failed = 0;
let empty = 0;
for (let i = 1; i <= times; i++) {
  const { cases, files, errors } = vitest(process.cwd(), { file, pattern });
  // A failed test, and an error outside a test: a file that did not load, a hook, an unhandled error, the teardown.
  const problems = [
    ...Object.entries(files).flatMap(([f, list]) => list.map((e) => `${f}: ${e}`)),
    ...cases.filter((t) => t.state === "failed").map((t) => `${t.names.join(" > ")}: ${t.errors[0] ?? "failed"}`),
    ...errors,
  ];
  if (problems.length) {
    failed++;
    console.log(`run ${i}: failed\n${problems.map((p) => `  ${p}`).join("\n")}`);
    for (const p of problems) failures.set(p, (failures.get(p) ?? 0) + 1);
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
