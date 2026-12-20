import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { isNewer } from "../src/core/release.ts";
import { VERSION } from "../src/core/version.ts";
import { renderReleaseNotice } from "../src/bot/prompt.ts";
import { type FakeModel, isChild, startFakeModel, wakes } from "./support/fake-model.ts";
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

  it("is told to the bot once, in its next wake, with what changed and that an update restarts it", async () => {
    let latest = newer(1);
    const npm = await fakeRegistry(() => latest);
    model = await startFakeModel();
    gateway = new TestGateway({ model, env: { npm_config_registry: npm.url, POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm" && line.version === latest), { what: "the release check" });

    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => wakes(model!).length >= 1, { what: "the first wake" });
    const first = wakes(model).at(-1)!;
    expect(first).toContain(`Pots ${latest} is out; this computer runs ${VERSION}. What changed: https://github.com/Crokily/pi-durable-bot/blob/v${latest}/CHANGELOG.md`);
    expect(first).toContain("An update restarts Pots, and you with it; if the new version does not start, you cannot answer anyone until someone fixes it on this computer.");
    expect(first).toContain("Update only once the person who runs you agrees. Pots tells you this once for each version.");
    expect(first).not.toContain("Pots now runs");

    gateway.say("dm-alice", "alice", "and again");
    await waitFor(() => wakes(model!).length >= 2, { what: "the second wake" });
    expect(wakes(model).at(-1)).not.toContain("is out");

    await gateway.stop();
    await gateway.start();
    await waitFor(() => gateway!.output.filter((line) => line.message === "newest release on npm").length >= 2, { what: "the check after the restart" });
    gateway.say("dm-alice", "alice", "after the restart");
    await waitFor(() => wakes(model!).length >= 3, { what: "the wake after the restart" });
    expect(wakes(model).at(-1)).not.toContain("is out");

    latest = newer(2);
    await gateway.stop();
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm" && line.version === latest), { what: "the next release" });
    gateway.say("dm-alice", "alice", "a day later");
    await waitFor(() => wakes(model!).length >= 4, { what: "the wake with the next release" });
    expect(wakes(model).at(-1)).toContain(`Pots ${latest} is out; this computer runs ${VERSION}.`);
    expect(npm.asked.every((url) => url === "/pi-durable-bot/latest")).toBe(true);
  });

  it("is told again when the wake that carried it was withdrawn before the agent saw it", async () => {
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
    const seen = () => model!.requests.filter((request) => !isChild(request)).some((request) => request.messages.some((message) => message.content.includes(`Pots ${latest} is out`)));
    const failure = () => gateway!.query<{ status: string }>("SELECT status FROM pi_submissions WHERE request_id LIKE 'child-end:%'")[0];
    try {
      await gateway.start();
      gateway.say("dm-alice", "alice", "start a job");
      await waitFor(() => model!.requests.some(isChild), { what: "the child" });
      known.resolve();
      await waitFor(() => gateway!.output.some((line) => line.message === "newest release on npm"), { what: "the release check" });
      childFails.resolve();
      await waitFor(() => failure()?.status === "queued", { what: "the child's failure waiting for the main agent" });
      expect(gateway.query<{ text: string }>("SELECT text FROM bot_wakes WHERE reason = 'child'")[0]?.text).toContain(`Pots ${latest} is out`);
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
    expect(wakes(model).at(-1)).not.toContain("is out");
    await gateway.dispose();

    gateway = new TestGateway({ model, env: { npm_config_registry: "http://127.0.0.1:9/", POTS_TEST_TIME_SCALE: "0.0005" } });
    await gateway.start();
    await waitFor(() => gateway!.output.some((line) => line.message === "could not ask npm for the newest release"), { what: "the failed check" });
    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => wakes(model!).length >= 2, { what: "the wake" });
    expect(wakes(model).at(-1)).not.toContain("is out");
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

  it("names every bot on the computer, which all get the same notice", () => {
    const text = renderReleaseNotice("0.9.11", "0.9.10", "probe", ["coly", "probe", "kit"]);
    expect(text).toContain("Every bot on this computer gets this notice: probe, coly, kit. An update restarts Pots, and with it all of them;");
    expect(text).toContain("none of them can answer until someone fixes it on this computer.");
  });
});
