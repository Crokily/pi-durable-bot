import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");
export const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
export const read = (path: string) => readFileSync(join(root, path), "utf8");

// The paths a change touches since it left base. A rename changes both paths. -z keeps paths literal.
export const changedPaths = (base: string) =>
  new Set(git("diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`).split("\0").filter(Boolean));

// spec/<Model>.cfg and spec/<Model>.<variant>.cfg are configurations of spec/<Model>.tla.
export const modelOf = (config: string) => `spec/${config.split(".")[0]}.tla`;

// Each TLA+ model in spec/, with the code it names as src/….ts and its configurations.
export function models() {
  const files = readdirSync(join(root, "spec")).sort();
  const configs = files.filter((f) => f.endsWith(".cfg"));
  return files
    .filter((f) => f.endsWith(".tla"))
    .map((file) => {
      const path = `spec/${file}`;
      const text = read(path);
      const code = [...new Set(text.match(/\bsrc\/[\w./-]+?\.ts\b/g))];
      return { path, text, code, configs: configs.filter((c) => modelOf(c) === path) };
    });
}
