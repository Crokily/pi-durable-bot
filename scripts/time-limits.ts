import { readFileSync } from "node:fs";
import { type Comment, parseSync } from "oxc-parser";
import { TEST_MS, WAIT_MS } from "../test/support/limits.ts";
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

const OF_A_TEST = /^(?:it|test|describe|suite|layer|(?:before|after|around)(?:All|Each)|onTest(?:Finished|Failed))$/;
const OF_A_WAIT = /wait|until|poll|eventually/i;
const OF_A_PROCESS = /^(?:spawn|exec|execFile)(?:Sync)?$|^fork$/;
const TIMEOUT = /^(?:test|hook)?timeout(?:ms)?$/i;
const TIMER = /^(?:sleep|pause|delay|setTimeout)$/;

const rootOf = (node: Node): string => (node.type === "MemberExpression" ? rootOf(node.object) : node.type === "CallExpression" ? rootOf(node.callee) : (node.name ?? ""));
const nameOf = (node: Node): string => (node.type === "MemberExpression" ? (node.property.name ?? "") : (node.name ?? ""));
const readsClock = (node: Node): boolean => node.type === "CallExpression" && nameOf(node.callee) === "now" && /^(?:Date|performance)$/.test(rootOf(node.callee));
const within = (node: unknown, wanted: (node: Node) => boolean): Node[] => {
  const found: Node[] = [];
  walk(node, (each) => void (wanted(each) && found.push(each)));
  return found;
};

class Values {
  readonly #named = new Map<string, { start: number; value: Node | undefined }[]>();

  constructor(program: unknown) {
    walk(program, (node) => {
      if (node.type === "VariableDeclarator") this.#name(node.id, node.init);
      for (const param of Array.isArray(node.params) ? node.params : []) param.type === "AssignmentPattern" ? this.#name(param.left, param.right) : this.#name(param, undefined);
    });
  }

  #name(id: Node, value: Node | undefined): void {
    if (id.type === "Identifier") this.#named.set(id.name, [...(this.#named.get(id.name) ?? []), { start: id.start, value }]);
  }

  resolve(node: Node): Node {
    const value = node.type === "Identifier" ? this.#named.get(node.name)?.findLast((each) => each.start < node.start)?.value : undefined;
    return value ? this.resolve(value) : node;
  }

  ms(given: Node): number | undefined {
    const node = this.resolve(given);
    if (node.type === "Literal") return typeof node.value === "number" ? node.value : undefined;
    if (node.type === "Identifier") return { WAIT_MS, TEST_MS }[node.name as string];
    if (node.type !== "BinaryExpression") return undefined;
    const [left, right] = [this.ms(node.left), this.ms(node.right)];
    if (left === undefined || right === undefined) return undefined;
    return { "+": left + right, "-": left - right, "*": left * right, "/": left / right }[node.operator as string];
  }
}

function limitOfCall(call: Node, values: Values): { name: string; least: "WAIT_MS" | "TEST_MS"; given: Node[] } | undefined {
  const name = nameOf(call.callee) || rootOf(call.callee);
  const least = name === "setConfig" || OF_A_TEST.test(rootOf(call.callee)) ? "TEST_MS" : OF_A_WAIT.test(name) || OF_A_PROCESS.test(name) ? "WAIT_MS" : undefined;
  if (!least) return undefined;
  const options = call.arguments.flatMap((argument: Node) => values.resolve(argument).properties ?? []);
  return { name, least, given: [...options.filter((each: Node) => TIMEOUT.test(each.key?.name ?? "")).map((each: Node) => each.value), ...call.arguments.slice(1).slice(-1)] };
}

function limitOfLoop(loop: Node, values: Values): number | undefined {
  const timers = within([loop.body, loop.update], (node) => node.type === "CallExpression" && TIMER.test(nameOf(node.callee)));
  const givesUp = loop.test?.type === "LogicalExpression" || within(loop.body, (node) => /^(?:Break|Return|Throw)Statement$/.test(node.type)).length > 0;
  if (!timers.length || !givesUp) return undefined;
  const counted = within(loop, (node) => node.type === "UpdateExpression").map((node) => node.argument.name);
  for (const { left, right } of within(loop, (node) => node.type === "BinaryExpression" && /^[<>]=?$/.test(node.operator))) {
    const other = readsClock(left) ? right : left;
    const deadline = readsClock(left) || readsClock(right) ? values.resolve(other) : undefined;
    if (deadline?.type === "BinaryExpression" && deadline.operator === "+" && readsClock(deadline.left)) return values.ms(deadline.right);
    const pause = timers[0]!.arguments.map((argument: Node) => values.ms(argument)).find((ms: number | undefined) => ms !== undefined);
    const tries = counted.includes(left.name) ? values.ms(right) : undefined;
    if (tries !== undefined && pause !== undefined) return tries * pause;
  }
  return undefined;
}

function shortTestLimits(program: unknown): Problem[] {
  const values = new Values(program);
  const found: Problem[] = [];
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      const { name, least, given } = limitOfCall(node, values) ?? {};
      for (const limit of given ?? []) {
        const ms = values.ms(limit);
        if (ms && ms < { WAIT_MS, TEST_MS }[least!]) found.push([limit.start, `${ms} ms for ${name}, less than ${least}`]);
      }
    }
    if (/^(?:For|While|DoWhile)Statement$/.test(node.type)) {
      const ms = limitOfLoop(node, values);
      if (ms !== undefined && ms < WAIT_MS) found.push([node.start, `${ms} ms for a loop that waits, less than WAIT_MS`]);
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
  {
    covers: (file: string) => file.startsWith("test/"),
    problems: shortTestLimits,
    advice:
      "A limit on a test, a hook, a process or a wait is there to end one that hangs, and a slow computer needs the time. Leave it out: test/support/patience.ts gives WAIT_MS or TEST_MS of test/support/limits.ts." +
      " Give a process WAIT_MS, and wait with vi.waitFor or with waitFor of test/support/gateway.ts, not with a loop. If the time is what the test checks, assert the order of what happens, or a lower bound from the schedule.",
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
