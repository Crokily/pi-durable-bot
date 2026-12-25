import { readFileSync } from "node:fs";
import { type Comment, parseSync } from "oxc-parser";
import { checkedFiles } from "./comment-rules.ts";

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<string, any>;
type Problem = readonly [at: number, what: string];

const REQUEST_MODULE = "src/core/request.ts";
const ITS_REQUESTS = /^(?:request|download)$/;
const TYPES_OFF = /^[\s*]*@ts-(?:expect-error|ignore|nocheck)\b/;
const HTTP_CLIENT = /^(?:node:)?https?$|^undici$/;

function walk(node: unknown, visit: (node: Node, parent: Node | undefined) => void, parent?: Node): void {
  if (Array.isArray(node)) for (const each of node) walk(each, visit, parent);
  else if (node && typeof node === "object") {
    const here = "type" in node ? (node as Node) : undefined;
    if (here) visit(here, parent);
    for (const child of Object.values(node)) walk(child, visit, here ?? parent);
  }
}

const lineOf = (text: string, at: number): number => text.slice(0, at).split("\n").length;

function isPropertyName(node: Node, parent: Node | undefined): boolean {
  if (!parent || parent.computed) return false;
  if (parent.type === "ImportSpecifier") return true;
  return parent.type === "MemberExpression" ? parent.property === node : parent.key === node;
}

function requestsWithoutLimit(program: unknown, text: string, comments: readonly Comment[]): Problem[] {
  const found: Problem[] = [];
  const ours = new Set<string>();
  walk(program, (node, parent) => {
    if (node.type === "ImportDeclaration" && /(?:^|\/)request\.ts$/.test(node.source.value)) for (const each of node.specifiers) if (ITS_REQUESTS.test(each.imported?.name)) ours.add(each.local.name);
    if (node.type === "CallExpression" && ours.has(node.callee.name)) {
      const options = node.arguments.at(-1);
      if (!options?.properties?.some((each: Node) => each.key?.name === "signal")) found.push([node.start, `${node.callee.name}() whose signal is not written in the call`]);
      const off = comments.find(({ value, start }) => TYPES_OFF.test(value) && (value.includes("@ts-nocheck") || (lineOf(text, start) >= lineOf(text, node.start) - 1 && start < node.end)));
      if (off) found.push([off.start, "a type error switched off in place of a time limit"]);
    }
    if (node.type === "Identifier") {
      const global = (node.name === "globalThis" || node.name === "global") && /\bfetch\b/.test(text.slice(parent?.start, parent?.end));
      if (global || (node.name === "fetch" && !isPropertyName(node, parent))) found.push([node.start, "fetch without a time limit"]);
    }
    if (node.type === "TSAsExpression" && (parent?.key?.name === "signal" || /\bTimeLimit\b/.test(text.slice(node.typeAnnotation.start, node.end)))) found.push([node.start, "a cast in place of a time limit"]);
    if (node.type === "ImportDeclaration" && node.importKind !== "type" && HTTP_CLIENT.test(node.source.value)) {
      const client = node.specifiers.find((each: Node) => each.type !== "ImportSpecifier" || /^(?:request|get|fetch|stream)$/.test(each.imported.name));
      if (client) found.push([client.start, `${node.source.value} without a time limit`]);
    }
  });
  return found;
}

const RULES = [
  {
    covers: (file: string) => /^src\/(?:channels|core)\//.test(file) && file !== REQUEST_MODULE,
    problems: requestsWithoutLimit,
    advice:
      `A chat app that does not answer holds up every later send to that place. Use request() of ${REQUEST_MODULE}: its signal must hold a time limit, within(ms) or either(within(ms), signal).` +
      " For a file use its download(), which limits the wait for the answer to begin.",
  },
];

const files = checkedFiles().map((path) => ({ path, name: path.replaceAll("\\", "/") }));
for (const { covers, problems, advice } of RULES) {
  const found = files
    .filter(({ name }) => covers(name))
    .flatMap(({ path, name }) => {
      const text = readFileSync(path, "utf8");
      const { program, comments } = parseSync(path, text);
      return problems(program, text, comments).map(([at, what]) => `${name}:${lineOf(text, at)}: ${what}`);
    });
  if (!found.length) continue;
  console.error(`${found.join("\n")}\n\n${advice}\n`);
  process.exitCode = 1;
}
