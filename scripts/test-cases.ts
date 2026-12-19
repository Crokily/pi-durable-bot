import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { TestCase, TestResult } from "vitest/node";

// errors: the case's own, then those of the suites and the file around it, such as a hook that threw.
export type Case = { file: string; names: string[]; state: TestResult["state"]; errors: string[] };
type Selection = "collect" | { added: Pick<Case, "file" | "names">[] } | { file: string; pattern: string };
// files: the errors of each file, its suites and hooks, also of a file that did not load. errors: those outside any
// file, such as an unhandled rejection, Vitest's global teardown, or a Vitest process that ended without a report.
export type Report = { cases: Case[]; files: Record<string, string[]>; errors: string[] };

// Each run needs its own process. Vitest's global setup changes HOME, PATH and the rest of the test environment.
export function vitest(cwd: string, select: Selection): Report {
  const dir = mkdtempSync(join(tmpdir(), "pots-cases-"));
  const report = join(dir, "report.json");
  try {
    try {
      execFileSync(process.execPath, [import.meta.filename, report], {
        cwd,
        input: JSON.stringify(select),
        stdio: ["pipe", "inherit", "inherit"],
      });
    } catch (error) {
      if (!existsSync(report)) return { cases: [], files: {}, errors: [`Vitest ended without a report: ${text(error)}`] };
    }
    return JSON.parse(readFileSync(report, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Vitest serializes errors into plain objects, some without a usable toString.
function text(error: unknown): string {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  const line = typeof message === "string" && message ? message : typeof name === "string" ? name : JSON.stringify(error);
  return (line ?? "an error").split("\n")[0].slice(0, 300);
}

function names(test: TestCase): string[] {
  const parts = [test.name];
  for (let suite = test.parent; suite.type === "suite"; suite = suite.parent) parts.unshift(suite.name);
  return parts;
}

async function run(select: Selection): Promise<Report> {
  const { createVitest } = await import("vitest/node");
  const repeat = select !== "collect" && "file" in select;
  const ctx = await createVitest({ watch: false, run: true, maxWorkers: 2, reporters: repeat ? ["default"] : [] });
  const errors: string[] = [];
  const cases: Case[] = [];
  const files: Record<string, string[]> = {};
  try {
    if (repeat) await ctx.standalone();
    const specs = (await ctx.globTestSpecifications()).filter((spec) => {
      if (select === "collect") return true;
      const file = relative(process.cwd(), spec.moduleId).split(sep).join("/");
      if ("file" in select) {
        if (select.pattern) spec.testNamePattern = new RegExp(select.pattern);
        return file === select.file;
      }
      spec.testNames = select.added.filter((c) => c.file === file).map((c) => c.names.join(" > "));
      return spec.testNames.length > 0;
    });
    if (specs.length) {
      const result = select === "collect" ? await ctx.collectTests(specs) : await ctx.runTestSpecifications(specs);
      for (const e of result.unhandledErrors) errors.push(`outside a test: ${text(e)}`);
      for (const mod of result.testModules) {
        const file = mod.relativeModuleId;
        files[file] = [];
        for (const suite of [mod, ...mod.children.allSuites()]) for (const e of suite.errors()) files[file].push(text(e));
        for (const test of mod.children.allTests()) {
          const result = test.result();
          const own = (result.errors ?? []).map(text);
          const around: string[] = [];
          for (let suite = test.parent; ; suite = suite.parent) {
            around.push(...suite.errors().map((e) => `${suite.type === "module" ? "an error in the file" : `an error in ${suite.name}`}: ${text(e)}`));
            if (suite.type === "module") break;
          }
          cases.push({ file, names: names(test), state: result.state, errors: [...own, ...around] });
        }
      }
    }
  } finally {
    // Errors of the global teardown, such as a home that cannot be removed, come only to the logger at close.
    const log = ctx.logger.error.bind(ctx.logger);
    ctx.logger.error = (...args: unknown[]) => {
      for (const arg of args) if (typeof arg === "object" && arg) errors.push(`when Vitest closed: ${text(arg)}`);
      log(...args);
    };
    await ctx.close();
  }
  return { cases, files, errors };
}

if (import.meta.main) {
  const report = await run(JSON.parse(readFileSync(0, "utf8")));
  writeFileSync(process.argv[2], JSON.stringify(report));
  // Vitest sets exitCode for failed tests and errors. The caller reads them from the report.
  process.exitCode = 0;
}
