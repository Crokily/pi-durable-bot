import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { distTagOf, isNewer, takeReleaseNotice } from "../src/core/release.ts";
import { changelogAt, VERSION } from "../src/core/version.ts";
import { agentRequests, type FakeModel, isChild, startFakeModel, wakes } from "./support/fake-model.ts";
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

const notice = "Only you got this note.";

async function wakeFromDm(text: string): Promise<string> {
  const message = gateway!.say("dm-alice", "alice", text);
  const wake = () => wakes(model!).find((entry) => entry.includes(message));
  await waitFor(() => wake() !== undefined, { what: `the wake for the DM ${JSON.stringify(text)}` });
  return wake()!;
}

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

  it("puts an experimental build between the stable version before it and the one after it, and follows npm's next on one", () => {
    expect(isNewer("0.9.17-next.628.gea7cc93", "0.9.16")).toBe(true);
    expect(isNewer("0.9.17", "0.9.17-next.628.gea7cc93")).toBe(true);
    expect(isNewer("0.9.17-next.628.g0123456", "0.9.17-next.99.gfedcba9")).toBe(true);
    expect([distTagOf("0.9.17-next.628.gea7cc93"), distTagOf("0.9.16"), distTagOf("0.9.15+trial.cb7364b")]).toEqual(["next", "latest", "latest"]);
    expect(changelogAt("0.9.17-next.628.gea7cc93")).toBe("https://github.com/Crokily/pi-durable-bot/commits/ea7cc93");
  });

  it("puts a single notice in the wake of a DM, even across restarts and more releases, while status stays current", async () => {
    let latest = newer(1);
    const npm = await fakeRegistry(() => latest);
    model = await startFakeModel();
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm" && line.version === latest), { what: "the release check" });
    expect(await gateway.command("status")).toContain(`Pots ${VERSION} is running. Update available: ${latest}`);
    await gateway.command("wake", "--note", "a timer");
    await waitFor(() => wakes(model!).some((text) => text.includes("a timer")), { what: "the timer wake" });
    gateway.say("group-project", "alice", "@bot hello");
    await waitFor(() => wakes(model!).some((text) => text.includes("@bot hello")), { what: "the group wake" });
    expect(wakes(model).join("\n")).not.toContain(notice);

    gateway.say("dm-alice", "alice", "our chat");
    await waitFor(() => wakes(model!).some((text) => text.includes("our chat")), { what: "the DM" });
    expect(wakes(model).at(-1)).toContain(`Pots ${latest} is available. This computer runs ${VERSION}. What changed: https://github.com/Crokily/pi-durable-bot/blob/v${latest}/CHANGELOG.md ${notice}`);
    expect(wakes(model).at(-1)).toContain("wait until you next talk with the person who runs Pots here.");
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
    expect(wakes(model).filter((text) => text.includes(notice))).toHaveLength(1);
    expect(npm.asked.every((url) => url === "/pi-durable-bot/latest")).toBe(true);
  });

  it("gives one note to two bots woken together, not a second one when the other bot gets a DM", async () => {
    const npm = await fakeRegistry(() => newer(1));
    model = await startFakeModel();
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    cpSync(gateway.botDir, join(gateway.home, "bots", "second"), { recursive: true });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
    gateway.say("dm-alice", "alice", "same instant");
    await waitFor(() => wakes(model!).filter((text) => text.includes("same instant")).length === 2, { what: "both DMs" });
    expect(wakes(model).filter((text) => text.includes(notice))).toHaveLength(1);
    expect(wakes(model).find((text) => text.includes(notice))).toMatch(/Bots running here: (?:coworker, second|second, coworker)\./);
    gateway.say("dm-bob", "bob", "another DM");
    await waitFor(() => wakes(model!).filter((text) => text.includes("another DM")).length === 2, { what: "both bots again" });
    expect(wakes(model).filter((text) => text.includes(notice))).toHaveLength(1);
    expect((await gateway.command("status")).match(/Update available:/g)).toHaveLength(1);
  });

  it("keeps to the notice an older Pots gave, and offers again after an upgrade and a week", async () => {
    const npm = await fakeRegistry(() => newer(1));
    model = await startFakeModel();
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    const file = join(gateway.home, "release-notice.json");
    const given = (running: string) => writeFileSync(file, JSON.stringify({ note: "Pots has news", running, at: 0, key: "0123456789abcdef", passed: [] }, null, 2));
    writeFileSync(join(gateway.home, "release-pass"), "0123456789abcdef");
    given(VERSION);
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
    gateway.say("dm-alice", "alice", "the same version");
    await waitFor(() => wakes(model!).some((text) => text.includes("the same version")), { what: "the first DM" });
    expect(wakes(model).at(-1)).not.toContain(notice);

    given("0.0.1");
    gateway.say("dm-alice", "alice", "after the upgrade");
    await waitFor(() => wakes(model!).some((text) => text.includes("after the upgrade")), { what: "the DM after the upgrade" });
    expect(wakes(model).at(-1)).toContain(notice);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ running: VERSION, bot: "coworker", at: expect.any(Number) });
    gateway.say("dm-alice", "alice", "once more");
    await waitFor(() => wakes(model!).some((text) => text.includes("once more")), { what: "the last DM" });
    expect(wakes(model).at(-1)).not.toContain(notice);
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
    const seen = () => model!.requests.filter((request) => !isChild(request)).some((request) => request.messages.some((message) => message.content.includes(notice)));
    const failure = () => gateway!.query<{ status: string }>("SELECT status FROM pi_submissions WHERE request_id LIKE 'child-end:%'")[0];
    try {
      await gateway.start();
      gateway.say("dm-alice", "alice", "start a job");
      await waitFor(() => model!.requests.some(isChild), { what: "the child" });
      known.resolve();
      await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
      childFails.resolve();
      const failureWake = () => gateway!.query<{ text: string }>("SELECT text FROM bot_wakes WHERE reason = 'child'")[0];
      await waitFor(() => failure()?.status === "queued" && failureWake() !== undefined, { what: "the child's failure waiting for the main agent" });
      expect(failureWake()!.text).not.toContain(notice);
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
    expect(await wakeFromDm("hello")).not.toContain(notice);
    expect(await gateway.command("status")).not.toContain("Update available:");
    await gateway.dispose();

    gateway = new TestGateway({ model, env: { npm_config_registry: "http://127.0.0.1:9/", POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "could not ask npm for the newest release"), { what: "the failed check" });
    expect(await wakeFromDm("hello")).not.toContain(notice);
    expect(await gateway.command("status")).not.toContain("Update available:");
  });

  const LIST =
    "Your notes.md is now the list of what is open: one line for each thing, its name and where it was talked about. How things stand is no longer in it: you read that in the message log. Turn yours into that list once, now: every open thing gets a line of its own, the small ones and those for later too.";

  it("tells the bot once that Pots now runs another version than before, and what its notes.md is since then", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.prepare("INSERT INTO bot_state (key, value) VALUES ('prompt_version', '0.0.1')").run();
    db.close();
    await gateway.start();
    const firstWake = await wakeFromDm("hello");
    expect(firstWake).toContain(`Pots now runs ${VERSION}; it ran 0.0.1 before. ${LIST} What changed: https://github.com/Crokily/pi-durable-bot/blob/v${VERSION}/CHANGELOG.md`);
    expect(firstWake).toContain("Report back only if you handled the update for someone.");
    expect(await wakeFromDm("and again")).not.toContain("Pots now runs");
    await gateway.stop();
    await gateway.start();
    expect(await wakeFromDm("after the restart")).not.toContain("Pots now runs");

    await gateway.stop();
    const older = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    older.prepare("UPDATE bot_state SET value = '0.0.2' WHERE key = 'prompt_version'").run();
    older.close();
    await gateway.start();
    expect(await wakeFromDm("back from an older Pots")).toContain(`Pots now runs ${VERSION}; it ran 0.0.2 before. What changed: `);
  });

  it("does not tell a bot that began with notes.md as the list of what is open to turn its notes into it", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    await wakeFromDm("hello");
    expect(agentRequests(model)[0]!.system).toContain("- notes.md: the list of what is open, one line for each thing you took on");
    await gateway.stop();
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.prepare("UPDATE bot_state SET value = '0.0.2' WHERE key = 'prompt_version'").run();
    db.close();
    await gateway.start();
    expect(await wakeFromDm("and now?")).toContain(`Pots now runs ${VERSION}; it ran 0.0.2 before. What changed: `);
  });

  it("needs both an upgrade and a week before the next offer, and never offers after a rollback", () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const home = mkdtempSync(join(tmpdir(), "release-note-"));
    const take = (running: string, at: number, bot: string) => takeReleaseNotice(home, running, bot, at);
    try {
      expect(take("1.0.0", 0, "a")).toBe(true);
      expect(take("1.0.0", 1, "a")).toBe(true);
      expect(take("1.0.1", week - 1, "b")).toBe(false);
      expect(take("1.0.0", week, "b")).toBe(false);
      expect(take("0.9.9", week, "b")).toBe(false);
      expect(take("1.0.1", week, "b")).toBe(true);
      expect(take("1.0.2", 2 * week - 1, "a")).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("offers again at once after a move from the experimental builds back to an older stable version, and the other way", () => {
    const home = mkdtempSync(join(tmpdir(), "release-note-"));
    const take = (running: string, at: number) => takeReleaseNotice(home, running, "a", at);
    try {
      expect(take("1.0.1-next.40.gabcdef0", 0)).toBe(true);
      expect(take("1.0.0", 1)).toBe(true);
      expect(take("1.0.1-next.41.gabcdef1", 2)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
