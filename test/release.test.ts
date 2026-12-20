import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { isNewer, releaseNote } from "../src/core/release.ts";
import { VERSION } from "../src/core/version.ts";
import { type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel, wakes } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";

let model: FakeModel | undefined;
let gateway: TestGateway | undefined;
let registry: Server | undefined;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  await new Promise((resolve) => (registry ? registry.close(resolve) : resolve(undefined)));
  gateway = model = registry = undefined;
});

async function fakeRegistry(latest: () => string): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  registry = createServer((request, response) => {
    asked.push(request.url ?? "");
    if (request.url !== "/pi-durable-bot/latest") return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "pi-durable-bot", version: latest() }));
  });
  await new Promise<void>((resolve) => registry!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`, asked };
}

const newer = (by: number) => VERSION.replace(/^(\d+)\.(\d+)\.(\d+).*$/, (_, major: string, minor: string, patch: string) => `${major}.${minor}.${Number(patch) + by}`);

const pickup = "Pots has a private note";

function takeNote(request: FakeRequest): FakeReply {
  const last = request.messages.at(-1)!;
  if (last.role !== "user" || !last.content.includes(pickup)) return { text: "done" };
  if (last.content.includes("a colleague")) {
    const [, content, path] = /writing just "(\w+)" to (.+)\./.exec(last.content)!;
    return { call: { name: "write", arguments: { path, content } } };
  }
  const [, path] = /, read (.+release-notice\.json)\./.exec(last.content)!;
  return { call: { name: "read", arguments: { path } } };
}

const notesRead = () => model!.requests.map((r) => r.messages.at(-1)!).filter((m) => m.role === "tool" && m.content.includes("What changed:")).map((m) => m.content);

describe("a new release of Pots", { timeout: 90_000 }, () => {
  it("compares versions as semver does", () => {
    expect(isNewer("0.9.10", "0.9.9")).toBe(true);
    expect(isNewer("0.10.0", "0.9.12")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
    expect(isNewer("0.9.9", "0.9.9")).toBe(false);
    expect(isNewer("0.9.9", "0.9.10")).toBe(false);
    expect(isNewer("0.10.0", "0.10.0-beta.2")).toBe(true);
    expect(isNewer("0.10.0-beta.2", "0.10.0")).toBe(false);
    expect(isNewer("0.10.0-beta.10", "0.10.0-beta.9")).toBe(true);
    expect(isNewer("0.10.0-beta.1", "0.9.12")).toBe(true);
    expect(isNewer("not a version", "0.9.9")).toBe(false);
  });

  it("leaves a single note in a DM, even across restarts and more releases, while status stays current", async () => {
    let latest = newer(1);
    const npm = await fakeRegistry(() => latest);
    model = await startFakeModel(takeNote);
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm" && line.version === latest), { what: "the release check" });
    expect(await gateway.command("status")).toContain(`Pots ${VERSION} is running. Update available: ${latest}`);
    await gateway.command("wake", "--note", "a timer");
    await waitFor(() => wakes(model!).some((text) => text.includes("a timer")), { what: "the timer wake" });
    gateway.say("group-project", "alice", "@bot hello");
    await waitFor(() => wakes(model!).some((text) => text.includes("@bot hello")), { what: "the group wake" });
    expect(wakes(model).join("\n")).not.toMatch(/Pots has a private note|is out; this computer runs/);

    gateway.say("dm-alice", "alice", "our chat");
    await waitFor(() => wakes(model!).some((text) => text.includes("our chat")), { what: "the DM" });
    expect(wakes(model).at(-1)).toContain(pickup);
    await waitFor(() => notesRead().length === 1, { what: "the bot opening the note" });
    expect(notesRead()[0]).toContain(`Pots ${latest} is available. This computer runs ${VERSION}. What changed: https://github.com/Crokily/pi-durable-bot/blob/v${latest}/CHANGELOG.md`);
    expect(notesRead()[0]).toContain("offer it once in passing");
    expect(model.requests.at(-1)!.system).toContain("Install only the version the person who runs Pots here agrees to.");
    gateway.say("dm-alice", "alice", "not now");
    await waitFor(() => wakes(model!).some((text) => text.includes("not now")), { what: "a second DM" });
    await gateway.stop();
    latest = newer(2);
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm" && line.version === latest), { what: "the next release" });
    expect(await gateway.command("status")).toContain(`Update available: ${latest}`);
    gateway.say("dm-alice", "alice", "after the restart");
    await waitFor(() => wakes(model!).some((text) => text.includes("after the restart")), { what: "the wake after the restart" });
    expect(wakes(model).filter((text) => text.includes(pickup))).toHaveLength(1);
    expect(npm.asked.every((url) => url === "/pi-durable-bot/latest")).toBe(true);
  });

  it("gives one note to two bots woken together, not a second one when the other bot gets a DM", async () => {
    const npm = await fakeRegistry(() => newer(1));
    model = await startFakeModel(takeNote);
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    cpSync(gateway.botDir, join(gateway.home, "bots", "second"), { recursive: true });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
    gateway.say("dm-alice", "alice", "same instant");
    await waitFor(() => wakes(model!).filter((text) => text.includes("same instant")).length === 2, { what: "both DMs" });
    expect(wakes(model).filter((text) => text.includes(pickup))).toHaveLength(1);
    await waitFor(() => notesRead().length === 1, { what: "only one note" });
    expect(notesRead()[0]).toMatch(/Bots running here: (?:coworker, second|second, coworker)\./);
    gateway.say("dm-bob", "bob", "another DM");
    await waitFor(() => wakes(model!).filter((text) => text.includes("another DM")).length === 2, { what: "both bots again" });
    expect(wakes(model).filter((text) => text.includes(pickup))).toHaveLength(1);
    expect((await gateway.command("status")).match(/Update available:/g)).toHaveLength(1);
  });

  it("lets a team bot return an unopened note so the next bot can take it in the right DM", async () => {
    const npm = await fakeRegistry(() => newer(1));
    model = await startFakeModel(takeNote);
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    const team = join(gateway.home, "bots", "team");
    cpSync(gateway.botDir, team, { recursive: true });
    const def = JSON.parse(readFileSync(join(team, "bot.json"), "utf8"));
    const dir = join(gateway.home, "team");
    mkdirSync(dir);
    def.channels[0].dir = dir;
    writeFileSync(join(team, "bot.json"), JSON.stringify(def));
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
    const colleague = (id: string) => writeFileSync(join(dir, "platform.jsonl"), `${JSON.stringify({ type: "message", at: Date.now(), id, person: "bob", place: "dm-bob", text: `a colleague ${id}` })}\n`, { flag: "a" });
    colleague("first");
    await waitFor(() => wakes(model!).length >= 1, { what: "the colleague's message" });
    expect(wakes(model)[0]).toContain(pickup);
    await waitFor(() => existsSync(join(gateway!.home, "release-pass")), { what: "the team bot giving the note back" });
    colleague("again");
    await waitFor(() => wakes(model!).some((text) => text.includes("a colleague again")), { what: "another message from the colleague" });
    expect(wakes(model).at(-1)).not.toContain(pickup);
    expect(notesRead()).toHaveLength(0);
    gateway.say("dm-alice", "alice", "running this computer");
    await waitFor(() => notesRead().length === 1, { what: "the other bot opening the note" });
    expect(wakes(model).at(-1)).toContain("running this computer");
  });

  it("does not put an update in a child failure wake before a DM", async () => {
    const latest = newer(1);
    const known = Promise.withResolvers<void>();
    const childFails = Promise.withResolvers<void>();
    const mainGoesOn = Promise.withResolvers<void>();
    registry = createServer((_, response) => void known.promise.then(() => response.end(JSON.stringify({ version: latest }))));
    await new Promise<void>((resolve) => registry!.listen(0, "127.0.0.1", resolve));
    model = await startFakeModel(async (request) => {
      if (isChild(request)) {
        await childFails.promise;
        return { fail: { status: 401, message: "the login expired" } };
      }
      const last = request.messages.at(-1)!;
      if (last.role === "user" && last.content.includes("start a job")) return { call: { name: "task", arguments: { action: "start", title: "job", brief: "look up prices" } } };
      if (last.role === "tool") await mainGoesOn.promise;
      return { text: "done" };
    });
    gateway = new TestGateway({ model, env: { npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`, POTS_TEST_TIME_SCALE: "0.00003" } });
    const seen = () => model!.requests.filter((request) => !isChild(request)).some((request) => request.messages.some((message) => message.content.includes(pickup)));
    const failure = () => gateway!.query<{ status: string }>("SELECT status FROM pi_submissions WHERE request_id LIKE 'child-end:%'")[0];
    try {
      await gateway.start();
      gateway.say("dm-alice", "alice", "start a job");
      await waitFor(() => model!.requests.some(isChild), { what: "the child" });
      known.resolve();
      await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
      childFails.resolve();
      await waitFor(() => failure()?.status === "queued", { what: "the child's failure waiting for the main agent" });
      expect(gateway.query<{ text: string }>("SELECT text FROM bot_wakes WHERE reason = 'child'")[0]?.text).not.toContain(pickup);
      await gateway.command("children", "--stop", "c1");
      await waitFor(() => failure()?.status === "unanswered", { what: "the withdrawn wake" });
      mainGoesOn.resolve();
      gateway.say("dm-alice", "alice", "anything new?");
      await waitFor(() => wakes(model!).some((wake) => wake.includes("anything new?")), { what: "the next wake" });
      expect(seen()).toBe(true);
    } finally {
      known.resolve();
      childFails.resolve();
      mainGoesOn.resolve();
    }
  });

  it("is not told when npm has no newer version, or cannot be reached", async () => {
    const npm = await fakeRegistry(() => VERSION);
    model = await startFakeModel();
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => wakes(model!).length >= 1, { what: "the wake" });
    expect(wakes(model).at(-1)).not.toContain(pickup);
    expect(await gateway.command("status")).not.toContain("Update available:");
    await gateway.dispose();

    gateway = new TestGateway({ model, env: { npm_config_registry: "http://127.0.0.1:9/", POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "could not ask npm for the newest release"), { what: "the failed check" });
    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => wakes(model!).length >= 2, { what: "the wake" });
    expect(wakes(model).at(-1)).not.toContain(pickup);
    expect(await gateway.command("status")).not.toContain("Update available:");
  });

  it("tells the bot once that Pots now runs another version than before", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.prepare("INSERT INTO bot_state (key, value) VALUES ('prompt_version', '0.0.1')").run();
    db.close();
    await gateway.start();
    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => wakes(model!).length >= 1, { what: "the first wake" });
    expect(wakes(model).at(-1)).toContain(`Pots now runs ${VERSION}; it ran 0.0.1 before. What changed: https://github.com/Crokily/pi-durable-bot/blob/v${VERSION}/CHANGELOG.md`);

    expect(wakes(model).at(-1)).toContain("Report back only if you handled the update for someone.");
    gateway.say("dm-alice", "alice", "and again");
    await waitFor(() => wakes(model!).length >= 2, { what: "the second wake" });
    expect(wakes(model).at(-1)).not.toContain("Pots now runs");
    await gateway.stop();
    await gateway.start();
    gateway.say("dm-alice", "alice", "after the restart");
    await waitFor(() => wakes(model!).length >= 3, { what: "the wake after the restart" });
    expect(wakes(model).at(-1)).not.toContain("Pots now runs");

    await gateway.stop();
    const older = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    older.prepare("UPDATE bot_state SET value = '0.0.2' WHERE key = 'prompt_version'").run();
    older.close();
    await gateway.start();
    gateway.say("dm-alice", "alice", "back from an older Pots");
    await waitFor(() => wakes(model!).length >= 4, { what: "the wake after an older Pots ran" });
    expect(wakes(model).at(-1)).toContain(`Pots now runs ${VERSION}; it ran 0.0.2 before.`);
  });

  it("needs both an upgrade and a week before the next offer, and never offers after a rollback", () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const home = mkdtempSync(join(tmpdir(), "release-note-"));
    const take = (running: string, at: number, bot: string) => releaseNote(home, running, bot, "dm", at, () => "note");
    try {
      const first = take("1.0.0", 0, "a");
      expect(first).toBeDefined();
      expect(take("1.0.0", 1, "a")).toEqual(first);
      expect(take("1.0.1", week - 1, "b")).toBeUndefined();
      expect(take("1.0.0", week, "b")).toBeUndefined();
      expect(take("0.9.9", week, "b")).toBeUndefined();
      expect(take("1.0.1", week, "b")).toBeDefined();
      expect(take("1.0.2", 2 * week - 1, "a")).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
