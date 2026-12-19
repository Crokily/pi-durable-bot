// PR_BODY="$(gh pr view --json body -q .body)" node scripts/spec.ts origin/main
// Each TLA+ model in spec/ names the code it models. A change to that code changes the model too, or the pull request's
// description says why the model still holds, in a line "Spec-unchanged: <path>: <why>". The reviewer judges the reason.
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { changedPaths, modelOf, models, root } from "./checks.ts";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/spec.ts <base>, with the pull request's description in PR_BODY");
const changed = changedPaths(base);
const problems: string[] = [];

for (const cfg of readdirSync(join(root, "spec")).filter((f) => f.endsWith(".cfg"))) {
  if (!existsSync(join(root, modelOf(cfg)))) problems.push(`spec/${cfg} needs ${modelOf(cfg)}. Rename or remove the configuration with its model.`);
}
const unchanged = new Map<string, string[]>();
for (const { path, names, code, configs } of models()) {
  if (!code.length) problems.push(`${path} must name the code it models, as src/….ts.`);
  // A name without the whole path, such as timers.ts, stands for a path the model names in full.
  for (const name of names) {
    if (!code.some((p) => p === name || p.endsWith(`/${name}`))) problems.push(`${path} names ${name} without its path from the repository root. Write src/…/${basename(name)} once.`);
  }
  if (!configs.length) problems.push(`${path} has no configuration. Add ${path.replace(/\.tla$/, ".cfg")}.`);
  for (const source of code) {
    if (!existsSync(join(root, source))) problems.push(`${path} names ${source}, which is not there. Name where the code went.`);
    if (changed.has(source) && !changed.has(path)) unchanged.set(source, [...(unchanged.get(source) ?? []), path]);
  }
}

// The lines of the description that a person reads as text, as GitHub shows it: not code, not an HTML comment, not
// struck through.
type Node = { type: string; value?: string; children?: Node[] };
function prose(markdown: string): string[] {
  const inline = (node: Node): string => {
    if (node.type === "text" || node.type === "inlineCode") return node.value ?? "";
    if (node.type === "break") return "\n";
    if (node.type === "html" || node.type === "delete") return "";
    return (node.children ?? []).map(inline).join("");
  };
  const block = (node: Node): string[] => {
    if (node.type === "code" || node.type === "html") return [];
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") return inline(node).split(/\r?\n/);
    return (node.children ?? []).flatMap(block);
  };
  return block(unified().use(remarkParse).use(remarkGfm).parse(markdown) as Node);
}
const reasons = new Map<string, string>();
for (const line of prose(process.env.PR_BODY ?? "")) {
  const [, path, why] = /^[ \t]*Spec-unchanged:[ \t]*(\S+?):[ \t]+(\S.*?)[ \t]*$/.exec(line) ?? [];
  if (path && why !== "<why>") reasons.set(path, why);
}
for (const [source, paths] of unchanged) {
  const what = `${source} changed, but ${paths.length > 1 ? `${paths.slice(0, -1).join(", ")} and ${paths.at(-1)}` : paths[0]} did not.`;
  const why = reasons.get(source);
  if (why) console.log(`${what} Spec-unchanged: ${why}`);
  else problems.push(`${what} Update the model. If it still holds, say why in a line of text in the pull request's description:\nSpec-unchanged: ${source}: <why>`);
}
for (const problem of problems) console.error(problem);
if (problems.length) process.exitCode = 1;
else if (!unchanged.size) console.log("spec/ is in step with the code this change touches.");
