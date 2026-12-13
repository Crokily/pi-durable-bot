import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { botPaths } from "../src/bot/definition.ts";
import { LOOK } from "../src/bot/prompt.ts";
import { CHANNEL, ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

// bot.json while the gateway runs, seen from outside: the gateway checks the bot folders every few seconds, applies a
// changed bot.json, keeps the running definition when the file is wrong and says why in bot.json.error, and starts and
// stops bots whose folders come and go.

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

const status = async () => (await gateway.run(["status"])).stdout.trim().split("\n").slice(4);

/** The bot's GET /status, which the chat page's status line and pots chat read. */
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

/** The system prompt of the agent's last model request. */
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
    expect(await status()).toEqual(["coworker: Renamed, fake/coworker, idle, channels test"]);
    gateway.say("general", "alice", `@${ME} still there?`);
    await waitFor(() => gateway.sent().length === 2, { what: "a reply with the running definition" });

    writeFileSync(file, `${JSON.stringify({ ...definition, name: "Renamed", model: "nope" }, null, 2)}\n`);
    await waitFor(() => readFileSync(errorFile, "utf8").includes('"model" must be "provider/modelId"'), { what: "the new error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`${file}: "model" must be "provider/modelId"\n`);
    // The chat page and pots chat show it: the bot runs, on its last good definition.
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
    await waitFor(() => gateway.sent().length === 1, { timeout: 5_000, what: "the reply with the previous definition" });
    expect(lastPrompt()).toContain("You are Coworker.");
    expect(agentRequests(model).at(-1)!.model).toBe("coworker");
    expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(1);

    writeFileSync(file, text);
    await waitFor(() => !existsSync(errorFile), { what: "bot.json.error to go" });
    expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(1);
  });

  it("restores all previously changed channels and the model when a replacement cannot connect, and does not try the file again until it changes", async () => {
    model = await startFakeModel();
    // A minute is 0.6 seconds here, so a file tried again on a timer would be tried at each look at the bot folders.
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, unknown>[] };
    definition.channels.push({ id: "second", type: "test", dir: join(gateway.home, "second-platform") });
    writeFileSync(file, JSON.stringify(definition));
    await gateway.start();

    // A valid replacement can still fail at startup. Teams Playground binds only to loopback; keep its port in use.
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
        timeout: 10_000,
        what: "the connection error in bot.json.error",
      });
      expect(readFileSync(errorFile, "utf8")).toContain("EADDRINUSE");
      gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) =>
        line.message !== "applying bot.json failed" && line.message !== "channel connect failed"));

      // The first channel changed successfully before the second failed. Both must be restored, not only the second.
      expect(gateway.output.filter((line) => line.message === "channel connected").map((line) => line.channel).slice(2)).toEqual(["test", "test", "second"]);
      gateway.say("general", "alice", `@${ME} still there after the failed swap?`);
      await waitFor(() => gateway.sent().length === 1, { what: "a reply on the original channel" });
      expect(lastPrompt()).toContain("You are Coworker.");
      expect(agentRequests(model).at(-1)!.model).toBe("coworker");

      // Left in place, the file is not tried again: each try would stop the working channels again.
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

    // Eve is on the list now: her next DM wakes the bot, and the channel did not connect again.
    writeFileSync(file, withList([`${CHANNEL}:@alice`, `${CHANNEL}:#team`, `${CHANNEL}:@eve`]));
    await waitFor(() => applied() === 2, { what: "the longer list" });
    gateway.say("dm-eve", "eve", "it is me again");
    await waitFor(() => gateway.sent().length === 3, { what: "the reply to eve" });
    expect(gateway.output.filter((line) => line.message === "channel connected")).toHaveLength(1);

    writeFileSync(file, withList(["@eve"]));
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toBe(
      `${file}: channel ${CHANNEL}: "@eve" in "wakeFrom" is not an address of this channel; use the address the log gives, such as "${CHANNEL}:@123456789"\n`,
    );
    writeFileSync(file, withList(`${CHANNEL}:@eve`));
    await waitFor(() => readFileSync(errorFile, "utf8").includes("must be a list"), { what: "the next error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`${file}: channel ${CHANNEL}: "wakeFrom" must be a list of addresses, such as ["${CHANNEL}:@123456789"]\n`);
  });

  it("takes the thinking level max, also for a model without it, and names the levels when one is wrong", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    const definition = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    // The fake model has no thinking levels: pi makes max the nearest one it has.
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
    // Values that were wrong then do not matter now.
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

    // The start of each request stays as it was, so the provider's prompt cache keeps serving it.
    writeFileSync(index, "- [New fact](new.md) — the second index\n");
    gateway.say("general", "alice", `@${ME} still the same page?`);
    await waitFor(() => gateway.sent().length === 2, { what: "the second reply" });
    expect(lastPrompt()).toContain("the first index");
    expect(lastPrompt()).not.toContain("the second index");

    expect((await gateway.run(["turn-page", "--note", "a new page"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} and on the new page?`);
    await waitFor(() => gateway.sent().length === 3, { what: "the reply on the new page" });
    expect(lastPrompt()).toContain("the second index");
    expect(lastPrompt()).not.toContain("the first index");
  });

  it("adds the look routine at the first start, and not again once it was removed", async () => {
    model = await startFakeModel();
    // A bot.json of an earlier version, with the fallback check-in's setting, still loads.
    gateway = new TestGateway({ model, look: true, settings: { fallbackWakeMinutes: 45 } });
    await gateway.start();
    const list = async () => (await gateway.run(["routine", "list"])).stdout;
    const look = await list();
    expect(look).toContain(`- look: cron "0 8-22/3 * * *", starts a child with the brief ${JSON.stringify(LOOK.child)}`);
    // In this computer's time zone, every 3 hours from 8:00 to 22:00.
    expect(look).toMatch(/next: \d{4}-\d{2}-\d{2} (08|11|14|17|20):00:00 /);
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(lastPrompt()).toContain("Pots added a default routine named look to each bot once");
    expect(lastPrompt()).not.toContain("fallback check-in");
    expect(existsSync(join(gateway.botDir, "bot.json.error"))).toBe(false);

    // A person or the bot removed it: a restart does not bring it back, and the prompt does not say that it runs.
    expect((await gateway.run(["routine", "remove", "look"])).stdout).toBe("Removed routine look.\n");
    await gateway.stop();
    await gateway.start();
    expect(await list()).toBe("No routines added.\n");
    gateway.say("general", "alice", `@${ME} still there?`);
    await waitFor(() => gateway.sent().length === 2, { what: "the reply after the restart" });
    expect(lastPrompt()).toContain("It may since have been changed or removed, and Pots does not add it again; pots routine list says what runs now.");
    expect(lastPrompt()).not.toMatch(/Your routine look starts/);
  });

  it("keeps a bot's own routine named look at the upgrade, and adds no look beside it", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, look: true });
    await gateway.start();
    // A bot of an earlier version, which had a --note routine of its own named look.
    expect((await gateway.run(["routine", "remove", "look"])).status).toBe(0);
    expect((await gateway.run(["routine", "add", "look", "--every", "1d", "--note", "look at the build"])).status).toBe(0);
    await gateway.stop();
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.exec("DELETE FROM bot_state WHERE key = 'look_added'");
    db.close();
    await gateway.start();
    const listed = (await gateway.run(["routine", "list"])).stdout;
    expect(listed).toContain('- look: every 1d, wakes the bot with the note "look at the build"');
    expect(listed).not.toContain("starts a child");
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    // The prompt points to the routine list, not to a look that this routine is not.
    expect(lastPrompt()).toContain("pots routine list says what runs now");
    expect(lastPrompt()).not.toMatch(/Your routine look starts/);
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

    // Windows does not delete a file that is open, and the running bot keeps its bot.sqlite open: there the bot stops
    // when its bot.json goes, and then the rest of its folder can go.
    rmSync(process.platform === "win32" ? join(second, "bot.json") : second, { recursive: true, force: true });
    await waitFor(() => gateway.output.some((line) => line.bot === "second" && line.message === "bot stopped"), { what: "the second bot to stop" });
    rmSync(second, { recursive: true, force: true });
    expect(await status()).toEqual(["coworker: Coworker, fake/coworker, idle, channels test"]);
    // The first bot goes on as before.
    gateway.say("general", "alice", `@${ME} are you still here?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the first bot's reply" });
    await pause(500);
  });
});
