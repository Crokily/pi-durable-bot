import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const README = "README.md";
const CHANGELOG = "CHANGELOG.md";
const TRANSLATIONS = ["README.zh-CN.md", "README.pt-BR.md"];
const ENGLISH_ONLY = /^Translations-unchanged, approved by [^:\s][^:]*: \S/m;
const FOR_CONTRIBUTORS = ["AGENTS.md", "CONTRIBUTING.md", "docs/development.md"];

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
const before = (base: string, path: string) => (git("ls-tree", "--name-only", base, "--", path) ? git("show", `${base}:${path}`) : "");

interface Line {
  readonly at: number;
  readonly text: string;
}

function sections(markdown: string): Line[][] {
  const found: Line[][] = [[]];
  let inCode = false;
  for (const [index, raw] of markdown.split("\n").entries()) {
    const text = raw.replace(/<!--.*?-->|\s+/g, " ").trim();
    if (!text || /^<a id="[^"]*"><\/a>$/.test(text)) continue;
    if (text.startsWith("```")) inCode = !inCode;
    else if (!inCode && /^#{1,6} /.test(text)) found.push([]);
    found.at(-1)!.push({ at: index + 1, text });
  }
  return found;
}

const level = (section: Line[] | undefined) => /^#+ /.exec(section?.[0]?.text ?? "")?.[0];
const place = (file: string, section: Line[] | undefined) => (section?.[0] ? `${file}:${section[0].at} "${section[0].text}"` : file);

function translationProblems(base: string | undefined): string[] {
  const source = sections(readFileSync(README, "utf8"));
  const old = new Set(base === undefined ? [] : sections(before(base, README)).flat().map(({ text }) => text));
  return TRANSLATIONS.flatMap((path) => {
    const translation = sections(readFileSync(path, "utf8"));
    const stray = Array.from({ length: Math.max(source.length, translation.length) }).findIndex((_, i) => level(source[i]) !== level(translation[i]));
    if (stray >= 0) return [`The headings part at ${place(path, translation[stray])} and ${place(README, source[stray])}: give ${path} the headings of ${README}, in the same order.`];
    const same = new Set(sections(base === undefined ? "" : before(base, path)).flat().map(({ text }) => text));
    return source.flatMap((section, i) => {
      const translated = translation[i]!;
      if (section.length !== translated.length) {
        return [`${place(path, translated)} has ${translated.length} lines with text, and ${place(README, section)} has ${section.length}: bring over what is new, and take out what is gone.`];
      }
      if (base === undefined) return [];
      return section.flatMap((line, j) => {
        const now = translated[j]!;
        if (old.has(line.text) || !same.has(now.text) || now.text === line.text) return [];
        return [`${path}:${now.at} is as it was, and ${README}:${line.at} changed: say there what it says now: ${line.text.slice(0, 100)}`];
      });
    });
  });
}

function baseCommit(): string | undefined {
  const against = process.argv[2] ?? "origin/main";
  if (!process.argv[2] && git("rev-parse", "--is-shallow-repository").trim() === "true") {
    console.log("This clone has no history to compare the documents with. CI's job `changes` compares them.");
    return undefined;
  }
  try {
    return git("merge-base", against, "HEAD").trim();
  } catch (error) {
    throw new Error(`There is no ${against} to compare the documents with. Run \`git fetch origin main\`, or name the commit your change starts from: node scripts/docs.ts <commit>`, { cause: error });
  }
}

const versionIn = (json: string) => (JSON.parse(json || "{}") as { version?: string }).version;

function changelogProblems(base: string): string[] {
  if (!git("diff", "--name-only", base, "--", CHANGELOG)) return [];
  if (versionIn(readFileSync("package.json", "utf8")) !== versionIn(before(base, "package.json"))) return [];
  return [`${CHANGELOG} changed, and the version in package.json did not.`];
}

function addedLines(base: string, path: string): Set<number> {
  const diff = git("ls-tree", "--name-only", base, "--", path) ? git("diff", "-U0", base, "--", path) : `@@ -0,0 +1,${readFileSync(path, "utf8").split("\n").length} @@`;
  const hunks = diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm);
  return new Set([...hunks].flatMap(([, start, count = "1"]) => Array.from({ length: Number(count) }, (_, i) => Number(start) + i)));
}

function scriptsInProse(base: string): string[] {
  const deciders = git("ls-files", "scripts", ".github/workflows", ".github/actions").split("\n").filter(Boolean);
  const names = deciders.flatMap((path) => (path.startsWith(".github/workflows/") ? [path, path.slice(".github/workflows/".length)] : [path]));
  const named = new RegExp(`(?<![\\w./-])(?:${names.map((name) => name.replaceAll(".", "\\.")).join("|")})(?![\\w/-])`);
  return FOR_CONTRIBUTORS.filter((path) => existsSync(path)).flatMap((path) => {
    const added = addedLines(base, path);
    let inCode = false;
    return readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, index) => {
        if (line.trimStart().startsWith("```")) inCode = !inCode;
        const prose = line.replace(/`[^`]*`/g, (span) => (/\s/.test(span) ? "" : span));
        const name = inCode || !added.has(index + 1) ? undefined : named.exec(prose)?.[0];
        return name ? [`${path}:${index + 1} names ${name}: ${line.trim().slice(0, 100)}`] : [];
      });
  });
}

function report(problems: string[], whatToDo: string): void {
  if (!problems.length) return;
  console.error(`${problems.join("\n")}\n\n${whatToDo}\n`);
  process.exitCode = 1;
}

const base = baseCommit();
const approved = base !== undefined && ENGLISH_ONLY.test(git("log", "--format=%B", `${base}..HEAD`));
report(
  translationProblems(approved ? undefined : base),
  `${TRANSLATIONS.join(" and ")} say what ${README} says, line for line. Translate each change of ${README} in the same pull request.` +
    `\nWhen ${README} says the same as before in better English, a person can approve that in a commit message: "Translations-unchanged, approved by <person>: <why>".`,
);
if (base !== undefined) {
  report(
    changelogProblems(base),
    `Only a release changes ${CHANGELOG}, with the version (docs/development.md, Releases): entries in pull requests conflict. Say in the pull request's description what a user notices, and take the entry out: git checkout ${base.slice(0, 12)} -- ${CHANGELOG}`,
  );
  report(
    scriptsInProse(base),
    `What a script or workflow decides, it says itself, so no sentence about it can go out of date. Make it print the decision and the reason, and give here only the command, in a code block or span: \`node scripts/changes.ts origin/main\`.`,
  );
}
