import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { platformFile } from "../src/channels/test/index.ts";
import { type FakeModel, type FakeReply, type FakeRequest, isChild, newTexts, startFakeModel, wakeLine, wakes } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

const isJudge = (request: FakeRequest) => request.system.startsWith("You judge events");

function script(request: FakeRequest): FakeReply {
  if (isJudge(request)) {
    const texts = newTexts(request);
    const score = texts.some((text) => /pricing/i.test(text)) ? 0.9 : texts.some((text) => /maybe/i.test(text)) ? 0.6 : 0.1;
    return { text: JSON.stringify({ related: score > 0.5 ? 0.9 : 0.1, respond: score }) };
  }
  const last = request.messages.at(-1);
  if (isChild(request)) {
    const slow = request.messages.some((message) => message.role === "user" && message.content.includes("wait for go first"));
    const wait = slow ? "until [ -e go ]; do sleep 0.2; done; " : "";
    const again = request.messages.some((message) => message.role === "user" && message.content.includes("look again"));
    if (last?.role === "user") return { call: { name: "bash", arguments: { command: `${wait}pots wake --note "the answer is ${again ? 43 : 42}"` } } };
    return { text: "told the main agent" };
  }
  const wake = request.messages.findLast((message) => message.role === "user" && message.content.startsWith("[wake]"))?.content ?? "";
  const place = /\b[a-z0-9][a-z0-9-]*:#[\w-]+/.exec(wake)?.[0] ?? "test:#general";
  const went = request.messages.some((message) => message.role === "tool" && message.content.includes("went"));
  const sent = request.messages.filter((message) => message.toolCalls?.includes("send")).length;
  const waitForGo = { call: { name: "bash", arguments: { command: "until [ -e go ]; do sleep 0.2; done; echo went" } } };
  if (last?.role === "user" && last.content.includes("stay quiet")) return { text: "nothing to say" };
  if (wake.includes("wait for go")) {
    if (!went) return last?.role === "tool" && !last.content.includes("went") ? { text: "waiting" } : waitForGo;
    const to = wake.includes("write to me") ? "test:@alice" : place;
    return sent === 0 ? { call: { name: "send", arguments: { to, text: "done" } } } : { text: "done" };
  }
  if (wake.includes("answer natively")) {
    const posted = request.messages.some((message) => message.toolCalls?.includes("call"));
    if (!posted) return { call: { name: "call", arguments: { channel: "test", method: "post", params: { to: place, text: "a photo" } } } };
    return went ? { text: "done" } : waitForGo;
  }
  if (wake.includes("send first")) {
    if (sent === 0) return { call: { name: "send", arguments: { to: place, text: "on it" } } };
    return went ? { text: "done" } : waitForGo;
  }
  if (last?.role !== "user") return { text: "done" };
  const twice = request.messages.some((message) => message.role === "user" && message.content.includes("research twice"));
  if (wake.startsWith("[wake] wake from your child") && twice && wake.includes("the answer is 42")) {
    return { call: { name: "task", arguments: { action: "start", title: "research again", brief: "look again, then tell" } } };
  }
  if (wake.startsWith("[wake] wake from your child")) {
    return { call: { name: "send", arguments: { to: "test:#general", text: `report: ${/^Note: (.*)/m.exec(wake)?.[1] ?? "?"}` } } };
  }
  if (wake.includes("stay quiet")) return { text: "nothing to say" };
  if (wake.includes("research slowly")) return { call: { name: "task", arguments: { action: "start", title: "research", brief: "wait for go first, then find it and tell" } } };
  if (wake.includes("research and tell") || wake.includes("research twice")) return { call: { name: "task", arguments: { action: "start", title: "research", brief: "find it and tell" } } };
  return { call: { name: "send", arguments: { to: place, text: `ack: ${wakeLine(wake)}` } } };
}

let model: FakeModel;
let gateway: TestGateway;

async function setUp(options: { judge?: string; modelDelayMs?: number } = {}): Promise<void> {
  model = await startFakeModel(script, { delayMs: options.modelDelayMs ?? 0 });
  gateway = new TestGateway({ model, judge: options.judge ?? "off", settings: { judgeThreshold: 0.5 } });
  await gateway.start();
}

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

interface Sign {
  readonly type: "show" | "stop";
  readonly to: string;
  readonly at: number;
}

function signs(): Sign[] {
  const file = join(gateway.platformDir, "working.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Sign);
}

function steps(): string[] {
  const out: string[] = [];
  for (const sign of signs()) {
    const step = `${sign.type} ${sign.to}`;
    if (out.at(-1) !== step) out.push(step);
  }
  return out;
}

function click(place: string, person: string, message: string): void {
  appendFileSync(platformFile(gateway.platformDir), `${JSON.stringify({ id: `e-${randomUUID()}`, at: Date.now(), type: "interaction", place, person, message, text: "clicked Approve" })}\n`);
}

const go = () => writeFileSync(join(gateway.botDir, "workspace", "go"), "");
const stopped = () => steps().at(-1)?.startsWith("stop") === true;

describe("typing while the bot works", { timeout: 60_000 }, () => {
  it("shows on the message that mentions the bot while it works, and stops when it sends there", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please wait for go`);
    await waitFor(() => signs().length >= 3, { what: "the sign, shown again" });
    expect(gateway.sent()).toEqual([]);
    go();
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the reply and the stop" });
    expect(steps()).toEqual([`show test:#general/${id}`, `stop test:#general/${id}`]);
    const reply = gateway.sent()[0]!;
    expect(signs().filter((sign) => sign.type === "show").at(-1)!.at).toBeLessThanOrEqual(reply.at);
    await pause(1_500);
    expect(steps()).toHaveLength(2);
  });

  it("shows for a DM and for a click on the bot's button, in a thread on its first message", async () => {
    await setUp();
    const dm = gateway.say("dm-alice", "alice", "hi there");
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the DM's reply" });
    expect(steps()).toEqual([`show test:#dm-alice/${dm}`, `stop test:#dm-alice/${dm}`]);

    const root = gateway.say("general", "bob", "the release plan");
    const reply = gateway.say("general", "bob", `@${ME} thoughts?`, root);
    await waitFor(() => gateway.sent().length === 2 && stopped(), { what: "the thread's reply" });
    expect(steps().slice(2)).toEqual([`show test:#general/${root}`, `stop test:#general/${root}`]);
    expect(reply).toBeDefined();

    click("ops", "carol", "m-42");
    await waitFor(() => gateway.sent().length === 3 && stopped(), { what: "the click's reply" });
    expect(steps().slice(4)).toEqual(["show test:#ops/m-42", "stop test:#ops/m-42"]);
  });

  it("stops when the run ends without a send", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please stay quiet`);
    await waitFor(() => stopped(), { what: "the stop" });
    expect(steps()).toEqual([`show test:#general/${id}`, `stop test:#general/${id}`]);
    expect(gateway.sent()).toEqual([]);
  });

  it("shows when the judge finds an answer very likely, not when it is only likely, and never without a place", async () => {
    await setUp({ judge: "main" });
    gateway.say("random", "bob", "maybe we should look at this");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply to the likely one" });
    expect(gateway.sent()[0]!.place).toBe("random");
    const pricing = gateway.say("general", "alice", "the pricing page shows the old prices");
    await waitFor(() => gateway.sent().length === 2 && stopped(), { what: "the reply to the very likely one" });
    expect(steps()).toEqual([`show test:#general/${pricing}`, `stop test:#general/${pricing}`]);

    gateway.pots("wake", "--note", "check the build");
    await waitFor(() => wakes(model).some((text) => text.includes("check the build")), { what: "the timed wake" });
    await pause(2_000);
    expect(steps()).toHaveLength(2);
  });

  it("shows nothing for a message that comes to the bot only because it has no judge", async () => {
    await setUp();
    gateway.say("random", "bob", "anyone up for lunch?");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    await pause(1_500);
    expect(signs()).toEqual([]);
  });

  it("goes on where a child works, through its wake, until the bot sends what it found", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please research and tell`);
    await waitFor(() => gateway.sent().some((record) => record.text === "report: the answer is 42") && stopped(), { what: "the report" });
    expect(steps()).toEqual([`show test:#general/${id}`, `stop test:#general/${id}`]);
  });

  it("moves to a new mention in the place while the bot works, but not to a message without one", async () => {
    await setUp();
    const first = gateway.say("general", "alice", `@${ME} please wait for go`);
    await waitFor(() => signs().length >= 1, { what: "the sign" });
    gateway.say("general", "bob", "unrelated chatter");
    await waitFor(() => wakes(model).length >= 1 && gateway.query("SELECT 1 FROM bot_wakes WHERE reason = 'steer'").length === 1, { what: "the steer" });
    await pause(1_500);
    expect(steps()).toEqual([`show test:#general/${first}`]);
    const second = gateway.say("general", "bob", `@${ME} one more thing`);
    const [off, on] = [`stop test:#general/${first}`, `show test:#general/${second}`];
    await waitFor(() => steps().includes(off) && steps().includes(on), { what: "the sign on the new mention only" });
    expect(steps().slice(steps().indexOf(off))).not.toContain(`show test:#general/${first}`);
    expect(steps()).not.toContain(`stop test:#general/${second}`);
    go();
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the reply" });
    expect(steps().at(-1)).toBe(`stop test:#general/${second}`);
  });

  it("stops when the bot answers with a platform call instead of send, while its run goes on", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please answer natively`);
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the post and the stop" });
    expect(steps()).toEqual([`show test:#general/${id}`, `stop test:#general/${id}`]);
    expect(signs().find((sign) => sign.type === "stop")!.at).toBeLessThanOrEqual(gateway.sent()[0]!.at);
    await pause(2_000);
    expect(steps()).toHaveLength(2);
    expect(gateway.output.some((line) => line.message === "agent idle")).toBe(false);
    go();
  });

  it("stops before a reply sent to the person, not to the place, as before one sent to the place", async () => {
    await setUp();
    const dm = gateway.say("dm-alice", "alice", "please wait for go, then write to me");
    await waitFor(() => signs().length >= 2, { what: "the sign, shown again" });
    go();
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the reply and the stop" });
    const reply = gateway.sent()[0]!;
    expect(reply.place).toBe("dm-alice");
    expect(steps()).toEqual([`show test:#dm-alice/${dm}`, `stop test:#dm-alice/${dm}`]);
    expect(signs().find((sign) => sign.type === "stop")!.at).toBeLessThanOrEqual(reply.at);
  });

  it("goes on when an old message of the bot's with the same time as the mention comes into the log late", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please wait for go`);
    await waitFor(() => signs().length >= 1, { what: "the sign" });
    const at = gateway.records().find((record) => record.id === id)!.at;
    appendFileSync(platformFile(gateway.platformDir), `${JSON.stringify({ id: `m-${randomUUID()}`, at, type: "message", place: "general", person: ME, text: "an old answer" })}\n`);
    await waitFor(() => gateway.query("SELECT 1 FROM gw_messages WHERE text = 'an old answer'").length === 1, { what: "the old message in the log" });
    await pause(2_000);
    expect(steps()).toEqual([`show test:#general/${id}`]);
    go();
    await waitFor(() => gateway.sent().length === 2 && stopped(), { what: "the reply" });
  });

  it("goes on when an old message of the bot's comes into the log late, as a replay does", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please wait for go`);
    await waitFor(() => signs().length >= 1, { what: "the sign" });
    appendFileSync(
      platformFile(gateway.platformDir),
      `${JSON.stringify({ id: `m-${randomUUID()}`, at: Date.now() - 60_000, type: "message", place: "general", person: ME, text: "an old answer" })}\n`,
    );
    await waitFor(() => gateway.query("SELECT 1 FROM gw_messages WHERE text = 'an old answer'").length === 1, { what: "the old message in the log" });
    const before = signs().length;
    await pause(2_500);
    expect(steps()).toEqual([`show test:#general/${id}`]);
    expect(signs().length).toBeGreaterThan(before);
    go();
    await waitFor(() => gateway.sent().length === 2 && stopped(), { what: "the reply" });
  });

  it("shows a child's wake on the message the child was started for, not on a newer one in the place", async () => {
    await setUp();
    const at = (message: string) => signs().filter((sign) => sign.to === `test:#general/${message}`).map((sign) => sign.type).filter((type, index, all) => type !== all[index - 1]);
    const first = gateway.say("general", "alice", `@${ME} please research slowly`);
    await waitFor(() => gateway.output.some((line) => line.message === "agent idle"), { what: "the first run's end" });
    const second = gateway.say("general", "bob", `@${ME} please stay quiet`);
    await waitFor(() => steps().includes(`stop test:#general/${second}`), { what: "the second run's end" });
    go();
    await waitFor(() => gateway.sent().some((record) => record.text === "report: the answer is 42") && at(first).at(-1) === "stop", { what: "the report" });
    expect(at(first)).toEqual(["show", "stop"]);
    expect(at(second)).toEqual(["show", "stop"]);
  });

  it("keeps the message for a child that the bot starts when an earlier child's report wakes it", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} please research twice`);
    await waitFor(() => gateway.sent().some((record) => record.text === "report: the answer is 43") && stopped(), { what: "the second report" });
    expect(new Set(signs().map((sign) => sign.to))).toEqual(new Set([`test:#general/${id}`]));
  });

  it("does not hold up the reply when the platform refuses, and says so once", async () => {
    await setUp({ modelDelayMs: 1_500 });
    writeFileSync(join(gateway.platformDir, "refuse-working"), "");
    gateway.say("general", "alice", `@${ME} please answer`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(signs()).toEqual([]);
    expect(gateway.output.filter((line) => line.message === "could not show that the bot works; asks again, each time after a longer wait")).toHaveLength(1);
  });
});

describe("typing after a restart", { timeout: 90_000 }, () => {
  it("shows again where people still wait when the bot goes on with the run", async () => {
    await setUp({ modelDelayMs: 3_000 });
    const id = gateway.say("general", "alice", `@${ME} please answer`);
    await waitFor(() => signs().length >= 1, { what: "the sign" });
    await gateway.kill();
    rmSync(join(gateway.platformDir, "working.jsonl"));
    await gateway.start();
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the reply after the restart" });
    expect(steps()).toEqual([`show test:#general/${id}`, `stop test:#general/${id}`]);
  });

  it("shows again on the newest mention, also one the run had not taken in yet, and keeps no row of what is over", async () => {
    await setUp();
    const first = gateway.say("general", "alice", `@${ME} please wait for go`);
    await waitFor(() => signs().length >= 1, { what: "the sign" });
    const second = gateway.say("general", "bob", `@${ME} one more thing`);
    await waitFor(() => steps().length === 3, { what: "the sign on the new mention" });
    await gateway.kill();
    rmSync(join(gateway.platformDir, "working.jsonl"));
    await gateway.start();
    await waitFor(() => signs().length >= 1, { what: "the sign after the restart" });
    expect(steps()[0]).toBe(`show test:#general/${second}`);
    go();
    await waitFor(() => gateway.sent().length >= 1 && stopped() && gateway.output.some((line) => line.message === "agent idle"), { what: "the reply" });
    expect(steps().every((step) => step.endsWith(`/${second}`))).toBe(true);
    expect(first).toBeDefined();
    expect(gateway.query("SELECT submission FROM bot_working")).toEqual([]);
  });

  it("does not show again where the bot sent before the restart", async () => {
    await setUp({ modelDelayMs: 2_000 });
    gateway.say("general", "alice", `@${ME} please send first`);
    await waitFor(() => gateway.sent().length === 1 && stopped(), { what: "the first reply" });
    await gateway.kill();
    rmSync(join(gateway.platformDir, "working.jsonl"));
    await gateway.start();
    await waitFor(() => gateway.output.some((line) => line.message === "agent working"), { what: "the run to go on" });
    await pause(2_000);
    expect(signs()).toEqual([]);
    go();
  });
});
