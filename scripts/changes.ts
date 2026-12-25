import { appendFileSync } from "node:fs";
import { changedPaths, git, models, read } from "./checks.ts";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/changes.ts <base> | --all");
const all = base === "--all";
const changed = all ? new Set<string>() : changedPaths(base);

const SKILL = /^(?:pi-package\/)?skills\/[\w./-]+\.md$/;
const TEXT_OR_TEST = /^(?:AGENTS\.md|(?:\.agents|spec)\/[\w./-]+|src\/bot\/(?:prompt|model-notes)\.ts|test\/[\w.-]+\.test\.ts)$/;

function pagesOnly(pages: string[]): boolean {
  const page = /^(?:LICENSE|(?:README(?:\.[\w-]+)?|CONTRIBUTING|SECURITY|CHANGELOG)\.md|docs\/(?:[^/]+\.md|media\/[^/]+\.(?:png|jpe?g|gif|webp|svg|mp4|webm|mov)))$/;
  if (!pages.every((p) => page.test(p))) return false;
  const sources = git("ls-files", "-z", "src", "test", "scripts").split("\0").filter((p) => p && p !== "scripts/changes.ts");
  return !sources.some((file) => {
    const text = read(file);
    const paths = text.replace(/["'`]\s*,\s*["'`]/g, "/");
    return pages.some((path) => {
      if (path.startsWith("docs/")) return paths.includes(path);
      return ['"', "'", "`"].some((q) => text.includes(`${q}${path}${q}`) || text.includes(`../${path}${q}`));
    });
  });
}

function vitest(): string {
  const paths = [...changed];
  if (!all && pagesOnly(paths)) return "";
  const narrow = paths.filter((path) => SKILL.test(path) || TEXT_OR_TEST.test(path));
  if (all || !pagesOnly(paths.filter((path) => !narrow.includes(path)))) return "run";
  const skillReaders = narrow.some((path) => SKILL.test(path)) ? ["test/skills.test.ts", "test/pages.test.ts"] : [];
  return ["related", "--run", "--passWithNoTests", ...narrow, ...skillReaders].join(" ");
}

const touched = (model: ReturnType<typeof models>[number]) =>
  all || changed.has(model.path) || [...model.configs.map((c) => `spec/${c}`), ...model.code].some((p) => changed.has(p));
const tla = models()
  .filter(touched)
  .flatMap((m) => m.configs);
const output = `vitest=${vitest()}\ntla=${JSON.stringify(tla)}\n`;
process.stdout.write(output);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
