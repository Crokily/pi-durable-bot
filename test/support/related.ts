import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import type { Plugin } from "vitest/config";

const root = resolve(import.meta.dirname, "../..");
const PATH = /new URL\(\s*"(\.[^"]+)",\s*import\.meta\.url\s*\)/g;
const CHANNEL = /\btype: "([a-z-]+)"/g;
const TEXT_FOR_THE_MODEL = /^(?:docs|skills)\//;
const PROMPT = ["src/bot/prompt.ts", "src/bot/model-notes.ts"];

const inRepo = (path: string) => relative(root, path).replaceAll("\\", "/");
const read = (file: string) => readFileSync(join(root, file), "utf8");

function namedByPath(file: string, text: string): string[] {
  return [...text.matchAll(PATH)].flatMap(([, path]) => {
    const target = resolve(root, dirname(file), path!);
    const holdsTheFile = !relative(target, join(root, file)).startsWith("..");
    if (holdsTheFile || !existsSync(target)) return [];
    if (!statSync(target).isDirectory()) return [inRepo(target)];
    const entries = readdirSync(target, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => inRepo(join(entry.parentPath, entry.name)));
  });
}

function channelsOfBots(text: string): string[] {
  return [...text.matchAll(CHANNEL)].map(([, type]) => `src/channels/${type}/index.ts`).filter((file) => existsSync(join(root, file)));
}

function imported(file: string, text: string): string[] {
  const { staticImports, staticExports, dynamicImports } = parseSync(file, text).module;
  const loads = ({ entries }: { entries: { isType: boolean }[] }) => entries.length === 0 || entries.some((entry) => !entry.isType);
  const requests = [
    ...staticImports.filter(loads).map(({ moduleRequest }) => moduleRequest.value),
    ...staticExports.filter(loads).flatMap(({ entries }) => entries.map(({ moduleRequest }) => moduleRequest?.value ?? "")),
    ...dynamicImports.map(({ moduleRequest }) => text.slice(moduleRequest.start + 1, moduleRequest.end - 1)),
  ];
  return requests.filter((request) => request.startsWith(".")).map((request) => inRepo(resolve(root, dirname(file), request))).filter((path) => existsSync(join(root, path)));
}

function loadedBy(entry: string): Set<string> {
  const files = new Set([entry]);
  for (const file of files) {
    if (!/\.[cm]?[jt]s$/.test(file)) continue;
    const text = read(file);
    for (const next of [...imported(file, text), ...namedByPath(file, text)]) files.add(next);
  }
  return files;
}

export function withoutSentences(code: string): string {
  const sentences: { start: number; end: number }[] = [];
  const note = (text: string, { start, end }: { start: number; end: number }) => {
    if (/\p{L}\s+\p{L}/u.test(text)) sentences.push({ start, end });
  };
  new Visitor({
    Literal: (node) => (typeof node.value === "string" ? note(node.value, node) : undefined),
    TemplateElement: (node) => note(node.value.raw, node),
  }).visit(parseSync("prompt.ts", code).program);
  return sentences.sort((a, b) => b.start - a.start).reduce((left, { start, end }) => left.slice(0, start) + left.slice(end), code);
}

function promptCodeChanged(since: string): boolean {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const code = (text: string) => withoutSentences(text.replaceAll("\r\n", "\n"));
  try {
    const base = git("merge-base", since, "HEAD").trim();
    return PROMPT.some((file) => code(git("show", `${base}:${file}`)) !== code(read(file)));
  } catch {
    return true;
  }
}

export function relatedToWhatTestsUse(): Plugin {
  let since: string | undefined;
  let promptIsText: boolean | undefined;
  const loaded = new Map<string, string[]>();
  const isTextForTheModel = (file: string) => {
    if (!PROMPT.includes(file)) return TEXT_FOR_THE_MODEL.test(file);
    return (promptIsText ??= since !== undefined && !promptCodeChanged(since));
  };
  const load = (entry: string) => {
    const known = loaded.get(entry) ?? [...loadedBy(entry)].filter((file) => file === entry || !isTextForTheModel(file));
    loaded.set(entry, known);
    return known;
  };
  return {
    name: "related-to-what-tests-use",
    enforce: "pre",
    configureVitest({ vitest }) {
      const { changed } = vitest.config;
      if (changed) since = changed === true ? "HEAD" : changed;
    },
    transform(text, id) {
      const module = inRepo(id.replace(/\?.*$/, ""));
      if (!/^(?:src|test)\//.test(module)) return;
      const used = [...namedByPath(module, text), ...(module.startsWith("test/") ? channelsOfBots(text) : [])];
      for (const file of new Set(used.flatMap(load))) this.addWatchFile(join(root, file).replaceAll("\\", "/"));
    },
  };
}
