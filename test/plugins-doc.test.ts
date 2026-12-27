import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeModel, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { BOT, ME, TestGateway, waitFor } from "./support/gateway.ts";

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
});

const page = readFileSync("docs/plugins.md", "utf8").replaceAll("\r\n", "\n");

const fieldsOf = (path: string) => {
  const table = /\n\| Field [\s\S]*?\n\n/.exec(page.slice(page.indexOf(`**\`GET ${path}\`**`)))![0];
  return table.split("\n").flatMap((row) => [...(row.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map(([, name]) => name!));
};

async function ask(path: string): Promise<Record<string, unknown>> {
  const program = /```js\n([\s\S]*?)```/.exec(page)![1]!.replace('"ada"', JSON.stringify(BOT)).replace('"/children"', JSON.stringify(path));
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", program], { env: { ...process.env, POTS_HOME: gateway.home } });
  return JSON.parse(stdout) as Record<string, unknown>;
}

const missing = (path: string, answer: Record<string, unknown>) => fieldsOf(path).filter((field) => field.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], answer) === undefined);

const go = () => join(gateway.botDir, "workspace", "go");

function script(request: FakeRequest) {
  const last = request.messages.at(-1);
  if (isChild(request)) return existsSync(go()) ? { text: "done" } : { call: { name: "bash", arguments: { command: "echo halfway; until [ -e go ]; do sleep 0.2; done" } } };
  return last?.role === "user" && last.content.includes("start it") ? { call: { name: "task", arguments: { action: "start", title: "Count", brief: "count" } } } : { text: "ok" };
}

describe("docs/plugins.md", { timeout: 90_000 }, () => {
  it("has a program that reads what a bot and its child do, and names the fields that are there", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} start it`);
    const child = async () => ((await ask("/children")) as { children: Record<string, unknown>[] }).children[0];

    const working = { tool: "bash", command: expect.stringContaining("echo halfway") as string, since: expect.any(Number) as number, output: expect.objectContaining({ line: "halfway" }) as object };
    await waitFor(async () => JSON.stringify(await child())?.includes('"line":"halfway"') ?? false, { what: "the child's output" });
    expect(await child()).toMatchObject({ id: "c1", title: "Count", activity: { calls: [working] } });
    expect(missing("/children", (await child())!)).toEqual(["model", "parent", "endedAt", "failed", "stoppedAt"]);
    expect(await ask("/status")).toMatchObject({ id: BOT, name: "Coworker", model: "fake/coworker", busy: false, children: 1, channels: [{ id: "test" }] });
    expect(missing("/status", await ask("/status"))).toEqual(["busySince", "waiting"]);

    writeFileSync(go(), "");
    await waitFor(async () => (await child())?.endedAt !== undefined, { what: "the child's end" });
    expect(missing("/children", (await child())!)).toEqual(["model", "parent", "since", "failed", "stoppedAt", "activity.calls"]);
  });
});
