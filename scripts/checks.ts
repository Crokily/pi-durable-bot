import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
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
