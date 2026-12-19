// PR_BODY="$(gh pr view --json body -q .body)" node scripts/spec.ts origin/main
// Each TLA+ model in spec/ names the code it models. A change to that code changes the model too, or the pull request's
// description says why the model still holds, in a line "Spec-unchanged: <path>: <why>". The reviewer judges the reason.
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { changedPaths, modelOf, models, root } from "./checks.ts";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/spec.ts <base>, with the pull request's description in PR_BODY");
const changed = changedPaths(base);
const problems: string[] = [];

for (const cfg of readdirSync(join(root, "spec")).filter((f) => f.endsWith(".cfg"))) {
  if (!existsSync(join(root, modelOf(cfg)))) problems.push(`spec/${cfg} needs ${modelOf(cfg)}. Rename or remove the configuration with its model.`);
}
const unchanged = new Map<string, string[]>();
for (const { path, text, code, configs } of models()) {
  if (!code.length) problems.push(`${path} must name the code it models, as src/….ts.`);
  for (const name of new Set(text.match(/(?<![\w./-])[\w-]+\.ts\b/g))) {
    if (!code.some((p) => basename(p) === name)) problems.push(`${path} names ${name} without its path. Write src/…/${name} once.`);
  }
  if (!configs.length) problems.push(`${path} has no configuration. Add ${path.replace(/\.tla$/, ".cfg")}.`);
  for (const source of code) {
    if (!existsSync(join(root, source))) problems.push(`${path} names ${source}, which is not there. Name where the code went.`);
    if (changed.has(source) && !changed.has(path)) unchanged.set(source, [...(unchanged.get(source) ?? []), path]);
  }
}

// A line in an HTML comment, such as the pull request template's, does not count.
const body = (process.env.PR_BODY ?? "").replace(/<!--[\s\S]*?-->/g, "");
const reasons = new Map<string, string>();
for (const [, path, why] of body.matchAll(/^[ \t]*Spec-unchanged:[ \t]*`?([^`\s]+?)`?:[ \t]+(\S.*?)[ \t]*$/gm)) {
  if (why !== "<why>") reasons.set(path, why);
}
for (const [source, paths] of unchanged) {
  const what = `${source} changed, but ${paths.length > 1 ? `${paths.slice(0, -1).join(", ")} and ${paths.at(-1)}` : paths[0]} did not.`;
  const why = reasons.get(source);
  if (why) console.log(`${what} Spec-unchanged: ${why}`);
  else problems.push(`${what} Update the model. If it still holds, say why in a line of the pull request's description:\nSpec-unchanged: ${source}: <why>`);
}
for (const problem of problems) console.error(problem);
if (problems.length) process.exitCode = 1;
else if (!unchanged.size) console.log("spec/ is in step with the code this change touches.");
