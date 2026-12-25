import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { TEST_MS, WAIT_MS } from "../test/support/limits.ts";
import { checkedFiles } from "./comment-rules.ts";

type Node = { readonly type: string; readonly start: number } & Record<string, any>;
type Problem = readonly [at: number, what: string];

const REQUEST_MODULE = "src/core/request.ts";
const OF_A_TEST = /^(?:it|test|describe|(?:before|after)(?:All|Each))$/;
const OF_A_WAIT = /^(?:waitFor|waitUntil|poll)$/;

function calls(node: unknown): Node[] {
  if (!node || typeof node !== "object") return [];
  const inside = Object.values(node).flatMap(calls);
  return (node as Node).type === "CallExpression" ? [node as Node, ...inside] : inside;
}

const nameOf = (callee: Node): string => callee.property?.name ?? callee.name ?? "";
const rootOf = (callee: Node): string => callee.name ?? (callee.object || callee.callee ? rootOf(callee.object ?? callee.callee) : "");

const bareFetch = ({ callee, start }: Node): Problem[] => (callee.name === "fetch" ? [[start, "a bare fetch, which can wait without end"]] : []);

function shortLimit({ callee, arguments: given }: Node): Problem[] {
  const least = OF_A_TEST.test(rootOf(callee)) ? "TEST_MS" : OF_A_WAIT.test(nameOf(callee)) ? "WAIT_MS" : undefined;
  if (!least) return [];
  const named = given.flatMap(({ properties = [] }: Node) => properties).filter((each: Node) => each.key?.name === "timeout");
  return [...named.map((each: Node) => each.value), ...given.slice(1).slice(-1)]
    .filter(({ value }: Node) => typeof value === "number" && value < { TEST_MS, WAIT_MS }[least])
    .map(({ start, value }: Node) => [start, `${value} ms for ${nameOf(callee) || rootOf(callee)}, less than ${least}`]);
}

const RULES = [
  {
    covers: (file: string) => /^src\/(?:channels|core)\//.test(file) && file !== REQUEST_MODULE,
    problems: bareFetch,
    advice:
      `A chat app that does not answer holds up every later send to that place. Use request() of ${REQUEST_MODULE}, whose signal must hold a time limit: within(ms) or either(within(ms), signal).` +
      " For a file use its download(), which limits the wait for the answer to begin.",
  },
  {
    covers: (file: string) => file.startsWith("test/"),
    problems: shortLimit,
    advice:
      "A limit on a test, a hook or a wait is there to end one that hangs, and a slow computer needs the time. Leave it out: test/support/patience.ts gives WAIT_MS or TEST_MS of test/support/limits.ts." +
      " If the time is what the test checks, assert the order of what happens, or a lower bound from the schedule.",
  },
];

const files = checkedFiles().map((path) => ({ path, name: path.replaceAll("\\", "/") }));
for (const { covers, problems, advice } of RULES) {
  const found = files
    .filter(({ name }) => covers(name))
    .flatMap(({ path, name }) => {
      const text = readFileSync(path, "utf8");
      return calls(parseSync(path, text).program)
        .flatMap(problems)
        .map(([at, what]) => `${name}:${text.slice(0, at).split("\n").length}: ${what}`);
    });
  if (!found.length) continue;
  console.error(`${found.join("\n")}\n\n${advice}\n`);
  process.exitCode = 1;
}
