import { existsSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { botPaths } from "../src/bot/definition.ts";
import { agentRequests, type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { ME, TestGateway, waitFor } from "./support/gateway.ts";

const SHOUTER = fileURLToPath(new URL("./support/mcp-server.ts", import.meta.url));

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

type Answer = { ok: true; result: unknown } | { ok: false; error: string; code?: string };

function ask(method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath: botPaths(gateway.botDir).socket, method, path }, (response) => {
      let text = "";
      response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      response.on("end", () => resolve(JSON.parse(text) as Answer));
    });
    call.on("error", reject);
    call.end(body === undefined || typeof body === "string" ? body : JSON.stringify(body));
  });
}
const call = (name: string, args: object) => ask("POST", "/tools/call", { name, arguments: args });
const task = async (args: object): Promise<string> => {
  const answer = await call("task", args);
  if (!answer.ok) throw new Error(answer.error);
  return String(answer.result);
};

const UNTIL_GO = "until [ -e go ]; do sleep 0.2; done";
function script(from: FakeRequest): FakeReply {
  const last = from.messages.at(-1)!;
  if (isChild(from)) {
    if (last.role !== "user") return { text: "painted" };
    return last.content.includes("paint") ? { call: { name: "bash", arguments: { command: UNTIL_GO } } } : { text: `heard: ${last.content}` };
  }
  if (last.role === "user" && last.content.includes("hold on")) return { call: { name: "codemode", arguments: { code: `return await tools.bash({ command: ${JSON.stringify(UNTIL_GO)} });` } } };
  return { text: "ok" };
}
const mains = () => agentRequests(model).filter((each) => !isChild(each));
const childTexts = () => agentRequests(model).filter(isChild).flatMap((each) => each.messages.filter((message) => message.role === "user").map((message) => message.content));
const go = () => writeFileSync(join(gateway.botDir, "workspace", "go"), "");
const setUp = async () => {
  model = await startFakeModel(script);
  gateway = new TestGateway({ model });
};

describe("the bot's tools for an app", { timeout: 90_000 }, () => {
  it("are those the bot has, also those of an MCP server added while it runs, with no route for each", async () => {
    await setUp();
    await gateway.start();
    const names = async () => {
      const answer = await ask("GET", "/tools");
      return answer.ok ? (answer.result as { tools: { name: string }[] }).tools.map((tool) => tool.name).sort() : answer.error;
    };
    const own = ["bash", "call", "edit", "find", "grep", "react", "read", "screen", "send", "task", "write"];
    const inScripts = ["pi.codemode.models.classify", "pi.codemode.models.generateImages"];
    expect(await names()).toEqual([...own, ...inScripts].sort());
    writeFileSync(join(gateway.home, "pi", "mcp.json"), JSON.stringify({ mcpServers: { shouter: { command: process.execPath, args: [SHOUTER] } } }));
    expect(await names()).toEqual(expect.arrayContaining([...own, "mcp__shouter__shout"]));
    expect(await call("mcp__shouter__shout", { text: "hello" })).toEqual({ ok: true, result: { content: [expect.objectContaining({ text: expect.stringMatching(/^HELLO!/) })] } });
  });

  it("start a child, give it a message and wait for it with no turn of the bot, which finds in its next one what the app did", async () => {
    await setUp();
    await gateway.start();
    expect(await task({ action: "start", title: "Wall", brief: "paint it red" })).toMatch(/^Started c1 \("Wall"\), model /);
    await waitFor(async () => (await task({ action: "list" })).includes(UNTIL_GO), { what: "the child's command" });
    expect(await task({ action: "send", child: "c1", message: "use blue" })).toMatch(/^Sent to c1; it takes the message when its current tool calls end\./);
    expect(await task({ action: "interrupt", child: "c1" })).toMatch(/^Interrupted c1: ended its bash, /);
    expect(await task({ action: "wait", children: ["c1"] })).toContain("All of them ended: c1.");
    expect(await task({ action: "result", child: "c1" })).toMatch(/painted|heard: \[message from an app on this computer\]\nuse blue/);
    expect(childTexts()[0]).toBe("[brief from an app on this computer; you are child c1]\npaint it red");
    expect(childTexts()).toContain("[message from an app on this computer]\nuse blue");
    expect(await task({ action: "stop", child: "c1" })).toMatch(/^Stopped c1/);
    expect(mains()).toEqual([]);

    gateway.say("general", "alice", `@${ME} how is the wall?`);
    await waitFor(() => mains().length > 0, { what: "the bot's turn" });
    const told = mains()[0]!.messages.filter((message) => message.role === "user").map((message) => message.content);
    expect(told.slice(0, 4)).toEqual([
      '[an app on this computer started your child c1 "Wall" with this brief]\npaint it red',
      '[an app on this computer sent your child c1 "Wall" this message]\nuse blue',
      expect.stringMatching(/^\[an app on this computer asked for an interrupt of your child c1 "Wall"\]\nInterrupted c1: /),
      '[an app on this computer stopped your child c1 "Wall"]',
    ]);
    expect(told[4]).toContain("how is the wall?");
  });

  it("stop a child in the middle of its work, also one that the app waits for", async () => {
    await setUp();
    await gateway.start();
    await task({ action: "start", title: "Wall", brief: "paint it red" });
    await waitFor(async () => (await task({ action: "list" })).includes(UNTIL_GO), { what: "the child's command" });
    const waited = task({ action: "wait", children: ["c1"] });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await task({ action: "stop", child: "c1" })).toMatch(/^Stopped c1/);
    expect(await waited).toContain("It was stopped before it gave a final message.");
    expect(await task({ action: "list" })).toMatch(/^c1 "Wall": stopped/);
    gateway.say("general", "alice", `@${ME} how is the wall?`);
    await waitFor(() => mains().length > 0, { what: "the bot's turn" });
    expect(mains()[0]!.messages.map((message) => message.content)).toContain('[an app on this computer stopped your child c1 "Wall"]');
  });

  it("tell the bot that an app stopped its child also when the gateway dies in the middle of the stop", async () => {
    const childReply = Promise.withResolvers<FakeReply>();
    model = await startFakeModel((request) => (isChild(request) ? childReply.promise : script(request)));
    gateway = new TestGateway({ model });
    try {
      await gateway.start();
      await task({ action: "start", title: "Wall", brief: "paint it red" });
      await waitFor(() => agentRequests(model).some(isChild), { what: "the child's unanswered model request" });
      gateway.crashAfterNextChildStop();
      await expect(task({ action: "stop", child: "c1" })).rejects.toThrow();
      await gateway.exited();
      await gateway.start();
      await waitFor(async () => (await task({ action: "stop", child: "c1" })).includes("was stopped before"), { what: "the end of the stop" });
      gateway.say("general", "alice", `@${ME} how is the wall?`);
      await waitFor(() => mains().length > 0, { what: "the bot's turn" });
      expect(mains()[0]!.messages.filter((message) => message.content.startsWith("[an app on this computer stopped"))).toHaveLength(1);
    } finally {
      childReply.resolve({ text: "painted" });
    }
  });

  it("say when a call was not made, and give an answer a tool made, also for a command that failed", async () => {
    await setUp();
    await gateway.start();
    expect(await call("task", { action: "send", child: "c9", message: "hello" })).toEqual({ ok: false, code: "not-made", error: "No child c9." });
    expect(await call("task", { action: "fly" })).toEqual({ ok: false, code: "not-made", error: expect.stringContaining("action") });
    expect(await call("fly", {})).toEqual({ ok: false, code: "not-made", error: expect.stringContaining("fly") });
    expect(await call("bash", { command: "echo half > half; sleep 20", timeout: 1 })).toEqual({ ok: false, error: expect.stringContaining("timed out") });
    expect(existsSync(join(gateway.botDir, "workspace", "half"))).toBe(true);
    expect(await call("send", { to: "nowhere", text: "hello" })).toEqual({ ok: false, error: expect.any(String) });
    expect(await ask("POST", "/tools/call", { name: "task", arguments: ["list"] })).toEqual({ ok: false, code: "not-made", error: '"arguments" must be an object' });
    expect(await ask("POST", "/tools/call", { arguments: { action: "list" } })).toEqual({ ok: false, code: "not-made", error: '"name" is required' });
    expect(await ask("POST", "/tools/call", '{"name": "task", "arguments": ')).toEqual({ ok: false, code: "not-made", error: expect.stringContaining("JSON") });
    expect(await call("bash", { command: "echo no; exit 3" })).toEqual({ ok: true, result: expect.objectContaining({ output: expect.stringContaining("no"), exitCode: 3 }) });
    expect(mains()).toEqual([]);
  });

  it("work while the bot is busy, and a child that an app starts then has no place of the bot's", async () => {
    await setUp();
    await gateway.start();
    gateway.say("general", "alice", `@${ME} hold on`);
    await waitFor(() => mains().length > 0, { what: "the bot's turn" });
    expect(await task({ action: "start", title: "Aside", brief: "say hi" })).not.toContain("for test:");
    expect(await task({ action: "wait", children: ["c1"] })).toContain("heard: [brief from an app on this computer; you are child c1]\nsay hi");
    const children = await ask("GET", "/children");
    expect(children.ok && (children.result as { children: object[] }).children).toEqual([expect.not.objectContaining({ place: expect.anything() })]);
    expect(existsSync(join(gateway.botDir, "workspace", "go"))).toBe(false);
    go();
    await waitFor(() => mains().length > 1, { what: "the bot's next step" });
    expect(mains()[1]!.messages.some((message) => message.content.startsWith('[an app on this computer started your child c1 "Aside"'))).toBe(true);
  });

  it("leave nothing half done in the way when the gateway stops during a call", async () => {
    await setUp();
    await gateway.start();
    const cut = call("bash", { command: UNTIL_GO }).then(
      () => "answered",
      () => "cut",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await gateway.stop();
    expect(await cut).toBe("cut");
    await gateway.start();
    expect(await call("bash", { command: "echo back" })).toEqual({ ok: true, result: expect.objectContaining({ output: expect.stringContaining("back") }) });
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => mains().length > 0, { what: "the bot's turn" });
  });
});
