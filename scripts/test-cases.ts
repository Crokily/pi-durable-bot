import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { inspect } from "node:util";
import type { TestCase, TestModule, TestResult, TestSuite, Vitest } from "vitest/node";

// errors: the case's own. around: those of the suites and the file around it, such as a hook that threw.
export type Case = { file: string; names: string[]; state: TestResult["state"]; errors: string[]; around: string[] };
type Selection = "collect" | { only: Pick<Case, "file" | "names">[] } | { file: string; pattern: string };
// files: the errors of each file, its suites and hooks, also of a file that did not load. errors: those outside any
// file, such as an unhandled rejection, Vitest's global teardown, or Vitest itself.
export type Report = { cases: Case[]; files: Record<string, string[]>; errors: string[] };

// Each run needs its own process: Vitest's global setup changes HOME, PATH and the rest of the test environment.
// Vitest comes from the node_modules next to `script`; a copy of this file in another tree runs that tree's Vitest.
// The script writes a report whatever Vitest does, so a process that ends without one is an error here.
export function vitest(cwd: string, select: Selection, script = import.meta.filename): Report {
  const dir = mkdtempSync(join(tmpdir(), "pots-cases-"));
  const report = join(dir, "report.json");
  try {
    const run = spawnSync(process.execPath, [script, report], { cwd, input: JSON.stringify(select), stdio: ["pipe", "inherit", "inherit"] });
    if (!existsSync(report)) {
      const how = run.error ? run.error.message : run.signal ? `signal ${run.signal}` : `exit code ${run.status}`;
      throw new Error(`The test process ended without a report (${how}). Its output above says why.`);
    }
    return JSON.parse(readFileSync(report, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The first line of an error. Vitest serializes errors into plain objects, and a test can throw or reject any value.
function text(error: unknown): string {
  const { name, message } = Object(error) as { name?: unknown; message?: unknown };
  const value = message !== undefined && message !== "" ? message : typeof name === "string" && name ? name : error;
  const line = typeof value === "string" ? value : inspect(value, { depth: 2, breakLength: Infinity });
  return line.split("\n")[0].slice(0, 300) || "an error without a message";
}

const where = (suite: TestModule | TestSuite) => (suite.type === "module" ? "an error in the file" : `an error in ${suite.name}`);

function names(test: TestCase): string[] {
  const parts = [test.name];
  for (let suite = test.parent; suite.type === "suite"; suite = suite.parent) parts.unshift(suite.name);
  return parts;
}

async function run(select: Selection): Promise<Report> {
  const errors: string[] = [];
  const cases: Case[] = [];
  const files: Record<string, string[]> = {};
  let ctx: Vitest | undefined;
  try {
    const { createVitest } = await import("vitest/node");
    const repeat = select !== "collect" && "file" in select;
    ctx = await createVitest({ watch: false, run: true, maxWorkers: 2, reporters: repeat ? ["default"] : [] });
    if (repeat) await ctx.standalone();
    const pattern = select !== "collect" && "file" in select && select.pattern ? new RegExp(select.pattern) : undefined;
    const specs = (await ctx.globTestSpecifications()).filter((spec) => {
      if (select === "collect") return true;
      const file = relative(process.cwd(), spec.moduleId).split(sep).join("/");
      if ("file" in select) {
        if (pattern) spec.testNamePattern = pattern;
        return file === select.file;
      }
      spec.testNames = select.only.filter((c) => c.file === file).map((c) => c.names.join(" > "));
      return spec.testNames.length > 0;
    });
    if (specs.length) {
      const result = select === "collect" ? await ctx.collectTests(specs) : await ctx.runTestSpecifications(specs);
      for (const e of result.unhandledErrors) errors.push(`outside a test: ${text(e)}`);
      for (const mod of result.testModules) {
        const file = mod.relativeModuleId;
        files[file] = [];
        for (const suite of [mod, ...mod.children.allSuites()]) for (const e of suite.errors()) files[file].push(`${where(suite)}: ${text(e)}`);
        for (const test of mod.children.allTests()) {
          const result = test.result();
          const around: string[] = [];
          for (let suite = test.parent; ; suite = suite.parent) {
            around.push(...suite.errors().map((e) => `${where(suite)}: ${text(e)}`));
            if (suite.type === "module") break;
          }
          cases.push({ file, names: names(test), state: result.state, errors: (result.errors ?? []).map(text), around });
        }
      }
    }
  } catch (error) {
    errors.push(`Vitest failed: ${text(error)}`);
  } finally {
    if (ctx) {
      // Errors of the global teardown, such as a home that cannot be removed, come only to the logger at close.
      const log = ctx.logger.error.bind(ctx.logger);
      ctx.logger.error = (...args: unknown[]) => {
        errors.push(`when Vitest closed: ${args.filter((arg) => arg !== "error during close").map(text).join(": ")}`);
        log(...args);
      };
      await ctx.close().catch((error: unknown) => errors.push(`when Vitest closed: ${text(error)}`));
    }
  }
  // Vitest sets the exit code for every failure it sees, also one that comes a way this file does not read.
  const named = errors.length || cases.some((c) => c.state === "failed") || Object.values(files).some((e) => e.length);
  if (select !== "collect" && process.exitCode && !named) errors.push(`Vitest ended with exit code ${process.exitCode} and no failure this report names: see its output`);
  return { cases, files, errors };
}

if (import.meta.main) {
  const report = await run(JSON.parse(readFileSync(0, "utf8")));
  writeFileSync(process.argv[2], JSON.stringify(report));
  // The caller reads the failures from the report.
  process.exitCode = 0;
}
