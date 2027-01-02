import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");
export const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
export const read = (path: string) => readFileSync(join(root, path), "utf8");

export const changedPaths = (base: string) =>
  new Set(git("diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`).split("\0").filter(Boolean));

export const modelOf = (config: string) => `spec/${config.split(".")[0]}.tla`;

const tsNames = (text: string) =>
  [...new Set((text.match(/[\w./-]+/g) ?? []).map((run) => run.replace(/[./-]+$/, "")).filter((run) => /[\w-]\.ts$/.test(run)))];

export function models() {
  const files = readdirSync(join(root, "spec")).sort();
  const configs = files.filter((f) => f.endsWith(".cfg"));
  return files
    .filter((f) => f.endsWith(".tla"))
    .map((file) => {
      const path = `spec/${file}`;
      const text = read(path);
      const names = tsNames(text);
      const code = names.filter((name) => name.startsWith("src/"));
      return { path, names, code, configs: configs.filter((c) => modelOf(c) === path) };
    });
}

export function ownTempFolder(prefix: string): string {
  const folder = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), prefix));
  for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = folder;
  process.once("exit", () => rmSync(folder, { recursive: true, force: true, maxRetries: 10 }));
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) process.once(signal, () => process.exit(code));
  return folder;
}
