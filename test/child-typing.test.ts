import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type FakeReply, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

const bash = (command: string): FakeReply => ({ call: { name: "bash", arguments: { command } } });
const waitsFor = (file: string) => `until [ -e go-${file} ]; do sleep 0.1; done`;
const start = (name: string, how: string, where: string, place?: string) => ({
  name: "task",
  arguments: { action: "start", title: name, brief: `find ${name} (${how}) for ${where}`, ...(place ? { place } : {}) },
});

function child(request: FakeRequest): FakeReply {
  const [, name, how, where] = /find (\w+) \((\w+)\) for (\S+)/.exec(request.messages.find((message) => message.role === "user")!.content)!;
  const steps = request.messages.filter((message) => message.toolCalls).length;
  if (how === "outer") return steps === 0 ? { call: start("inner", "plain", where!) } : { text: "started inner" };
  if (how === "fails") return steps === 0 ? bash(waitsFor(name!)) : { fail: { status: 401, message: "the login expired" } };
  const woke = request.messages.some((message) => message.role === "tool" && message.content.includes("told the main agent"));
  return woke ? { text: `found ${name}` } : bash(`${waitsFor(name!)}; pots wake --note "found ${name} for ${where}"; echo told the main agent`);
}

function script(request: FakeRequest): FakeReply {
  if (isChild(request)) return child(request);
  const from = request.messages.findLastIndex((message) => message.role === "user");
  const wake = request.messages[from]!.content;
  const steps = request.messages.slice(from).filter((message) => message.toolCalls).length;
  const found = /^Note: found (\w+) for (\S+)/m.exec(wake);
  if (found) {
    const report = { call: { name: "send", arguments: { to: found[2]!, text: `report ${found[1]}` } } };
    if (found[1] !== "slowly") return steps === 0 ? report : { text: "told" };
    return [bash(waitsFor("report")), report, bash(waitsFor("end"))][steps] ?? { text: "told" };
  }
  if (wake.includes("be busy")) return steps === 0 ? bash(waitsFor("busy")) : { text: "was busy" };
  const asked = /research (\w+)(?: \((\w+)\))?(?: and (\w+) \((\w+)\))?( by address)?/.exec(wake);
  if (!asked) return { text: "nothing to do" };
  const [, message, thread = message!] = /message (test:#general\/[\w-]+)(?:, thread (test:#general\/[\w-]+))?/.exec(wake)!;
  if (steps === 0) return { call: { name: "send", arguments: { to: thread, text: `on ${asked[1]}` } } };
  if (steps > 1) return { text: "a child works on it" };
  const place = asked[5] ? thread : undefined;
  return { calls: [start(asked[1]!, asked[2] ?? "plain", thread, place), ...(asked[3] ? [start(asked[3], asked[4]!, thread, place)] : [])] };
}

interface Sign {
  readonly type: "show" | "stop";
  readonly to: string;
  readonly at: number;
}

async function setUp() {
  const model = await startFakeModel(script);
  const gateway = new TestGateway({ model });
  onTestFinished(async () => {
    await gateway.dispose();
    await model.close();
  });
  await gateway.start();
  const file = join(gateway.platformDir, "working.jsonl");
  const signs = (message: string): Sign[] =>
    (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []).map((line) => JSON.parse(line) as Sign).filter((sign) => sign.to === `test:#general/${message}`);
  const steps = (message: string) => signs(message).map((sign) => sign.type).filter((type, index, all) => type !== all[index - 1]);
  const goesOn = (message: string, since = Date.now()) => waitFor(() => signs(message).filter((sign) => sign.type === "show" && sign.at > since).length >= 2, { what: `the sign at ${message}, shown twice more` });
  const isOff = (message: string) => waitFor(() => steps(message).at(-1) === "stop", { what: `the end of the sign at ${message}` });
  const sent = (text: string) => gateway.sent().find((record) => record.text === text);
  const ask = async (text: string, name: string, thread?: string) => {
    const id = gateway.say("general", "alice", `@${ME} please research ${text}`, thread);
    await waitFor(() => sent(`on ${name}`) !== undefined, { what: `the answer about ${name}` });
    return thread ?? id;
  };
  return {
    gateway,
    file,
    signs,
    steps,
    goesOn,
    isOff,
    sent,
    ask,
    go: (name: string) => writeFileSync(join(gateway.botDir, "workspace", `go-${name}`), ""),
    ended: (id: string) => waitFor(async () => new RegExp(`^\\s*${id} .*(ended|failed|stopped)`, "m").test(await gateway.command("children")), { what: `the end of ${id}` }),
    complaints: () => gateway.output.filter((line) => String(line.message).startsWith("could not show that the bot works")),
  };
}

describe("typing while a child works", () => {
  it("is on again after the bot's answer, until the child has ended and the bot has told what it found", async () => {
    const { ask, go, goesOn, isOff, sent, signs, steps } = await setUp();
    const message = await ask("alpha", "alpha");
    await goesOn(message, sent("on alpha")!.at);
    expect(steps(message)).toEqual(["show", "stop", "show"]);
    go("alpha");
    await waitFor(() => sent("report alpha") !== undefined, { what: "the report" });
    await isOff(message);
    expect(steps(message)).toEqual(["show", "stop", "show", "stop"]);
    const all = signs(message).length;
    await pause(2_500);
    expect(signs(message)).toHaveLength(all);
  });

  it("is in each thread that has a child, and goes there when that thread's child has ended", async () => {
    const { ask, go, goesOn, isOff, signs, steps } = await setUp();
    const first = await ask("alpha", "alpha");
    await goesOn(first);
    const second = await ask("beta", "beta");
    await Promise.all([goesOn(first), goesOn(second)]);
    go("alpha");
    await isOff(first);
    await goesOn(second, signs(first).at(-1)!.at);
    expect(steps(first)).toEqual(["show", "stop", "show", "stop"]);
    expect(steps(second)).toEqual(["show", "stop", "show"]);
    go("beta");
    await isOff(second);
  });

  it("stays while one of two children in a thread works, also when that one is a child's own child", async () => {
    const { ask, ended, go, goesOn, isOff, sent, steps } = await setUp();
    const message = await ask("alpha (plain) and beta (outer)", "alpha");
    go("alpha");
    await waitFor(() => sent("report alpha") !== undefined, { what: "the report" });
    await Promise.all([ended("c1"), ended("c2")]);
    await goesOn(message);
    expect(steps(message)).toEqual(["show", "stop", "show"]);
    go("inner");
    await isOff(message);
    expect(sent("report inner")).toBeDefined();
  });

  it("is in the thread whose address is the child's place, while its report waits too, and stops before the report goes there", async () => {
    const { ask, ended, gateway, go, goesOn, sent, signs, steps } = await setUp();
    const root = gateway.say("general", "bob", "the release plan");
    await ask("slowly by address", "slowly", root);
    await goesOn(root);
    go("slowly");
    await ended("c1");
    await goesOn(root);
    go("report");
    await waitFor(() => sent("report slowly") !== undefined, { what: "the report" });
    await pause(2_500);
    expect(steps(root)).toEqual(["show", "stop", "show", "stop"]);
    expect(signs(root).at(-1)!.at).toBeLessThanOrEqual(sent("report slowly")!.at);
    expect(gateway.output.findLast((line) => /^agent (working|idle)$/.test(String(line.message)))!.message).toBe("agent working");
    go("end");
  });

  it("stays while a child's report waits for the bot, which is busy elsewhere", async () => {
    const { ask, ended, gateway, go, goesOn, isOff, sent, steps } = await setUp();
    const message = await ask("alpha", "alpha");
    await goesOn(message);
    gateway.say("ops", "carol", `@${ME} please be busy`);
    await waitFor(() => gateway.output.filter((line) => line.message === "agent working").length === 2, { what: "the other work" });
    go("alpha");
    await ended("c1");
    await pause(1_500);
    await goesOn(message);
    expect(sent("report alpha")).toBeUndefined();
    go("busy");
    await waitFor(() => sent("report alpha") !== undefined, { what: "the report" });
    await isOff(message);
    expect(steps(message)).toEqual(["show", "stop", "show", "stop"]);
  });

  it("goes with a child that fails and with one that is stopped", async () => {
    const { ask, gateway, go, goesOn, isOff, signs } = await setUp();
    const fails = await ask("alpha (fails)", "alpha");
    const stopped = await ask("beta", "beta");
    await Promise.all([goesOn(fails), goesOn(stopped)]);
    go("alpha");
    await isOff(fails);
    await goesOn(stopped);
    await gateway.command("children", "--stop", "c2");
    await isOff(stopped);
    const all = signs(fails).length + signs(stopped).length;
    await pause(2_500);
    expect(signs(fails).length + signs(stopped).length).toBe(all);
  });

  it("is not renewed by a killed gateway, and after its start is on again only where a child goes on", async () => {
    const { ask, file, gateway, go, goesOn, isOff } = await setUp();
    const over = await ask("alpha", "alpha");
    await goesOn(over);
    go("alpha");
    await isOff(over);
    const message = await ask("beta", "beta");
    await goesOn(message);
    await gateway.kill();
    rmSync(file);
    await pause(1_500);
    expect(existsSync(file)).toBe(false);
    await gateway.start();
    await goesOn(message);
    expect(readFileSync(file, "utf8")).not.toContain(over);
    go("beta");
    await isOff(message);
  });

  it("comes back after the chat app dropped requests, which the log says once", async () => {
    const { ask, complaints, gateway, go, goesOn, isOff } = await setUp();
    const message = await ask("alpha", "alpha");
    await goesOn(message);
    writeFileSync(join(gateway.platformDir, "refuse-working"), "");
    await pause(2_500);
    rmSync(join(gateway.platformDir, "refuse-working"));
    await goesOn(message);
    go("alpha");
    await isOff(message);
    expect(complaints()).toHaveLength(1);
  });
});
