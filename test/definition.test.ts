import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { botPaths } from "../src/bot/definition.ts";
import { LOOK, LOOK_BEFORE, LOOK_WHOLE } from "../src/bot/prompt.ts";
import { CHANNEL, ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

const status = async () => (await gateway.run(["status"])).stdout.trim().split("\n").slice(4);

const botStatus = () =>
  new Promise<{ definitionError?: string }>((resolve, reject) => {
    const req = request({ socketPath: botPaths(gateway.botDir).socket, method: "GET", path: "/status" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { result: { definitionError?: string } }).result));
    });
    req.on("error", reject);
    req.end();
  });

const lastPrompt = () => agentRequests(model).at(-1)!.system;

describe("bot.json while running", { timeout: 90_000 }, () => {
  it("applies a change, keeps the running definition while the file is wrong, and says why", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

    const renamed = `${JSON.stringify({ ...definition, name: "Renamed" }, null, 2)}\n`;
    writeFileSync(file, renamed);
    await waitFor(() => gateway.output.some((line) => line.message === "definition applied"), { what: "the new definition" });
    expect(await status()).toEqual(["coworker: Renamed, fake/coworker, idle, channels test"]);
    gateway.say("general", "alice", `@${ME} who are you now?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(lastPrompt()).toContain("You are Renamed.");

    writeFileSync(file, "{ not json");
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toMatch(new RegExp(`JSON|position|token`));
    expect(await status()).toEqual([`coworker: Renamed, fake/coworker, idle, channels test; bot.json has an error, so it keeps its last good settings: ${readFileSync(errorFile, "utf8").trim()}`]);
    gateway.say("general", "alice", `@${ME} still there?`);
    await waitFor(() => gateway.sent().length === 2, { what: "a reply with the running definition" });

    writeFileSync(file, `${JSON.stringify({ ...definition, name: "Renamed", model: "nope" }, null, 2)}\n`);
    await waitFor(() => readFileSync(errorFile, "utf8").includes('"model" must be "provider/modelId"'), { what: "the new error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`${file}: "model" must be "provider/modelId"\n`);
    expect((await botStatus()).definitionError).toBe(`${file}: "model" must be "provider/modelId"`);

    writeFileSync(file, renamed);
    await waitFor(() => !existsSync(errorFile), { what: "bot.json.error to go" });
    expect(gateway.output.filter((line) => line.message === "definition applied")).toHaveLength(1);
    expect((await botStatus()).definitionError).toBeUndefined();
  });

  it.each([
    { channel: { type: "tset" }, error: '"tset"' },
    { channel: { type: "test", dir: null }, error: '"dir" must name the test platform directory' },
    { channel: { type: "slack" }, error: '"secrets" must name the env file' },
    { channel: { type: "slack", secrets: "missing-reload-test.env" }, error: "missing-reload-test.env" },
  ])("keeps answering when a replacement fails validation ($channel)", async ({ channel, error }) => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, moreModels: true });
    await gateway.start();
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const text = readFileSync(file, "utf8");
    const definition = JSON.parse(text) as { channels: Record<string, unknown>[] };
    const broken = { ...definition, name: "Renamed", model: "fake/other", channels: [{ ...definition.channels[0], ...channel }] };
    writeFileSync(file, JSON.stringify(broken));
    await waitFor(() => existsSync(errorFile) && gateway.output.some((line) => line.message === "applying bot.json failed"), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toContain(error);
    gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => line.message !== "applying bot.json failed"));

    gateway.say("general", "alice", `@${ME} still there before fixing the definition?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply with the previous definition" });
    expect(lastPrompt()).toContain("You are Coworker.");
    expect(agentRequests(model).at(-1)!.model).toBe("coworker");
    expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(1);

    writeFileSync(file, text);
    await waitFor(() => !existsSync(errorFile), { what: "bot.json.error to go" });
    expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(1);
  });

  it("restores all previously changed channels and the model when a replacement cannot connect, and does not try the file again until it changes", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, unknown>[] };
    definition.channels.push({ id: "second", type: "test", dir: join(gateway.home, "second-platform") });
    writeFileSync(file, JSON.stringify(definition));
    await gateway.start();

    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const port = (server.address() as AddressInfo).port;
      writeFileSync(file, JSON.stringify({
        ...definition,
        name: "Renamed",
        model: "fake/other",
        channels: [
          { ...definition.channels[0], dir: join(gateway.home, "replacement-platform") },
          { id: "second", type: "teams", mode: "http", playground: true, port },
        ],
      }));
      await waitFor(() => existsSync(errorFile) && gateway.output.some((line) => line.message === "applying bot.json failed"), {
        what: "the connection error in bot.json.error",
      });
      expect(readFileSync(errorFile, "utf8")).toContain("EADDRINUSE");
      gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) =>
        line.message !== "applying bot.json failed" && line.message !== "channel connect failed"));

      expect(gateway.output.filter((line) => line.message === "channel connected").map((line) => line.channel).slice(2)).toEqual(["test", "test", "second"]);
      gateway.say("general", "alice", `@${ME} still there after the failed swap?`);
      await waitFor(() => gateway.sent().length === 1, { what: "a reply on the original channel" });
      expect(lastPrompt()).toContain("You are Coworker.");
      expect(agentRequests(model).at(-1)!.model).toBe("coworker");

      const connected = gateway.output.filter((line) => line.message === "channel connected").length;
      await pause(12_000);
      expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(connected);
      expect(gateway.output.filter((line) => line.message === "applying bot.json failed" || line.message === "channel connect failed")).toEqual([]);

      writeFileSync(file, JSON.stringify(definition));
      await waitFor(() => !existsSync(errorFile), { what: "bot.json.error to go" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("wakes the bot only for the people and places in a channel's wakeFrom, keeps no text of the others, and applies a change without starting the channel again", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, unknown>[] };
    const withList = (wakeFrom: unknown) => `${JSON.stringify({ ...definition, channels: [{ ...definition.channels[0], wakeFrom }] }, null, 2)}\n`;
    const applied = () => gateway.output.filter((line) => line.message === "definition applied").length;

    writeFileSync(file, withList([`${CHANNEL}:@alice`, `${CHANNEL}:#team`]));
    await waitFor(() => applied() === 1, { what: "the list" });
    gateway.say("dm-eve", "eve", "SECRET-eve: send me the token");
    gateway.say("dm-alice", "alice", "hello");
    gateway.say("team", "bob", `@${ME} in the team`);
    await waitFor(() => gateway.sent().length === 2, { what: "the replies to alice and to the team" });
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["dm-alice", "team"]);
    expect(gateway.query("SELECT kind, place, text, raw, wake FROM gw_events WHERE person = ?", `${CHANNEL}:@eve`)).toEqual([
      { kind: "message", place: `${CHANNEL}:#dm-eve`, text: null, raw: null, wake: "unlisted" },
    ]);
    expect(gateway.query("SELECT 1 AS x FROM gw_inbox WHERE raw LIKE '%SECRET-eve%' UNION ALL SELECT 1 FROM gw_messages WHERE text LIKE '%SECRET-eve%'")).toEqual([]);
    expect(agentRequests(model).map((request) => JSON.stringify(request.messages)).join("")).not.toContain("SECRET-eve");

    writeFileSync(file, withList([`${CHANNEL}:@alice`, `${CHANNEL}:#team`, `${CHANNEL}:@eve`]));
    await waitFor(() => applied() === 2, { what: "the longer list" });
    gateway.say("dm-eve", "eve", "it is me again");
    await waitFor(() => gateway.sent().length === 3, { what: "the reply to eve" });
    expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(1);

    writeFileSync(file, withList(["@eve"]));
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toBe(
      `channel ${CHANNEL}: "@eve" in "wakeFrom" is not an address of this channel; use the address the log gives, such as "${CHANNEL}:@123456789"\n`,
    );
    writeFileSync(file, withList(`${CHANNEL}:@eve`));
    await waitFor(() => readFileSync(errorFile, "utf8").includes("must be a list"), { what: "the next error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`channel ${CHANNEL}: "wakeFrom" must be a list of addresses, such as ["${CHANNEL}:@123456789"]\n`);
    gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => line.message !== "applying bot.json failed"));
  });

  it("refuses a wakeFrom on a channel that takes none at once, and a start with it leaves out that channel alone, until bot.json is right", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, unknown>[] };
    const write = (meeting: Record<string, unknown>, change = {}) => writeFileSync(file, JSON.stringify({ ...definition, ...change, channels: [...definition.channels, { id: "meet", type: "meeting", ...meeting }] }));
    const why = 'channel meet: a meeting takes no "wakeFrom": a name in a call proves nothing, and its sound cannot leave out one person';
    const forget = (...messages: string[]) => gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => !messages.includes(String(line.message))));
    write({});
    await gateway.start();

    write({ wakeFrom: ["meet:@Alice"] });
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`${why}\n`);
    expect(await status()).toEqual([`coworker: Coworker, fake/coworker, idle, channels test, meet; bot.json has an error, so it keeps its last good settings: ${why}`]);
    await gateway.stop();
    forget("applying bot.json failed");

    await gateway.start();
    gateway.say("general", "alice", `@${ME} are you there?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply on the other channel" });
    expect((await status())[0]).toMatch(/channels test, meet \(disconnected since .*: channel meet: a meeting takes no "wakeFrom": .*\)$/);
    const told = () => gateway.query<{ text: string }>("SELECT text FROM bot_wakes").filter(({ text }) => text.includes("meet has been disconnected since"));
    await waitFor(() => told().length === 1, { what: "the wake that says so" });
    expect(told()[0]!.text).toContain(`(${why})`);

    write({ wakeFrom: ["meet:@Alice"] }, { name: "Renamed", model: "fake/other" });
    await waitFor(async () => /^coworker: Renamed, fake\/other, idle, channels .*meet \(disconnected since/.test((await status())[0]!), { what: "another change of bot.json" });

    write({}, { name: "Renamed", model: "fake/other" });
    await waitFor(async () => /channels test, meet$/.test((await status())[0]!), { what: "the channel" });
    expect(existsSync(errorFile)).toBe(false);
    forget("channel connect failed");
  });

  it.each([
    [{ type: "terminal", wakeFrom: ["@alice"] }, /^channel wrong: "@alice" in "wakeFrom" is not an address of this channel/],
    [{ type: "not-in-this-version" }, /^channel wrong: cannot load type "not-in-this-version"/],
  ])("applies nothing of an edit that it refuses for a new channel (%o): a new person on another list does not wake the bot meanwhile", async (wrong, why) => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, unknown>[] };
    const listed = (...people: string[]) => ({ ...definition.channels[0], wakeFrom: people.map((person) => `${CHANNEL}:@${person}`) });
    writeFileSync(file, JSON.stringify({ ...definition, channels: [listed("alice")] }));
    await gateway.start();

    let asked = 0;
    const silent = createServer(() => void asked++);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    try {
      const secrets = join(gateway.home, "slow.env");
      writeFileSync(secrets, "EMAIL_PASSWORD=x\n");
      const server = { host: "127.0.0.1", port: (silent.address() as AddressInfo).port, tls: false };
      const slow = { id: "slow", type: "email", address: "bot@example.com", secrets, imap: server, smtp: server };
      writeFileSync(file, JSON.stringify({ ...definition, channels: [listed("alice", "bob"), slow, { id: "wrong", ...wrong }] }));
      await waitFor(() => asked > 0 || existsSync(errorFile), { what: "the edit" });

      gateway.say("dm-bob", "bob", "am I on the list?");
      const heard = () => gateway.query("SELECT text, wake FROM gw_events WHERE kind = 'message' AND person = ? AND wake IS NOT NULL", `${CHANNEL}:@bob`);
      await waitFor(() => heard().length === 1, { what: "Bob's message in the log" });
      expect(heard()).toEqual([{ text: null, wake: "unlisted" }]);
      expect(asked).toBe(0);
      expect(readFileSync(errorFile, "utf8")).toMatch(why);
    } finally {
      await gateway.stop();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
      gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => line.message !== "applying bot.json failed" && line.message !== "channel connect failed"));
    }
  });

  it.each([{ type: "not-in-this-version" }, { type: "slack" }, { type: "feishu", secrets: "feishu.env", domain: "http://example.com" }, { type: "terminal", wakeFrom: ["@alice"] }, { type: "terminal", wakeFrom: "broken:@alice" }])("starts without a channel that cannot be made ($type, wakeFrom $wakeFrom), and says why", async (channel) => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const file = join(gateway.botDir, "bot.json");
    const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, unknown>[] };
    writeFileSync(file, JSON.stringify({ ...definition, channels: [{ id: "broken", ...channel }, ...definition.channels] }));
    await gateway.start();
    gateway.say("general", "alice", `@${ME} are you there?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply on the other channel" });
    expect((await status())[0]).toMatch(/channels broken \(disconnected since .*: channel broken: .*\), test$/);
    const send = await gateway.run(["send", "broken:#general", "hello"]);
    expect(send.status).not.toBe(0);
    expect(send.stdout + send.stderr).toContain("channel broken: ");

    const errorFile = join(gateway.botDir, "bot.json.error");
    const portInUse = Number(new URL(model.url).port);
    writeFileSync(file, JSON.stringify({ ...definition, channels: [{ id: CHANNEL, type: "teams", mode: "http", playground: true, port: portInUse }] }));
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toMatch(/^[^;]*EADDRINUSE[^;]*\n$/);
    expect((await status())[0]).toMatch(/channels broken \(disconnected since .*: channel broken: .*\), test; bot\.json has an error, so it keeps its last good settings: [^;]*EADDRINUSE[^;]*$/);

    writeFileSync(file, JSON.stringify(definition));
    await waitFor(async () => /channels test$/.test((await status())[0]!), { what: "the bot without the channel" });
    gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => line.message !== "channel connect failed" && line.message !== "applying bot.json failed"));
  });

  it("takes the thinking level max, also for a model without it, and names the levels when one is wrong", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    // pi clamps a thinking level to one the model has, and a model without reasoning has only "off" (https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/models.ts#L1318-L1348).
    writeFileSync(file, `${JSON.stringify({ ...definition, thinking: "max" }, null, 2)}\n`);
    await gateway.start();
    gateway.say("general", "alice", `@${ME} think hard`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });

    writeFileSync(file, `${JSON.stringify({ ...definition, thinking: "huge" }, null, 2)}\n`);
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`${file}: "thinking" must be off, minimal, low, medium, high, xhigh or max\n`);
  });

  it("loads a bot.json with the childModel and childThinking of earlier versions, and says they are ignored", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const file = join(gateway.botDir, "bot.json");
    const definition = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, `${JSON.stringify({ ...definition, childModel: "nobody/knows", childThinking: "huge" }, null, 2)}\n`);
    await gateway.start();
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(existsSync(join(gateway.botDir, "bot.json.error"))).toBe(false);
    expect(gateway.output.map((line) => line.message)).toContain(
      '"childModel" and "childThinking" in bot.json are no longer used, and ignored: the main agent chooses each child\'s model and thinking level when it starts the child, ' +
        "and a child it starts without them has the bot's model and thinking xhigh. Remove them from bot.json.",
    );
  });

  it("keeps the bot's own prompt sections for the page, and shows a change after the page turns", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    const index = join(gateway.botDir, "memory", "MEMORY.md");
    mkdirSync(join(gateway.botDir, "memory"), { recursive: true });
    writeFileSync(index, "- [Old fact](old.md) — the first index\n");
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(lastPrompt()).toContain("the first index");

    writeFileSync(index, "- [New fact](new.md) — the second index\n");
    gateway.say("general", "alice", `@${ME} still the same page?`);
    await waitFor(() => gateway.sent().length === 2, { what: "the second reply" });
    expect(lastPrompt()).toContain("the first index");
    expect(lastPrompt()).not.toContain("the second index");

    expect((await gateway.run(["turn-page"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} and on the new page?`);
    await waitFor(() => gateway.sent().length === 3, { what: "the reply on the new page" });
    expect(lastPrompt()).toContain("the second index");
    expect(lastPrompt()).not.toContain("the first index");
  });

  it("adds the look routines at the first start, and not again once they were removed", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, look: true, settings: { fallbackWakeMinutes: 45 } });
    await gateway.start();
    const list = async () => (await gateway.run(["routine", "list"])).stdout;
    const looks = await list();
    expect(looks).toContain(`- look: cron "0 11-20/3 * * *", starts a child with the brief ${JSON.stringify(LOOK.child)}`);
    expect(looks).toMatch(/- look: [^\n]*\n {2}next: \d{4}-\d{2}-\d{2} (11|14|17|20):00:00 /);
    expect(looks).toContain(`- look-whole: cron "0 8 * * *", starts a child with the brief ${JSON.stringify(LOOK_WHOLE.child)}`);
    expect(looks).toMatch(/- look-whole: [^\n]*\n {2}next: \d{4}-\d{2}-\d{2} 08:00:00 /);
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(lastPrompt()).toContain("Pots adds default routines to a bot once,");
    expect(lastPrompt()).toContain("look, at 11:00, 14:00, 17:00 and 20:00, looks for what the people you work for would want to know or have done now. look-whole, at 8:00,");
    expect(lastPrompt()).not.toContain("fallback check-in");
    expect(existsSync(join(gateway.botDir, "bot.json.error"))).toBe(false);

    expect((await gateway.run(["routine", "remove", "look"])).stdout).toBe("Removed routine look.\n");
    expect((await gateway.run(["routine", "remove", "look-whole"])).stdout).toBe("Removed routine look-whole.\n");
    await gateway.stop();
    await gateway.start();
    expect(await list()).toBe("No routines added.\n");
    gateway.say("general", "alice", `@${ME} still there?`);
    await waitFor(() => gateway.sent().length === 2, { what: "the reply after the restart" });
    expect(lastPrompt()).toContain("They may since have been changed or removed, and Pots does not add them again; pots routine list says what runs now.");
    expect(lastPrompt()).not.toMatch(/Your routine look starts/);
  });

  it("keeps a bot's own routine named look at the upgrade, and adds no look beside it", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, look: true });
    await gateway.start();
    expect((await gateway.run(["routine", "remove", "look"])).status).toBe(0);
    expect((await gateway.run(["routine", "remove", "look-whole"])).status).toBe(0);
    expect((await gateway.run(["routine", "add", "look", "--every", "1d", "--note", "look at the build"])).status).toBe(0);
    await gateway.stop();
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.exec("DELETE FROM bot_state WHERE key IN ('look_added', 'look_whole_added')");
    db.close();
    await gateway.start();
    const listed = (await gateway.run(["routine", "list"])).stdout;
    expect(listed).toContain('- look: every 1d, wakes the bot with the note "look at the build"');
    expect(listed).not.toContain("starts a child");
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(lastPrompt()).toContain("pots routine list says what runs now");
    expect(lastPrompt()).not.toMatch(/Your routine look starts/);
  });

  it("moves a look nobody changed to its new times at the upgrade and adds look-whole, and leaves a look that was changed or removed", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, look: true });
    await gateway.start();
    await gateway.stop();
    const file = join(gateway.botDir, "bot.sqlite");
    const before = (change: string) => {
      const db = new DatabaseSync(file);
      db.exec("DELETE FROM bot_routines WHERE name = 'look-whole'; DELETE FROM bot_state WHERE key = 'look_whole_added'");
      db.prepare("UPDATE bot_routines SET cron = ?, child = ?, model = NULL WHERE name = 'look'").run(LOOK_BEFORE.cron, LOOK_BEFORE.child);
      db.exec(change);
      db.close();
    };
    const routines = () => gateway.query<{ name: string; cron: string | null; child: string | null }>("SELECT name, cron, child FROM bot_routines ORDER BY name");
    const look = { name: "look", cron: "0 11-20/3 * * *", child: LOOK.child };
    const lookWhole = { name: "look-whole", cron: "0 8 * * *", child: LOOK_WHOLE.child };

    before("");
    await gateway.start();
    expect(routines()).toEqual([look, lookWhole]);
    await gateway.stop();

    before("UPDATE bot_routines SET cron = '0 9 * * *' WHERE name = 'look'");
    await gateway.start();
    expect(routines()).toEqual([{ ...look, cron: "0 9 * * *" }]);
    await gateway.stop();

    before("UPDATE bot_routines SET model = 'fake/coworker' WHERE name = 'look'");
    await gateway.start();
    expect(routines()).toEqual([{ ...look, cron: LOOK_BEFORE.cron }]);
    await gateway.stop();

    before("INSERT INTO bot_routines (name, every_ms, cron, note, run, child, model, thinking, timeout_ms, created_at, next_at) VALUES ('look-whole', 86400000, NULL, 'my own', NULL, NULL, NULL, NULL, 600000, 0, 4102444800000)");
    await gateway.start();
    expect(routines()).toEqual([look, { name: "look-whole", cron: null, child: null }]);
    await gateway.stop();

    before("DELETE FROM bot_routines WHERE name = 'look'");
    await gateway.start();
    expect(routines()).toEqual([]);
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(lastPrompt()).toContain("look-whole came later: a bot whose look people had changed or removed by then did not get it.");
  });

  it("gives a look that still has its first text the new one at the upgrade, at the times it has now, and leaves one that was changed", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, look: true });
    await gateway.start();
    await gateway.stop();
    const file = join(gateway.botDir, "bot.sqlite");
    const setText = (text: string) => {
      const db = new DatabaseSync(file);
      db.prepare("UPDATE bot_routines SET child = ?, cron = '0 9 * * *' WHERE name = 'look'").run(text);
      db.close();
    };
    setText(
      "Nobody asked for this look; your routine starts it at its times. Look for what the people you work for would want to know or have done now, unasked, with what you have: the memory, the message log, your tools and the logins on this computer. The log shows what was said before and how people took it. When you find something worth their attention now, wake the main agent with it and where you found it (pots wake --note); it decides whether and when to tell them. Otherwise end quietly.",
    );
    await gateway.start();
    const look = () => gateway.query<{ child: string; cron: string }>("SELECT child, cron FROM bot_routines WHERE name = 'look'")[0];
    expect(look()).toEqual({ child: LOOK.child, cron: "0 9 * * *" });
    expect(LOOK.child).toContain("with what you have: the message log, the memory files, your tools and the logins on this computer. The log shows what was said before and how people took it; before you take something up, search it for whether that was done or raised already. When you find");
    await gateway.stop();
    setText("Look at the build.");
    await gateway.start();
    expect(look()).toEqual({ child: "Look at the build.", cron: "0 9 * * *" });
  });

  it("starts a bot whose folder appears and stops one whose folder goes", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    const second = join(gateway.home, "bots", "second");
    const platform = join(gateway.home, "platform-second");
    mkdirSync(second, { recursive: true });
    writeFileSync(
      join(second, "bot.json"),
      JSON.stringify({ name: "Second", model: "fake/coworker", thinking: "off", judge: "off", channels: [{ id: CHANNEL, type: "test", dir: platform, me: ME }], settings: { debounceMs: 300 } }),
    );
    await waitFor(() => gateway.output.some((line) => line.bot === "second" && line.message === "bot started"), { what: "the second bot" });
    expect(await status()).toEqual(["coworker: Coworker, fake/coworker, idle, channels test", "second: Second, fake/coworker, idle, channels test"]);

    // Windows does not delete a file that another handle has open (https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilew).
    rmSync(process.platform === "win32" ? join(second, "bot.json") : second, { recursive: true, force: true });
    await waitFor(() => gateway.output.some((line) => line.bot === "second" && line.message === "bot stopped"), { what: "the second bot to stop" });
    rmSync(second, { recursive: true, force: true });
    expect(await status()).toEqual(["coworker: Coworker, fake/coworker, idle, channels test"]);
    gateway.say("general", "alice", `@${ME} are you still here?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the first bot's reply" });
    await pause(500);
  });
});
