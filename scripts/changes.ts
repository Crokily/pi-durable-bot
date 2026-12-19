// node scripts/changes.ts origin/main | --all
// What CI runs for a change: the tests, unless it changes only pages that no code reads, and TLC on each configuration
// of a model whose spec, configuration or code changed. scripts/spec.ts checks that the models keep in step.
import { appendFileSync } from "node:fs";
import { changedPaths, git, models, read } from "./checks.ts";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/changes.ts <base> | --all");
const all = base === "--all";
const changed = all ? new Set<string>() : changedPaths(base);

function pagesOnly(): boolean {
  const page = /^(?:LICENSE|(?:README(?:\.[\w-]+)?|CONTRIBUTING|SECURITY|CHANGELOG)\.md|docs\/(?:[^/]+\.md|media\/[^/]+\.(?:png|jpe?g|gif|webp|svg|mp4|webm|mov)))$/;
  if (![...changed].every((p) => page.test(p))) return false;
  // Both new URL("../../docs/page.md", ...) and join(root, "docs", "page.md") name a page in this repository.
  const sources = git("ls-files", "-z", "src", "test", "scripts").split("\0").filter((p) => p && p !== "scripts/changes.ts");
  return !sources.some((file) => {
    const text = read(file);
    const paths = text.replace(/["'`]\s*,\s*["'`]/g, "/");
    return [...changed].some((path) => {
      if (path.startsWith("docs/")) return paths.includes(path);
      return ['"', "'", "`"].some((q) => text.includes(`${q}${path}${q}`) || text.includes(`../${path}${q}`));
    });
  });
}

const touched = (model: ReturnType<typeof models>[number]) =>
  all || changed.has(model.path) || [...model.configs.map((c) => `spec/${c}`), ...model.code].some((p) => changed.has(p));
const tla = models()
  .filter(touched)
  .flatMap((m) => m.configs);
const output = `tests=${all || !pagesOnly()}\ntla=${JSON.stringify(tla)}\n`;
process.stdout.write(output);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
