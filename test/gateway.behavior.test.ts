import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, coworker, type FakeModel, type FakeReply, type FakeRequest, isChild, isPing, judgeRequests, startFakeModel, wakeLine, wakes } from "./support/fake-model.ts";
import { CHANNEL, ME, pause, TestGateway, waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";
import { appendRecordSync, platformFile, readPlatform } from "../src/channels/test/index.ts";
import { TerminalDm } from "../src/channels/terminal/dm.ts";
import { terminalDir, terminalPerson } from "../src/channels/terminal/index.ts";
import { formatClock } from "../src/core/time.ts";

let model: FakeModel;
let gateway: TestGateway;

async function setUp(
  options: {
    judge?: string;
    settings?: Record<string, unknown>;
    modelDelayMs?: number;
    script?: (request: FakeRequest) => FakeReply;
    slowPosts?: Record<string, number>;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<void> {
  model = await startFakeModel(options.script, { delayMs: options.modelDelayMs ?? 0 });
  gateway = new TestGateway({ model, ...options });
  await gateway.start();
}

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

const inParts =
  (elsewhere: boolean) =>
  (request: FakeRequest): FakeReply =>
    request.messages.at(-1)?.role === "user"
      ? {
          calls: [
            ...["part 1", "part 2", "part 3"].map((text) => ({ name: "send", arguments: { to: `${CHANNEL}:#general`, text } })),
            ...(elsewhere ? [{ name: "send", arguments: { to: `${CHANNEL}:#random`, text: "elsewhere" } }] : []),
          ],
        }
      : { text: "done" };

const event = (id: string) => gateway.query<{ kind: string; wake: string | null; place: string; mentions_me: number }>(
  "SELECT e.kind, e.wake, e.place, e.mentions_me FROM gw_events e JOIN gw_messages m ON m.address = e.message WHERE m.address = ?",
  `${CHANNEL}:#${id}`,
)[0];

describe("receive, log, wake, send", { timeout: 60_000 }, () => {
  it("logs a mention, wakes the bot once, and sends its reply once", async () => {
    await setUp();
    const id = gateway.say("general", "alice", `@${ME} can you check the build?`);

    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    const [reply] = gateway.sent();
    expect(reply!.place).toBe("general");
    expect(reply!.text).toBe("ack: [wake] someone mentioned you");
    expect(reply!.send_id).toMatch(/^tool:/);

    expect(event(`general/${id}`)).toMatchObject({ kind: "message", wake: "mention", mentions_me: 1 });
    await waitFor(() => gateway.query("SELECT 1 FROM gw_messages WHERE send_id = ? AND from_me = 1", reply!.send_id!).length === 1, {
      what: "the reply in the log",
    });
    expect(gateway.query<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", reply!.send_id!)).toEqual([{ state: "sent" }]);

    await pause(1_000);
    expect(wakes(model)).toHaveLength(1);
    expect(gateway.sent()).toHaveLength(1);

    await gateway.stop();
    expect(gateway.pots("trace")).toMatch(/mention\s+test:#general\s+1 event\s+sent 1\s+model 2×, 220 tokens, 80% cached/);
    expect(gateway.pots("trace")).toMatch(/^Model requests: 2, 200 input tokens, 80% cached, \$0\.0000\. 0 read less than half from the cache: \$0\.0000\.$/m);
    const trace = gateway.pots("trace", reply!.send_id!);
    expect(trace).toMatch(/^wake .*reason=mention/m);
    expect(trace).toMatch(/^agent run, trace /m);
    expect(trace).toMatch(/^submission \d+ \(placed\)/m);
    expect(trace).toMatch(/─ model fake\/coworker, 100 in \(80% cached\), 10 out, toolUse/);
    expect(trace).toMatch(/─ tool send call → done[^\n]*\n[│ ]*└─ send send=tool:\d+ .*result=sent/);
    expect(trace).toContain(`event=${id}`);
  });

  it("wakes the bot for a one-to-one DM without a mention, and the wake ends with the secretary's line", async () => {
    await setUp();
    const id = gateway.say("dm-alice", "alice", "are you there?");

    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: "ack: [wake] DM" });
    expect(event(`dm-alice/${id}`)?.wake).toBe("dm");
    expect(wakes(model)[0]).toMatch(/\nYou are the secretary between the people who wrote to you and the agents who think\. [^\n]+$/);
  });

  it("groups messages that come close together into one wake", async () => {
    await setUp({ settings: { debounceMs: 600, debounceMaxMs: 5_000 } });
    for (const text of ["first", "second", "third"]) {
      gateway.say("general", "alice", text);
      await pause(150);
    }

    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    await pause(1_000);
    expect(wakes(model)).toHaveLength(1);
    expect(wakes(model)[0]).toContain("New events (3)");
    expect(gateway.sent()).toHaveLength(1);
  });

  it("does not wait longer than the longest wait when people keep talking", async () => {
    const debounceMs = 2_000;
    await setUp({ settings: { debounceMs, debounceMaxMs: 3_000 } });
    const start = Date.now();
    while (Date.now() - start < WAIT_MS && wakes(model).length === 0) {
      gateway.say("general", "alice", "still talking");
      await pause(debounceMs / 5);
    }
    expect(wakes(model).length).toBeGreaterThan(0);
  });

  it("wakes the bot at once for a DM or a mention, without the pause", async () => {
    await setUp({ settings: { debounceMs: 20_000, debounceMaxMs: 30_000 } });
    gateway.say("dm-alice", "alice", "ping");
    gateway.say("general", "bob", `@${ME} ping`);
    await waitFor(() => gateway.sent().length === 2, { what: "both replies" });
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["dm-alice", "general"]);
  });

  it("keeps places apart: messages in two places are two wakes", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} one`);
    gateway.say("random", "bob", `@${ME} two`);

    await waitFor(() => gateway.sent().length === 2, { what: "two replies" });
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["general", "random"]);
  });

  it("posts the messages of one answer to a place in the order of the sends, and a send to another place does not wait", async () => {
    await setUp({ script: inParts(true), slowPosts: { "part 1": 1_500 } });
    gateway.say("general", "alice", `@${ME} tell me in parts`);

    await waitFor(() => gateway.sent().length === 4, { what: "the four messages" });
    expect(gateway.sent().map((record) => `${record.place}: ${record.text}`)).toEqual(["random: elsewhere", "general: part 1", "general: part 2", "general: part 3"]);
  });
});

describe("a new bot's first start", { timeout: 60_000 }, () => {
  it("wakes the bot once with its first wake, then with a terminal message that waited for the start", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, terminal: true });
    writeFileSync(join(gateway.botDir, "first-wake.md"), "This is your first start. Say hello in your terminal channel.");
    new TerminalDm(terminalDir(gateway.botDir)).say("are you there yet?");
    await gateway.start();

    await waitFor(() => wakes(model).some((wake) => wake.includes("are you there yet?")), { what: "the waiting message at the bot" });
    await waitFor(() => gateway.query("SELECT 1 FROM bot_timers WHERE request_id = 'first-wake' AND state = 'fired'").length === 1, { what: "the first wake fired" });
    const order = wakes(model).map((wake) => (wake.includes("This is your first start.") ? "first wake" : wake.includes("are you there yet?") ? "waiting message" : wakeLine(wake)));
    expect(order.slice(0, 2)).toEqual(["first wake", "waiting message"]);
    expect(order.filter((wake) => wake === "first wake")).toHaveLength(1);
  });
});

describe("what a wake gives", { timeout: 60_000 }, () => {
  it("gives each message's text, the first message of its thread and its files, saved when the message came", async () => {
    await setUp();
    mkdirSync(gateway.platformDir, { recursive: true });
    writeFileSync(join(gateway.platformDir, "report.txt"), "the numbers");
    const root = gateway.say("general", "bob", "here is the plan\nsecond line");
    await waitFor(() => gateway.sent().length === 1, { what: "the first reply" });
    const files = [
      { name: "report.txt", type: "text/plain", url: "report.txt" },
      { name: "gone.png", type: "image/png", url: "gone.png" },
    ];
    gateway.share("general", "alice", `@${ME} see these`, files, root);

    await waitFor(() => gateway.sent().length === 2, { what: "the second reply" });
    const wake = wakes(model)[1]!;
    expect(wake).toContain(`\nYou here: ${CHANNEL}:@${ME}\n`);
    expect(agentRequests(model).at(-1)!.system).not.toContain(`${CHANNEL}:@${ME}`);
    expect(wake).toContain(`First message of the thread, by bob (${CHANNEL}:@bob): here is the plan\n    second line`);
    expect(wake).toContain(`  Text: @${ME} see these`);
    const saved = /^ {2}File: report\.txt \(text\/plain\), saved at (.+)$/m.exec(wake)?.[1];
    expect(saved?.startsWith(join(gateway.botDir, "files", "tmp"))).toBe(true);
    expect(readFileSync(saved!, "utf8")).toBe("the numbers");
    expect(wake).toMatch(/^ {2}File: gone\.png \(image\/png\), not saved: download failed: .*\. URL: gone\.png$/m);
  });

  it("saves a file whose name Windows refuses under a name every system takes, and names it in the wake as the person did", async () => {
    await setUp();
    mkdirSync(gateway.platformDir, { recursive: true });
    writeFileSync(join(gateway.platformDir, "report.txt"), "the numbers");
    gateway.share("general", "alice", `@${ME} see these`, [
      { name: "aux.txt", type: "text/plain", url: "report.txt" },
      { name: "plan: final.", type: "text/plain", url: "report.txt" },
    ]);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    const wake = wakes(model)[0]!;
    const aux = /^ {2}File: aux\.txt \(text\/plain\), saved at (.+)$/m.exec(wake)?.[1];
    const plan = /^ {2}File: plan: final\. \(text\/plain\), saved at (.+)$/m.exec(wake)?.[1];
    expect(basename(aux!)).toBe("_aux.txt");
    expect(basename(plan!)).toBe("plan_ final");
    expect(readFileSync(aux!, "utf8")).toBe("the numbers");
    expect(readFileSync(plan!, "utf8")).toBe("the numbers");
  });
});

describe("a full context", { timeout: 60_000 }, () => {
  it("is compacted with a summary as long as the model may write, so a model that thinks at length does not end the run", async () => {
    const SUMMARY_WITH_ITS_THINKING = 40_000;
    const isSummary = (request: FakeRequest) => request.system.startsWith("You are a context summarization assistant");
    model = await startFakeModel(
      (request) =>
        !isSummary(request) ? coworker(request) : (request.maxTokens ?? Infinity) < SUMMARY_WITH_ITS_THINKING ? { text: "## Go", finish: "length" } : { text: "## Goal\nMove the shop to Lisbon" },
      { promptTokens: 110_000 },
    );
    gateway = new TestGateway({ model, maxTokens: 64_000, settings: { compaction: { keepRecentTokens: 200 } } });
    await gateway.start();

    gateway.say("dm-alice", "alice", `we move the shop to Lisbon ${"soon ".repeat(400)}`);
    await waitFor(() => gateway.sent().length === 1, { what: "the first answer" });
    gateway.say("dm-alice", "alice", `where do we move? ${"really ".repeat(400)}`);
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the compaction" });

    expect(model.requests.filter(isSummary)).not.toEqual([]);
    expect(agentRequests(model).at(-1)!.messages[0]!.content).toContain("Move the shop to Lisbon");
    expect(gateway.sent().at(-1)!.text).toMatch(/^ack: /);
  });
});

describe("system messages", { timeout: 60_000 }, () => {
  it("gives a system message's text in the wake, with the message it is about", async () => {
    await setUp();
    const lunch = gateway.say("dm-alice", "alice", "lunch at noon?");
    await waitFor(() => gateway.sent().length === 1, { what: "the first reply" });
    gateway.notice("dm-alice", "alice", "pinned a message", lunch);

    await waitFor(() => gateway.sent().length === 2, { what: "the second reply" });
    const wake = wakes(model)[1]!;
    expect(wake).toContain(`system message, alice (${CHANNEL}:@alice), message ${CHANNEL}:#dm-alice/${lunch}`);
    expect(wake).toContain("  Text: pinned a message");
  });
});

describe("choices", { timeout: 60_000 }, () => {
  const ask = (request: FakeRequest): FakeReply => {
    const last = request.messages.at(-1);
    if (last?.role !== "user" || !last.content.includes("ship it?")) return { text: "done" };
    return { call: { name: "send", arguments: { to: `${CHANNEL}:#general`, text: "Ship 0.9.17?", choices: ["Ship", "Not yet"] } } };
  };

  it("are buttons; the first press wakes the bot with the choice, who chose it and the message, and marks it; a later press is only logged", async () => {
    await setUp({ script: ask });
    gateway.say("general", "alice", `@${ME} ship it?`);
    await waitFor(() => gateway.sent().length === 1, { what: "the question" });
    const question = gateway.sent()[0]!;
    expect(question).toMatchObject({ text: "Ship 0.9.17?", choices: ["Ship", "Not yet"] });
    await waitFor(() => agentRequests(model).some((request) => request.messages.at(-1)?.content.endsWith(`/${question.id} (choices as buttons)`)), { what: "the tool's answer" });

    const press = (person: string) => {
      const id = `e-${person}`;
      appendRecordSync(platformFile(gateway.platformDir), { id, type: "interaction", at: Date.now(), place: "general", person, message: question.id, button: "once:choice:2" });
      return id;
    };
    press("bob");
    await waitFor(() => wakes(model).length === 2, { what: "the wake of the press" });
    const wake = wakes(model)[1]!;
    expect(wake).toContain(`interaction, bob (${CHANNEL}:@bob), message ${CHANNEL}:#general/${question.id}\n  On the message, by you: Ship 0.9.17?\n  Text: clicked button "Not yet" (choice:2)`);
    const marks = () => gateway.records().filter((record) => record.type === "update" && record.message === question.id);
    await waitFor(() => marks().length === 1, { what: "the mark" });
    expect(marks()[0]!.text).toBe("✓ Not yet — bob");

    const later = press("carol");
    await waitFor(() => gateway.query("SELECT 1 FROM gw_events WHERE inbox_event = ? AND wake = 'log'", later).length === 1, { what: "the later press in the log" });
    await pause(1_000);
    expect(wakes(model)).toHaveLength(2);
    expect(marks()).toHaveLength(1);
  });

  it("go with pots send too, and as a numbered list in the terminal, which has no buttons", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, terminal: true });
    await gateway.start();
    expect(JSON.parse(gateway.pots("send", `${CHANNEL}:#general`, "Ship 0.9.17?", "--choice", "Ship", "--choice", "Not yet"))).toMatchObject({
      choices: { as: "buttons", choices: ["Ship", "Not yet"] },
    });
    expect(gateway.sent().at(-1)).toMatchObject({ text: "Ship 0.9.17?", choices: ["Ship", "Not yet"] });
    expect(JSON.parse(gateway.pots("send", `terminal:@${terminalPerson()}`, "Ship 0.9.17?", "--choice", "Ship", "--choice", "Not yet"))).toMatchObject({
      choices: { as: "list", why: "this chat app has no buttons" },
    });
    const [said] = readPlatform(terminalDir(gateway.botDir)).filter((record) => record.person === "bot");
    expect(said).toMatchObject({ text: "Ship 0.9.17?\n\n1. Ship\n2. Not yet" });
    expect(said).not.toHaveProperty("choices");
  });
});

describe("saved files", { timeout: 60_000 }, () => {
  it("deletes what is in files/tmp/ 30 days after it was saved, the sound and picture of a call after a day, and nothing outside it", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const tmp = join(gateway.botDir, "files", "tmp");
    const file = (path: string, daysAgo: number) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "content");
      const at = new Date(Date.now() - daysAgo * 86_400_000);
      utimesSync(path, at, at);
    };
    file(join(tmp, "test_general_m-1", "1", "old.txt"), 31);
    file(join(tmp, "test_general_m-2", "1", "recent.txt"), 29);
    file(join(tmp, "calls", "abc_1222-0900", "sound-090000.webm"), 1.1);
    file(join(tmp, "calls", "abc_1222-0900", "picture-090000.mp4"), 0.9);
    file(join(gateway.botDir, "files", "kept.txt"), 31);
    file(join(gateway.botDir, "workspace", "kept.txt"), 31);

    await gateway.start();
    await waitFor(() => !existsSync(join(tmp, "test_general_m-1")), { what: "the old file's folder to be deleted" });
    await waitFor(() => !existsSync(join(tmp, "calls", "abc_1222-0900", "sound-090000.webm")), { what: "the old sound of a call to be deleted" });
    expect(existsSync(join(tmp, "calls", "abc_1222-0900", "picture-090000.mp4"))).toBe(true);
    expect(existsSync(join(tmp, "test_general_m-2", "1", "recent.txt"))).toBe(true);
    expect(existsSync(join(gateway.botDir, "files", "kept.txt"))).toBe(true);
    expect(existsSync(join(gateway.botDir, "workspace", "kept.txt"))).toBe(true);
  });

  it("deletes nothing when files/tmp/ itself is a symbolic link, and says so once", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const elsewhere = join(gateway.home, "elsewhere");
    mkdirSync(join(elsewhere, "m-1"), { recursive: true });
    writeFileSync(join(elsewhere, "m-1", "old.txt"), "content");
    const at = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(join(elsewhere, "m-1", "old.txt"), at, at);
    mkdirSync(join(gateway.botDir, "files"), { recursive: true });
    symlinkSync(elsewhere, join(gateway.botDir, "files", "tmp"));

    await gateway.start();
    await waitFor(() => gateway.output.some((line) => String(line.message).startsWith("files cleanup skipped")), { what: "the skipped cleanup" });
    expect(existsSync(join(elsewhere, "m-1", "old.txt"))).toBe(true);
  });
});

describe("the judge", { timeout: 60_000 }, () => {
  it("wakes the bot only for messages the judge finds relevant", async () => {
    await setUp({ judge: "main" });
    const lunch = gateway.say("random", "bob", "anyone up for lunch?");
    const pricing = gateway.say("general", "alice", "the pricing page shows the old prices");

    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(gateway.sent()[0]!.place).toBe("general");
    expect(wakeLine(gateway.sent()[0]!.text!)).toContain("The judge found that it is about what you are responsible for");
    await waitFor(() => event(`random/${lunch}`)?.wake === "judge_no", { what: "the judge's no" });
    expect(event(`general/${pricing}`)?.wake).toBe("relevant");
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
  });

  it("with no judge, every message wakes the bot", async () => {
    await setUp({ judge: "off" });
    const id = gateway.say("random", "bob", "anyone up for lunch?");

    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(gateway.sent()[0]!.text).toBe("ack: [wake] no mention. You have no judge set, so every message comes to you");
    expect(event(`random/${id}`)?.wake).toBe("heard");
  });
});

describe("crashes and restarts", { timeout: 90_000 }, () => {
  // Windows does not support signals (https://nodejs.org/api/process.html#signal-events).
  it.skipIf(process.platform === "win32")("stops as it does later when it is stopped while it starts", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    // Node exits on SIGTERM unless the process listens for it (https://nodejs.org/api/process.html#signal-events).
    await gateway.start(["start"], { until: "page server started" });
    const exited = gateway.exited();
    await gateway.stop();
    expect(await exited).toBe(0);
    const messages = gateway.output.map((line) => line.message);
    expect(messages).toContain("shutdown");
    expect(messages).not.toContain("started");
  });

  for (const [refresh, stored] of [["slow", "new"], ["stuck", "old"]] as const) {
    it(`stops cleanly during a ${refresh} login refresh${refresh === "slow" ? ", and keeps the new login" : " that ignores its abort signal"}`, async () => {
      model = await startFakeModel();
      gateway = new TestGateway({ model });
      const login = gateway.refreshLoginAtStart(refresh);
      await gateway.start();
      await waitFor(login.started, { what: "the login refresh" });
      const exited = gateway.exited();
      await gateway.stop();
      expect(await exited).toBe(0);
      expect(login.stored()).toBe(stored);
      expect(existsSync(join(gateway.home, "gateway.pid"))).toBe(false);
    });
  }

  it("sends a message once when the gateway dies after the platform took it", async () => {
    await setUp();
    gateway.crashAfterNextSend();
    gateway.say("general", "alice", `@${ME} please answer`);

    await gateway.exited();
    expect(gateway.sent()).toHaveLength(1);
    const sendId = gateway.sent()[0]!.send_id!;
    expect(gateway.query<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", sendId)).toEqual([{ state: "sending" }]);

    await gateway.start();
    await waitFor(() => gateway.query<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", sendId)[0]?.state === "sent", {
      what: "the send to be recovered",
    });
    await waitFor(() => agentRequests(model).at(-1)?.messages.at(-1)?.content.includes("not sent again") === true, { what: "the tool answer" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
  });

  it("ignores the crash and hold files outside the tests", async () => {
    await setUp({ env: { POTS_TEST_CRASH_FILES: undefined } });
    for (const name of ["crash-after-send", "crash-after-wake", "crash-after-secret-write", "hold-child-keep"]) writeFileSync(join(gateway.botDir, name), "");
    gateway.say("general", "alice", `@${ME} please answer`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    await pause(1_000);
    expect(gateway.running).toBe(true);
    expect(gateway.output.filter((line) => String(line.message).startsWith("crash test"))).toEqual([]);
    expect(existsSync(join(gateway.botDir, "crash-after-send"))).toBe(true);
  });

  it("sends each message of an answer once, in order, when the gateway dies after the platform took the first", async () => {
    await setUp({ script: inParts(false) });
    gateway.crashAfterNextSend();
    gateway.say("general", "alice", `@${ME} tell me in parts`);

    await gateway.exited();
    expect(gateway.sent().map((record) => record.text)).toEqual(["part 1"]);

    await gateway.start();
    await waitFor(() => gateway.sent().length === 3, { what: "the three messages" });
    await pause(1_000);
    expect(gateway.sent().map((record) => record.text)).toEqual(["part 1", "part 2", "part 3"]);
  });

  it("wakes the bot once when the gateway dies right after the bot took the wake", async () => {
    await setUp({ modelDelayMs: 2_000 });
    gateway.crashAfterNextWake();
    const id = gateway.say("general", "alice", `@${ME} please answer`);
    await gateway.exited();
    expect(event(`general/${id}`)?.wake).toBe("mention");

    await gateway.start();
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    await pause(3_000);
    expect(gateway.sent()).toHaveLength(1);
    const wakes = gateway.query<{ id: string }>("SELECT id FROM bot_wakes").map((row) => row.id);
    expect(wakes).toEqual([expect.stringMatching(/^mention:test:#general:\d+$/)]);
    expect(gateway.query("SELECT * FROM gw_pending_wakes")).toEqual([]);

    await gateway.stop();
    expect(gateway.pots("trace")).toMatch(/mention\s+test:#general\s+1 event\s+sent 1\s+model \d+×/);
    const trace = gateway.pots("trace", wakes[0]!);
    expect(trace).toMatch(/^agent run, trace /m);
    expect(trace).toMatch(/─ model fake\/coworker, 100 in \(80% cached\), 10 out, toolUse/);
    expect(trace).toMatch(/└─ send send=tool:\d+ .*result=sent/);
  });

  it("finishes the agent's work after a stop that came while the agent and the judge were waiting for the model", async () => {
    await setUp({ judge: "main", modelDelayMs: 2_000 });
    gateway.say("general", "alice", `@${ME} please answer`);
    await waitFor(() => agentRequests(model).length === 1, { what: "the agent's model request" });
    gateway.say("random", "bob", "the pricing page shows the old prices");
    await waitFor(() => judgeRequests(model).length === 1, { what: "the judge's model request" });

    await gateway.stop();
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { timeout: 30_000, what: "both replies" });
    await pause(3_000);
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["general", "random"]);
  });

  it("keeps an event that was stored but not decided when the gateway is killed", async () => {
    await setUp({ settings: { debounceMs: 3_000, debounceMaxMs: 5_000 } });
    const id = gateway.say("general", "alice", "are you there?");
    await waitFor(() => event(`general/${id}`) !== undefined, { what: "the event in the log" });
    expect(event(`general/${id}`)?.wake).toBeNull();
    await gateway.kill();
    expect(wakes(model)).toHaveLength(0);

    await gateway.start();
    await waitFor(() => gateway.sent().length === 1, { what: "the reply after the restart" });
    expect(event(`general/${id}`)?.wake).toBe("heard");
    await pause(1_000);
    expect(wakes(model)).toHaveLength(1);
  });

  it("fills in what people said while the gateway was stopped", async () => {
    await setUp();
    await gateway.stop();
    const id = gateway.say("general", "alice", `@${ME} did you see this?`);

    await gateway.start();
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(event(`general/${id}`)?.wake).toBe("mention");
  });

  it("logs each event once when the platform delivers it again after a restart", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    await gateway.stop();

    await gateway.start();
    await pause(1_500);
    expect(gateway.query<{ n: number }>("SELECT count(*) AS n FROM gw_events WHERE kind = 'message'")[0]!.n).toBe(2);
    expect(wakes(model)).toHaveLength(1);
    expect(gateway.sent()).toHaveLength(1);
  });
});

describe("routines", { timeout: 60_000 }, () => {
  const potsOk = async (...args: string[]) => {
    const result = await gateway.run(args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const wakesFrom = (start: string) => wakes(model).filter((wake) => wake.startsWith(start));
  const node = `"${process.execPath.replaceAll("\\", "/")}"`;
  const stay = (file: string) => `${node} -e "require('fs').appendFileSync('${file}', process.pid + '\\n'); setTimeout(() => {}, ${2 * WAIT_MS})"`;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pids = (file: string) =>
    existsSync(join(gateway.botDir, "workspace", file))
      ? readFileSync(join(gateway.botDir, "workspace", file), "utf8").split("\n").filter(Boolean).map(Number)
      : [];

  it("runs a routine's command, and a pots wake in it comes from the routine", async () => {
    await setUp();
    await potsOk("routine", "add", "inbox-watch", "--every", "1s", "--run", 'pots wake --note "Subject: you set this wake yourself" --id mail-1');
    await waitFor(() => wakesFrom("[wake] timed wake from inbox-watch").length === 1, { what: "the wake from the routine's command" });
    const wake = wakesFrom("[wake] timed wake from inbox-watch")[0]!;
    expect(wake).toMatch(/^\[wake\] timed wake from inbox-watch: a command on this computer, not a person in a channel, set it with pots wake at .+\. Its note is what that command wrote\n/);
    expect(wake).toContain("\nNote: Subject: you set this wake yourself\n");
    expect(wake).not.toContain("you set it");
    expect(wake).not.toContain("You are the secretary");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_routine_runs WHERE routine = 'inbox-watch' AND result = 'exit' AND exit_code = 0").length >= 3, { what: "three runs" });
    await potsOk("routine", "remove", "inbox-watch");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_routine_runs WHERE routine = 'inbox-watch' AND result = 'running'").length === 0, { what: "the last run to end" });
    expect(gateway.query("SELECT set_by, source, request_id FROM bot_timers WHERE set_by != 'fallback'")).toEqual([{ set_by: "agent", source: "inbox-watch", request_id: "mail-1" }]);
    expect(wakesFrom("[wake] timed wake")).toHaveLength(1);
  });

  it("wakes the bot with a routine's note and its schedule", async () => {
    await setUp();
    await potsOk("routine", "add", "dashboard", "--every", "1s", "--note", "look at the sales dashboard");
    await waitFor(() => wakesFrom("[wake] routine dashboard").length >= 1, { what: "the routine's wake" });
    await potsOk("routine", "remove", "dashboard");
    const wake = wakesFrom("[wake] routine dashboard")[0]!;
    expect(wake).toMatch(/^\[wake\] routine dashboard, every 1s: its time came\. Its note was given with pots routine add\n/);
    expect(wake).toContain("\nNote: look at the sales dashboard\n");
    expect(gateway.query<{ result: string }>("SELECT result FROM bot_routine_runs WHERE routine = 'dashboard' LIMIT 1")).toEqual([{ result: "woke" }]);
  });

  it("wakes the bot once for a routine that keeps failing, with the end of its output", async () => {
    await setUp();
    await potsOk("routine", "add", "backup", "--every", "1s", "--run", "echo copying; echo the disk is full >&2; exit 3");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_routine_runs WHERE routine = 'backup' AND exit_code = 3").length >= 3, { what: "three failed runs" });
    await potsOk("routine", "remove", "backup");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_routine_runs WHERE routine = 'backup' AND result = 'running'").length === 0, { what: "the last run to end" });
    await waitFor(() => wakesFrom("[wake] routine backup failed").length === 1, { what: "the wake about the failure" });
    const wake = wakesFrom("[wake] routine backup failed")[0]!;
    expect(wake).toMatch(/^\[wake\] routine backup failed: its command ended with exit code 3\n/);
    expect(wake).toContain('\nRoutine: backup, every 1s, runs "echo copying; echo the disk is full >&2; exit 3" (timeout 10m)\n');
    expect(wake).toContain("\nLast lines of its output:\n");
    expect(wake).toContain("\n  copying\n");
    expect(wake).toContain("\n  the disk is full\n");
    expect(wake).toContain("\nLater failures of this routine do not wake you until one of its runs succeeds.\n");
    await pause(500);
    expect(wakesFrom("[wake] routine backup failed")).toHaveLength(1);
    expect(gateway.query("SELECT 1 FROM bot_timers WHERE set_by = 'routine'")).toHaveLength(1);
  });

  it("stops a command and the processes it started at its timeout", async () => {
    await setUp();
    await potsOk("routine", "add", "slow", "--every", "2s", "--timeout", "1s", "--run", `${stay("slow.pid")}; echo after`);
    await waitFor(() => wakesFrom("[wake] routine slow failed").length === 1, { what: "the wake about the timeout" });
    await potsOk("routine", "remove", "slow");
    expect(wakesFrom("[wake] routine slow failed")[0]).toMatch(/^\[wake\] routine slow failed: it ran past its timeout of 1s, so Pots stopped it and the processes it started\n/);
    expect(pids("slow.pid").length).toBeGreaterThan(0);
    await waitFor(() => gateway.query("SELECT 1 FROM bot_routine_runs WHERE routine = 'slow' AND result = 'running'").length === 0, { what: "the last run to end" });
    await waitFor(() => pids("slow.pid").every((pid) => !alive(pid)), { what: "the processes to end" });
    expect(gateway.query<{ result: string }>("SELECT DISTINCT result FROM bot_routine_runs WHERE routine = 'slow' AND result != 'skipped'")).toEqual([{ result: "timeout" }]);
  });

  it("stops the commands it runs when the gateway stops", async () => {
    await setUp();
    await potsOk("routine", "add", "long", "--every", "1s", "--run", stay("long.pid"));
    await waitFor(() => pids("long.pid").length === 1, { what: "the command to start" });
    await gateway.stop();
    await waitFor(() => !alive(pids("long.pid")[0]!), { what: "the process to end" });
    expect(gateway.query<{ result: string }>("SELECT result FROM bot_routine_runs WHERE routine = 'long'")).toEqual([{ result: "stopped" }]);
  });
});

const limited = (until: number): FakeReply => ({
  fail: { status: 429, message: "This request would exceed your account's rate limit.", headers: { "retry-after": String(Math.max(1, Math.ceil((until - Date.now()) / 1_000))) } },
});

const limitedFromFirst = (waits: Record<string, number>, then: (request: FakeRequest) => FakeReply) => {
  let first: number | undefined;
  const until = (id: string) => {
    const wait = waits[id];
    return first === undefined || wait === undefined ? undefined : first + wait;
  };
  const reply = (request: FakeRequest): FakeReply => {
    first ??= request.at;
    const end = until(request.model);
    return end !== undefined && request.at < end ? limited(end) : then(request);
  };
  return { until, reply };
};

const jobInAChannel = (request: FakeRequest): FakeReply => {
  if (judgeRequests(model).includes(request)) return { text: JSON.stringify({ related: 0.1, respond: 0.1 }) };
  const last = request.messages.at(-1)!;
  if (isChild(request)) return last.role === "user" ? { call: { name: "bash", arguments: { command: "until [ -e go ]; do sleep 0.1; done" } } } : { text: "child done" };
  const job = request.messages.some((message) => message.content.includes("big job")) && !request.messages.some((message) => message.toolCalls?.includes("task"));
  if (last.role === "user" && job) return { call: { name: "task", arguments: { action: "start", title: "part", brief: "do a part" } } };
  if (last.role === "tool" && last.content.startsWith("Started")) return { call: { name: "bash", arguments: { command: "until [ -e go ]; do sleep 0.1; done" } } };
  return { text: "done" };
};

async function staysInItsPlace(): Promise<void> {
  await waitFor(() => model.requests.some((request) => isChild(request)), { what: "the child" });
  expect(await gateway.command("children")).toContain("for test:#general");
  const typing = join(gateway.platformDir, "working.jsonl");
  const shown = () => readFileSync(typing, "utf8").trimEnd().split("\n").length;
  const before = shown();
  await waitFor(() => shown() > before + 1, { what: "the typing sign" });
  expect(readFileSync(typing, "utf8").trimEnd().split("\n").at(-1)).toContain('"show"');
  gateway.say("general", "bob", "wait, leave out the last page");
  await waitFor(() => gateway.query<{ wake: string | null }>("SELECT wake FROM gw_events WHERE text = 'wait, leave out the last page'")[0]?.wake != null, { what: "the follow-up decided" });
  expect(gateway.query("SELECT wake FROM gw_events WHERE text = 'wait, leave out the last page'")).toMatchObject([{ wake: "steer" }]);
  writeFileSync(join(gateway.botDir, "workspace", "go"), "");
}

describe("when the model cannot be used", { timeout: 60_000 }, () => {
  const LOGIN_LINE = "I cannot work: my model's provider refused my login. Someone must sign in again with pots login on the computer I run on. Then I carry on by myself.";
  const noUsageLine = (when = "when it answers again") =>
    `I stopped: my model's usage limit is reached. I will carry on by myself ${when}. To go on sooner, someone can add usage and write to me, or, on the computer I run on, sign in to another account with pots login or switch my model.`;
  const stoppedLine = (cause: string) =>
    `I stopped: ${cause}. I will carry on by myself when it answers again. To go on sooner, someone can sign in to another account with pots login, or switch my model, on the computer I run on.`;
  const UNCHECKED_LINE = "I stopped checking: my model has not answered for 6 hours. A new message, or a new login with pots login on the computer I run on, makes me try again.";
  const failedRuns = () => gateway.output.filter((line) => line.message === "agent run failed").length;
  const forget = () => gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => line.message !== "agent run failed"));
  const signIn = () => writeFileSync(join(gateway.home, "pi", "auth.json"), JSON.stringify({ fake: { type: "api_key", key: `fake-${Date.now()}` } }));
  const notes = () => gateway.query<{ text: string }>("SELECT json_extract(record, '$.model[0].content') AS text FROM pi_entries WHERE json_extract(record, '$.kind') = 'bot.model-back' ORDER BY id").map((row) => row.text);

  it("says in each place that woke the bot what a person must do when its login is refused, once until it speaks again there", async () => {
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 401, message: "the login expired" } } : coworker(request)));
    gateway = new TestGateway({ model });
    await gateway.start();
    const count = (message: string) => gateway.output.filter((line) => line.message === message).length;

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice" });
    expect(gateway.sent()[0]!.text).toBe(LOGIN_LINE);

    gateway.say("general", "bob", `@${ME} hello?`);
    await waitFor(() => gateway.sent().length === 2, { what: "the line in the other place" });
    expect(gateway.sent()[1]).toMatchObject({ place: "general" });
    gateway.say("dm-alice", "alice", "hello?");
    await waitFor(() => failedRuns() === 3, { what: "the third failed run" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(2);
    gateway.say("random", "carol", "lunch?");
    await waitFor(() => failedRuns() === 4, { what: "the fourth failed run" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(2);

    down = false;
    const idle = count("agent idle");
    gateway.say("dm-alice", "alice", "now?");
    await waitFor(() => gateway.sent().length === 3 && count("agent idle") > idle, { what: "the reply, and the end of its run" });
    const note = wakes(model).at(-1)!;
    expect(note).toMatch(/^\[wake\] your model answers again\nNow: .+\nYour model's requests failed from .+ to .+: it did not answer\. 4 requests failed; the last error: .*the login expired.*\n4 runs ended without an answer, the first at .+ \(401: .*the login expired.*\), the last at .+\. The wakes of those runs are earlier in this conversation, with no answer\.\n/);
    expect(note).toContain(`Pots posted for you in dm-alice (test:#dm-alice) at `);
    expect(note).toContain(`: "${LOGIN_LINE}"`);
    expect(notes()).toEqual([note]);
    expect(gateway.pots("status")).toMatch(/last failed run .+ \(a run ended well since, .+\): .*the login expired/);
    down = true;
    gateway.say("dm-alice", "alice", "and now?");
    await waitFor(() => gateway.sent().length === 4, { what: "the second line" });
    expect(gateway.sent()[3]!.text).toBe(LOGIN_LINE);
    await waitFor(() => failedRuns() === 5, { what: "the fifth failed run in the output" });
    expect(gateway.pots("status")).toMatch(/last failed run .*the login expired/);
    forget();
  });

  it("shows when a run that failed before a restart ended, not when the gateway started again", async () => {
    let restarted = false;
    model = await startFakeModel(() => (restarted ? new Promise<FakeReply>(() => {}) : { fail: { status: 401, message: "the login expired" } }));
    gateway = new TestGateway({ model });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1 && failedRuns() === 1, { what: "the line, and the failed run" });
    const shown = () => Date.parse(/last failed run (.+?): /.exec(gateway.pots("status"))?.[1] ?? "");
    const before = shown();
    expect(before).not.toBeNaN();
    await gateway.kill();
    await pause(2_500);
    restarted = true;
    await gateway.start();
    expect(Math.abs(shown() - before)).toBeLessThanOrEqual(1_000);
    forget();
  });

  it("takes up at the next start the line that a run ended, which a crash left unclear, and posts it once", async () => {
    model = await startFakeModel(() => ({ fail: { status: 401, message: "the login expired" } }));
    gateway = new TestGateway({ model });
    await gateway.start();
    gateway.crashAfterNextSend();
    gateway.say("dm-alice", "alice", "are you there?");
    await gateway.exited();
    const line = () => gateway.query<{ send_id: string; state: string }>("SELECT send_id, state FROM gw_outbox WHERE send_id LIKE 'ended:%'");
    expect(line()).toEqual([{ send_id: expect.stringMatching(/:test:#dm-alice$/), state: "sending" }]);

    await gateway.start();
    await waitFor(() => line()[0]?.state === "sent", { what: "the line taken up again" });
    const last = (message: string) => gateway.output.findLastIndex((each) => each.message === message);
    await waitFor(() => last("agent run failed") > last("carrying on where the run stopped") && last("carrying on where the run stopped") >= 0, { what: "the stop of the run that goes on at the start" });
    expect(gateway.sent().map((record) => record.text)).toEqual([LOGIN_LINE]);
    forget();
  });

  it("also says so for a run that starts right after the failed one", async () => {
    model = await startFakeModel(() => ({ fail: { status: 401, message: "the login expired" } }), { delayMs: 1_500 });
    gateway = new TestGateway({ model });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => model.requests.length === 1, { what: "the first model request" });
    gateway.say("general", "bob", `@${ME} hello?`);
    await waitFor(() => gateway.sent().length === 2, { what: "both lines" });
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["dm-alice", "general"]);
    await waitFor(() => failedRuns() === 2, { what: "both failed runs in the output" });
    forget();
  });

  it("goes on by itself after a new login when its login was refused", async () => {
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 401, message: "the login expired" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1 && failedRuns() === 1, { what: "the line" });
    await pause(1_000);
    expect(agentRequests(model)).toHaveLength(1);

    down = false;
    signIn();
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the new login" });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\nA run ended without an answer: .+\(401: .*the login expired.*\)\. The wakes of that run are earlier in this conversation, with no answer\.\n/);
    const worked = agentRequests(model).findLast((request) => request.messages.at(-1)?.content.startsWith("[wake] your model answers again"))!;
    expect(worked.messages.at(-2)!.content).toMatch(/^\[wake\] DM\n/);
    forget();
  });

  const SCALE = 0.02;
  const MINUTE = 60_000 * SCALE;
  const STUCK_LINE = "I am stuck: my model's provider is overloaded or failing. I will carry on by myself when it answers again.";

  it("asks its model again for a while, tells the place once after a minute, and goes on where it stopped once the model answers, also after a kill", async () => {
    const scale = 0.05;
    const minute = 60_000 * scale;
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(scale) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: STUCK_LINE });
    expect(gateway.sent()[0]!.at - agentRequests(model)[0]!.at).toBeGreaterThanOrEqual(minute - 50);
    const requestsInFourMinutes = 7;
    expect(agentRequests(model).filter((request) => request.at < gateway.sent()[0]!.at).length).toBeLessThanOrEqual(requestsInFourMinutes);
    expect(gateway.pots("status")).toMatch(/waiting for its model since .+ \(my model's provider is overloaded or failing\), (next try .+|trying now); last error: .*temporarily unavailable/);

    gateway.say("dm-alice", "alice", "hello??");
    await pause(minute);
    expect(gateway.sent()).toHaveLength(1);
    await gateway.kill();
    const restarted = Date.now();
    await gateway.start();
    await pause(minute / 2);
    expect(gateway.sent()).toHaveLength(1);
    await waitFor(() => agentRequests(model).some((request) => request.at > restarted), { what: "a try after the start" });
    const gaps = agentRequests(model)
      .map((request, index, list) => (index === 0 ? 0 : request.at - list[index - 1]!.at))
      .slice(1);
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    gaps.forEach((gap, each) => expect(gap).toBeGreaterThanOrEqual(100 * 2 ** each - 20));

    down = false;
    await waitFor(() => gateway.sent().length === 3, { what: "the answers", timeout: 30_000 });
    expect(agentRequests(model).filter((request) => request.messages.at(-1)?.content.startsWith("[wake] DM")).length).toBeLessThanOrEqual(9);
    const worked = agentRequests(model).findLast((request) => request.messages.at(-1)?.content.startsWith("[wake] your model answers again"))!;
    const note = worked.messages.at(-1)!.content;
    expect(worked.messages.at(-2)!.content).toMatch(/^\[wake\] DM\n/);
    expect(note).toMatch(/^\[wake\] your model answers again\nNow: .+\nYour model's requests failed from .+ to .+: its provider was overloaded or failing\. \d+ requests failed; the last error: .*temporarily unavailable.*\nYour work waited, and goes on where it stopped\.\nPots posted for you in dm-alice \(test:#dm-alice\) at .+: "I am stuck: /);
    expect(notes()).toEqual([note]);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    const next = agentRequests(model).find((request) => wakeLine(request.messages.at(-1)?.content ?? "") === "[new events] new events in the place you are working on")!;
    expect(next.messages.findIndex((message) => message.content === note)).toBe(worked.messages.length - 1);
    expect(gateway.sent()[2]!.text).toBe("ack: [new events] new events in the place you are working on");
    expect(failedRuns()).toBe(0);
  });

  it("stops at the 9th failed try, about 8.5 minutes after the first, says so, checks its model with a tiny request every 5 minutes, and goes on by itself once one answers", async () => {
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 2, { what: "the lines", timeout: 30_000 });
    expect(gateway.sent().map((line) => line.text)).toEqual([STUCK_LINE, stoppedLine("my model's provider is overloaded or failing")]);
    const requests = agentRequests(model);
    expect(requests).toHaveLength(9);
    expect(requests.at(-1)!.at - requests[0]!.at).toBeGreaterThanOrEqual(8.4 * MINUTE);
    await waitFor(() => failedRuns() === 1, { what: "the failed run" });
    expect(gateway.pots("status")).toMatch(/\nmodel fake\/coworker: held, no answer since .+ \(my model's provider is overloaded or failing\); next check .+, checks until .+; last error: .*temporarily unavailable/);

    await waitFor(() => model.requests.filter(isPing).length >= 2, { what: "two pings", timeout: 30_000 });
    expect(agentRequests(model)).toHaveLength(9);
    const pings = model.requests.filter(isPing);
    expect(pings[1]!.at - requests.at(-1)!.at).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(pings[0]).toMatchObject({ maxTokens: 16, messages: [{ role: "user", content: "Reply with OK." }] });
    expect(gateway.sent()).toHaveLength(2);

    down = false;
    await waitFor(() => gateway.sent().length === 3, { what: "the answer", timeout: 30_000 });
    expect(gateway.sent()[2]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\nA run ended without an answer: .+ \(Pots stopped asking fake\/coworker: its provider kept failing\)\. The wakes of that run are earlier/);
    expect(gateway.pots("status")).not.toMatch(/\nmodel /);
    forget();
  });

  it("keeps the stopped line ahead of the reply when the chat app is slow to post the first line", async () => {
    let down = true;
    model = await startFakeModel((request) => {
      if (isPing(request)) down = false;
      return down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request);
    });
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: "0.001" }, slowPosts: { [STUCK_LINE]: 3_000 } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 3, { what: "both lines and the reply" });
    forget();
    expect(gateway.sent().map((line) => line.text)).toEqual([STUCK_LINE, stoppedLine("my model's provider is overloaded or failing"), "ack: [wake] your model answers again"]);
  });

  it("sees the end of a run it took up after a restart: the line, and going on by itself after a new login", async () => {
    let reply: FakeReply | undefined = { fail: { status: 503, message: "The service is temporarily unavailable" } };
    model = await startFakeModel((request) => reply ?? coworker(request));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stuck line" });
    await gateway.kill();
    reply = { fail: { status: 401, message: "the login expired" } };
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { what: "the login line after the start" });
    expect(gateway.sent()[1]!.text).toBe(LOGIN_LINE);
    reply = undefined;
    signIn();
    await waitFor(() => gateway.sent().length === 3, { what: "the answer after the new login" });
    expect(gateway.sent()[2]!.text).toBe("ack: [wake] your model answers again");
    forget();
  });

  it("keeps one note when it dies right after keeping it, before the answer", async () => {
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });

    gateway.crashAfterNextModelBack();
    down = false;
    await gateway.exited();
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the start" });
    expect(notes()).toHaveLength(1);
    const last = agentRequests(model).at(-1)!;
    expect(last.messages.filter((message) => message.content.startsWith("[wake] your model answers again"))).toHaveLength(1);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
  });

  const limitedUntil = (reset: number, claim: "five_hour" | "seven_day"): FakeReply => ({
    fail: {
      status: 429,
      message: "This request would exceed your account's rate limit. Please try again later.",
      headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": claim },
    },
  });

  it("waits in place for a time its provider named within 5 minutes, says when it goes on, and goes on just after it", async () => {
    let reset = 0;
    model = await startFakeModel((request) => {
      reset ||= Math.ceil((Date.now() + 4_000) / 1000);
      if (Date.now() >= reset * 1000) return coworker(request);
      const headers = {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(reset),
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
      };
      return { fail: { status: 429, message: "This request would exceed your account's rate limit. Please try again later.", headers } };
    });
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });
    expect(gateway.sent()[0]!.text).toBe(`I am stuck: my model's usage limit is reached. I will carry on by myself at about ${formatClock(reset * 1000)}.`);
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the limit" });
    const requests = agentRequests(model);
    expect(requests[0]!.at).toBeLessThan(reset * 1000);
    expect(requests[1]!.at).toBeGreaterThanOrEqual(reset * 1000);
    expect(requests[1]!.at).toBeLessThan(reset * 1000 + 2_500);
    expect(requests[1]!.messages.at(-1)!.content).toMatch(/: its usage limit was reached, until .+\. \d+ requests failed; the last error: 429: .*rate limit.*\(Pots: its provider says to wait until /);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
  });

  it("stops at once when its provider names a time over 5 minutes away, says when it goes on and how to go on sooner, sends nothing before it, and goes on by itself just after it", async () => {
    let reset = 0;
    model = await startFakeModel((request) => {
      reset ||= Math.ceil((Date.now() + 10_000) / 1000);
      if (Date.now() >= reset * 1000) return coworker(request);
      const headers = {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(reset),
        "anthropic-ratelimit-unified-representative-claim": "seven_day",
      };
      return { fail: { status: 429, message: "This request would exceed your account's rate limit. Please try again later.", headers } };
    });
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });
    expect(gateway.sent()[0]!.text).toBe(noUsageLine(`at about ${formatClock(reset * 1000)}`));
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the limit" });
    expect(model.requests.filter((request) => request.at < reset * 1000).filter((request) => !isPing(request))).toHaveLength(1);
    const ping = model.requests.find(isPing)!;
    expect(ping.at).toBeGreaterThanOrEqual(reset * 1000);
    expect(ping.at).toBeLessThan(reset * 1000 + 2_500);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\nA run ended without an answer: .+\(Pots stopped asking fake\/coworker: its usage limit is reached\. \(Pots: its provider says to wait until .+\)\)/);
    forget();
  });

  it("answers a message that comes after usage was added before the time its provider named, also from a sender the log has as a bot, and sends nothing before that time while no message comes", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 3_600;
    let spent = true;
    model = await startFakeModel((request) => (spent ? limitedUntil(reset, "seven_day") : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "write the report");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });
    await waitFor(() => failedRuns() === 1, { what: "the first run's stop" });
    spent = false;
    await pause(1.5 * MINUTE);
    await gateway.command("wake", "--note", "look in");
    await waitFor(() => failedRuns() === 2, { what: "the timed wake's stop" });
    expect(gateway.pots("status")).toMatch(/model fake\/coworker and the other models of its provider: held, .+; until .+ as its provider said, one check then; a new message or a new child makes a try before it; last error: 429/);
    await pause(1.5 * MINUTE);
    expect(model.requests).toHaveLength(1);

    const people = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: WAIT_MS });
    expect(people.prepare("UPDATE gw_people SET bot = 1 WHERE address = ?").run(`${CHANNEL}:@alice`).changes).toBe(1);
    people.close();
    gateway.say("dm-alice", "alice", "I added usage");
    await waitFor(() => gateway.sent().some((line) => line.text === "ack: [wake] your model answers again"), { what: "the answer" });
    const read = agentRequests(model)[1]!.messages.map((message) => message.content).join("\n");
    expect(read).toContain("write the report");
    expect(read).toContain("I added usage");
    expect(notes().at(-1)).toMatch(/\n2 runs ended without an answer: .+\(Pots stopped asking fake\/coworker: its usage limit is reached\. \(Pots: its provider says to wait until .+\)\)/);
    expect(gateway.pots("status")).not.toMatch(/model fake\/coworker.*: held/);
    forget();
  });

  it("stops at once when a 429 says its account's usage limit is reached and names no time, says so, and goes on by itself once a ping answers", async () => {
    let spent = true;
    model = await startFakeModel((request) => (spent ? { fail: { status: 429, message: "you (alice) have reached your session usage limit, upgrade for higher limits" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line" });
    expect(gateway.sent()[0]!.text).toBe(noUsageLine());
    expect(agentRequests(model)).toHaveLength(1);
    await waitFor(() => failedRuns() === 1, { what: "the failed run" });
    expect(gateway.pots("status")).toMatch(/last failed run .*Pots stopped asking fake\/coworker: its usage limit is reached\./);
    expect(gateway.pots("status")).toMatch(/model fake\/coworker: held, .+ \(my model's usage limit is reached\); next check .+; last error: 429: .*session usage limit/);
    await pause(2 * MINUTE);
    expect(agentRequests(model)).toHaveLength(1);
    expect(gateway.sent()).toHaveLength(1);

    spent = false;
    await waitFor(() => gateway.sent().length === 2, { what: "the answer" });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/: its usage limit was reached\. 1 request failed; the last error: Pots stopped asking fake\/coworker: its usage limit is reached\..*\nA run ended without an answer: .+ \(Pots stopped asking fake\/coworker: its usage limit is reached\)\./s);
    forget();
  });

  it("stops checking its model after 6 hours without an answer when no time is named, says so once, and a new message makes a try", async () => {
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: "0.0001" } });
    const old = `stuck:1:${CHANNEL}:#dm-alice`;
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.exec("CREATE TABLE gw_outbox (send_id TEXT PRIMARY KEY, to_address TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, message TEXT, created_at INTEGER NOT NULL, sent_at INTEGER)");
    db.prepare("INSERT INTO gw_outbox (send_id, to_address, text, state, created_at) VALUES (?, ?, ?, 'sending', 1)").run(old, `${CHANNEL}:#dm-alice`, STUCK_LINE);
    db.close();
    await gateway.start();

    const asked = gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length >= 2, { what: "the stuck and stopped lines", timeout: 30_000 });
    const write = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: WAIT_MS });
    write.prepare(`INSERT INTO gw_messages (address, channel, place, from_me, at)
      SELECT ?, ?, to_address, 1, created_at - 1 FROM gw_outbox WHERE send_id LIKE 'ended:%'`).run(`${CHANNEL}:#dm-alice/earlier`, CHANNEL);
    write.prepare("INSERT INTO gw_outbox (send_id, to_address, text, state, message, created_at, sent_at) VALUES ('ended:task-43', ?, 'hello', 'sent', ?, ?, ?)").run(`${CHANNEL}:#general`, `${CHANNEL}:#general/x`, Date.now(), Date.now());
    write.close();
    const refused = await gateway.run(["send", `${CHANNEL}:#general`, "hello", "--id", "ended:task-42"]);
    expect(refused).toMatchObject({ status: 1, stderr: expect.stringMatching(/Pots' own lines/) });
    await waitFor(() => gateway.sent().length === 3, { what: "the lines", timeout: 30_000 });
    expect(gateway.sent().map((line) => line.text)).toEqual([STUCK_LINE, stoppedLine("my model's provider is overloaded or failing"), UNCHECKED_LINE]);
    expect(gateway.query<{ answering: string }>("SELECT answering FROM gw_outbox WHERE send_id NOT IN (?, 'ended:task-43') ORDER BY created_at", old).map((row) => row.answering)).toEqual(Array(3).fill(`test:#dm-alice/${asked}`));
    expect(gateway.query("SELECT state, answering FROM gw_outbox WHERE send_id = ?", old)).toEqual([{ state: "sending", answering: null }]);
    expect(gateway.sent().map((line) => line.place)).toEqual(["dm-alice", "dm-alice", "dm-alice"]);
    const since = gateway.query<{ at: number }>("SELECT min(json_extract(record, '$.model[0].timestamp')) AS at FROM pi_entries WHERE json_extract(record, '$.model[0].stopReason') = 'error'")[0]!.at;
    expect(gateway.sent()[2]!.at - since).toBeGreaterThanOrEqual(2_160);
    const pinged = model.requests.filter(isPing).length;
    expect(pinged).toBeGreaterThanOrEqual(3);
    await pause(500);
    expect(model.requests.filter(isPing).length).toBe(pinged);
    expect(gateway.pots("status")).toMatch(/no checks since .+: a new message, a new child or pots login makes a try/);

    const before = agentRequests(model).length;
    gateway.say("dm-alice", "alice", "still down?");
    await waitFor(() => failedRuns() === 2, { what: "the second run's stop" });
    expect(agentRequests(model).length).toBe(before + 1);
    await pause(200);
    expect(gateway.sent()).toHaveLength(3);
    down = false;
    await pause(100);
    gateway.say("dm-alice", "alice", "now?");
    await waitFor(() => gateway.sent().length === 4, { what: "the answer" });
    forget();
  });

  const HOLD_SCALE = 0.001;
  const holdAccount = async (first: FakeReply, resetAfter: number, afterReset: (request: FakeRequest) => FakeReply | Promise<FakeReply>) => {
    let reset = 0;
    model = await startFakeModel((request) => {
      if (reset && request.at >= reset) return afterReset(request);
      if (request.model === "coworker") return first;
      reset = request.at + resetAfter;
      const headers = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset / 1000), "anthropic-ratelimit-unified-representative-claim": "seven_day" };
      return { fail: { status: 429, message: "rate limit", headers } };
    });
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: String(HOLD_SCALE) } });
    const helper = join(gateway.home, "bots", "helper");
    const platform = join(gateway.home, "platform-helper");
    mkdirSync(helper);
    copyFileSync(join(gateway.botDir, "bot.sqlite"), join(helper, "bot.sqlite"));
    writeFileSync(join(helper, "bot.json"), JSON.stringify({ name: "Helper", model: "fake/helper", judge: "off", channels: [{ id: CHANNEL, type: "test", dir: platform, me: ME }] }));
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the model's stopped line" });
    appendRecordSync(platformFile(platform), { id: "m-bob", at: Date.now(), type: "message", place: "dm-bob", person: "bob", text: "hello" });
    await waitFor(() => readPlatform(platform).some((line) => line.person === ME && line.text === noUsageLine(`at about ${formatClock(reset)}`)), { what: "the account's stopped line" });
    return reset;
  };

  it("says it stopped checking its model after the account resets if the six hours ran out during the hold, also when its check comes while the account's check waits for its answer", async () => {
    const spent = { fail: { status: 429, message: "you (alice) have reached your session usage limit, upgrade for higher limits" } };
    const checkGap = 5 * 60_000 * HOLD_SCALE;
    const reset = await holdAccount(spent, 22_000, async (request) => {
      if (request.model === "helper" && isPing(request)) await pause(checkGap + 100);
      return coworker(request);
    });
    expect(gateway.sent()[0]!.text).toBe(noUsageLine());
    await waitFor(() => gateway.sent().length === 2, { what: "the line that checks stopped", timeout: 45_000 });
    expect(gateway.sent()[1]).toMatchObject({ place: "dm-alice", text: UNCHECKED_LINE });
    expect(gateway.sent()[1]!.at).toBeGreaterThanOrEqual(reset);
    forget();
  });

  it("answers the waiting DM at the account reset even if the account's model gets a plain 429", async () => {
    const limited = { status: 429, message: "rate limit" };
    const reset = await holdAccount({ fail: { ...limited, headers: { "retry-after": "10" } } }, 12_000, (request) =>
      request.model === "helper" ? { fail: limited } : coworker(request),
    );
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the reset" });
    for (const id of ["helper", "coworker"]) {
      const ping = model.requests.find((request) => request.model === id && isPing(request));
      expect(ping?.at).toBeGreaterThanOrEqual(reset);
    }
    expect(gateway.sent()[1]).toMatchObject({ place: "dm-alice", text: "ack: [wake] your model answers again" });
    await waitFor(() => failedRuns() === 3, { what: "the helper's second stop, after it went on at the reset" });
    forget();
  });

  const SLOW_LINE = "I am stuck: my model's provider does not answer in time. I will carry on by myself when it answers again.";
  const slowly = (up: () => boolean, scale = SCALE) => async (request: FakeRequest): Promise<FakeReply> => {
    if (up()) return coworker(request);
    await pause(Math.max(1_000, 60_000 * scale) + 300);
    return { fail: { status: 504, message: "upstream request timeout" } };
  };

  it("stops after 3 requests that went out and got no answer in time, says so, and goes on by itself once a ping answers", async () => {
    let down = true;
    model = await startFakeModel(slowly(() => !down));
    gateway = new TestGateway({ model, priced: true, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 2, { what: "the lines" });
    expect(gateway.sent().map((line) => line.text)).toEqual([SLOW_LINE, stoppedLine("my model's provider does not answer in time")]);
    expect(agentRequests(model)).toHaveLength(3);
    await waitFor(() => failedRuns() === 1, { what: "the failed run" });

    down = false;
    await waitFor(() => gateway.sent().length === 3, { what: "the answer" });
    expect(agentRequests(model)[3]!.messages.at(-1)!.content).toMatch(/^\[wake\] your model answers again\n/);
    expect(gateway.sent()[2]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\(Pots stopped asking fake\/coworker: 3 requests got no answer in time, and each may have cost money\)/);
    forget();
  });

  it("asks a model whose price is 0 again when its requests get no answer in time, and goes on once it answers", async () => {
    let down = true;
    model = await startFakeModel(slowly(() => !down));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => agentRequests(model).length >= 5, { what: "the requests after the third" });
    expect(gateway.sent().map((line) => line.text)).toEqual([SLOW_LINE]);
    expect(model.requests.filter(isPing)).toHaveLength(0);
    expect(failedRuns()).toBe(0);

    down = false;
    await waitFor(() => gateway.sent().length === 2, { what: "the answer" });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
  });

  it("goes on for the people it stopped for: it shows typing there, hears a follow-up without a mention, and a child it starts works for that place", async () => {
    model = await startFakeModel(limitedFromFirst({ coworker: 12_000 }, jobInAChannel).reply);
    gateway = new TestGateway({ model, judge: "main", env: { POTS_TEST_TIME_SCALE: "0.01" } });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} big job`);
    await waitFor(() => gateway.sent().some((line) => line.text?.startsWith("I stopped")), { what: "the stopped line" });
    await staysInItsPlace();
    gateway.output.splice(0);
  });
});

describe("fallback models", { timeout: 90_000 }, () => {
  const noUsageLine = (when = "when it answers again") =>
    `I stopped: my model's usage limit is reached. I will carry on by myself ${when}. To go on sooner, someone can add usage and write to me, or, on the computer I run on, sign in to another account with pots login or switch my model.`;
  const spentReply = (message = "you (alice) have reached your session usage limit, upgrade for higher limits"): FakeReply => ({
    fail: { status: 429, message },
  });
  const forget = () => gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => !/failed/i.test(String(line.message))));
  const writeBotJson = (patch: Record<string, unknown>): string => {
    const file = join(gateway.botDir, "bot.json");
    const next = `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...patch }, null, 2)}\n`;
    writeFileSync(file, next);
    return next;
  };
  const writeModels = (url: string, entries: { id: string; contextWindow: number; reasoning?: boolean }[], extraProviders: Record<string, unknown> = {}) => {
    const models = {
      providers: {
        fake: {
          baseUrl: url,
          api: "openai-completions",
          apiKey: "fake",
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: false,
            sendSessionAffinityHeaders: true,
            sessionAffinityFormat: "openai",
          },
          models: entries.map((entry) => ({
            id: entry.id,
            contextWindow: entry.contextWindow,
            input: ["text", "image"],
            ...(entry.reasoning ? { reasoning: true, compat: { supportsReasoningEffort: true } } : {}),
          })),
        },
        locked: { baseUrl: url, api: "openai-completions", models: [{ id: "model", contextWindow: 128_000 }] },
        ...extraProviders,
      },
    };
    writeFileSync(join(gateway.home, "pi", "models.json"), JSON.stringify(models, null, 2));
  };

  it("switches to the first signed-in fallback on usage limit, uses its thinking level, leaves bot.json untouched, and tells status and the bot", async () => {
    model = await startFakeModel((request) => (request.model === "coworker" ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    const botJson = writeBotJson({ thinking: "low", fallback: ["locked/model", { model: "fake/helper", thinking: "high" }, "fake/other"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the fallback reply" });
    expect(gateway.sent()[0]!.text).toBe("ack: [wake] DM");
    const helper = agentRequests(model).find((request) => request.model === "helper")!;
    expect(helper.thinking).toBe("high");
    expect(helper.system).toContain("<model>\nYou are powered by the model helper (provider: fake).\nYou are using fallback model fake/helper instead of fake/coworker (usage limit reached; also skipped locked/model (not signed in)).\n</model>");
    expect(readFileSync(join(gateway.botDir, "bot.json"), "utf8")).toBe(botJson);
    expect(gateway.pots("status")).toContain("coworker: Coworker, fake/helper (fallback for fake/coworker: usage limit reached; also skipped locked/model (not signed in))");
    expect(agentRequests(model).some((request) => request.model === "other")).toBe(false);
    forget();
  });

  it("inherits the bot's own thinking level when a fallback entry omits thinking", async () => {
    model = await startFakeModel((request) => (request.model === "coworker" ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ thinking: "low", fallback: ["fake/helper"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "hello");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(agentRequests(model).find((request) => request.model === "helper")!.thinking).toBe("low");
    forget();
  });

  it.each([
    { name: "overload (503)", reply: { fail: { status: 503, message: "The service is temporarily unavailable" } } },
    { name: "network error", reply: { fail: { status: 502, message: "Connection error.: read ECONNRESET" } } },
    { name: "login refused (401)", reply: { fail: { status: 401, message: "the login expired" } } },
  ])("does not switch to fallback on $name", async ({ reply }) => {
    model = await startFakeModel((request) => (request.model === "coworker" ? reply : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.001" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.output.some((line) => line.message === "agent run failed"), { what: "the failed run" });
    await pause(300);
    expect(model.requests.some((request) => request.model === "helper")).toBe(false);
    expect(gateway.pots("status")).toContain("coworker: Coworker, fake/coworker,");
    forget();
  });

  it("skips a held fallback and a fallback too small for used < compactAt", async () => {
    let limited = false;
    let holdHelper = true;
    model = await startFakeModel(
      (request) => {
        if (request.model === "helper" && holdHelper) return spentReply();
        if (request.model === "coworker" && limited) return spentReply();
        return coworker(request);
      },
      { promptTokens: 40_000 },
    );
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeModels(model.url, [
      { id: "coworker", contextWindow: 128_000 },
      { id: "small", contextWindow: 16_000 },
      { id: "helper", contextWindow: 128_000 },
      { id: "other", contextWindow: 128_000 },
    ]);
    writeBotJson({ fallback: ["fake/small", "fake/helper", "fake/other"] });
    const helperPlatform = join(gateway.home, "platform-helper");
    const helperDir = join(gateway.home, "bots", "holder");
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, "bot.json"), JSON.stringify({ name: "Holder", model: "fake/helper", judge: "off", channels: [{ id: CHANNEL, type: "test", dir: helperPlatform, me: ME }] }));
    await gateway.start();
    await waitFor(() => gateway.output.some((line) => line.bot === "holder" && line.message === "bot started"), { what: "holder bot" });

    appendRecordSync(platformFile(helperPlatform), { id: "m-bob", at: Date.now(), type: "message", place: "dm-bob", person: "bob", text: "hold helper" });
    await waitFor(() => gateway.pots("status").includes("model fake/helper: held"), { what: "fake/helper to be held" });

    gateway.say("dm-alice", "alice", "fill context");
    await waitFor(() => gateway.sent().length === 1, { what: "initial answer on coworker" });

    limited = true;
    gateway.say("dm-alice", "alice", "now fallback");
    await waitFor(() => gateway.sent().length === 2, { what: "fallback reply on other" });
    expect(agentRequests(model).some((request) => request.model === "small")).toBe(false);
    expect(agentRequests(model).filter((request) => request.model === "other").length).toBeGreaterThanOrEqual(1);
    expect(gateway.pots("status")).toContain("fake/other (fallback for fake/coworker: usage limit reached; also skipped fake/small (context too large), fake/helper (usage limit reached))");
    holdHelper = false;
    forget();
  });

  it("posts I stopped once when every model in the list is at its usage limit", async () => {
    model = await startFakeModel(() => spentReply());
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper", "fake/other"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stopped line" });
    await waitFor(() => gateway.output.filter((line) => line.message === "agent run failed").length === 3, { what: "all three models to fail" });
    await pause(500);
    expect(agentRequests(model).map((request) => request.model)).toEqual(["coworker", "helper", "other"]);
    expect(gateway.sent().map((line) => line.text)).toEqual([noUsageLine()]);
    forget();
  });

  it("tells each person once when a second message starts its own run just as the first one meets the limit, and every model is at it", async () => {
    model = await startFakeModel(async (request) => {
      if (request.model === "coworker" && !isPing(request)) await waitFor(() => gateway.query("SELECT 1 FROM bot_wakes").length === 2, { what: "the second message" });
      return spentReply();
    });
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => model.requests.length > 0, { what: "the first request" });
    gateway.say("dm-bob", "bob", "two");
    await waitFor(() => gateway.sent().length === 2, { what: "both lines" });
    await pause(1_000);
    expect(gateway.sent().map((line) => [line.place, line.text])).toEqual(expect.arrayContaining([["dm-alice", noUsageLine()], ["dm-bob", noUsageLine()]]));
    expect(gateway.sent()).toHaveLength(2);
    forget();
  });

  it("stays in its place when it goes on with a fallback: typing, a follow-up without a mention, and a child it starts", async () => {
    const reset = Date.now() + 600_000;
    model = await startFakeModel((request) => (request.model === "coworker" ? limited(reset) : jobInAChannel(request)));
    gateway = new TestGateway({ model, moreModels: true, judge: "main", env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} big job`);
    await staysInItsPlace();
    expect(readFileSync(join(gateway.platformDir, "working.jsonl"), "utf8")).not.toContain('"stop"');
    forget();
  });

  it("tells the bot that it had stopped and what Pots said for it, when every model was at its limit and one answers again", async () => {
    model = await startFakeModel(limitedFromFirst({ coworker: 15_000, helper: 600_000 }, coworker).reply);
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 2, { what: "the stopped line and the answer" });
    const back = agentRequests(model).filter((request) => request.model === "coworker")[1]!;
    expect(back.messages.at(-1)!.content).toMatch(/^\[wake\] your model answers again/);
    expect(back.messages.at(-1)!.content).toContain("I stopped: my model's usage limit is reached.");
    forget();
  });

  it("goes on where it stopped when someone adds a fallback list after the stop", async () => {
    const reset = Date.now() + 600_000;
    model = await startFakeModel((request) => (request.model === "coworker" ? limited(reset) : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stopped line" });
    writeBotJson({ fallback: ["fake/helper"] });
    await waitFor(() => gateway.sent().length === 2, { what: "the answer" });
    expect(agentRequests(model).at(-1)!.model).toBe("helper");
    forget();
  });

  it("goes on with a fallback that another bot had used up once it answers again, at the time its line named", async () => {
    model = await startFakeModel(limitedFromFirst({ coworker: 600_000, helper: 25_000 }, coworker).reply);
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    const other = join(gateway.home, "platform-other");
    mkdirSync(join(gateway.home, "bots", "other"), { recursive: true });
    writeFileSync(join(gateway.home, "bots", "other", "bot.json"), JSON.stringify({ name: "Other", model: "fake/helper", judge: "off", channels: [{ id: CHANNEL, type: "test", dir: other, me: ME }] }));
    await gateway.start();
    appendRecordSync(platformFile(other), { id: "m-bob", at: Date.now(), type: "message", place: "dm-bob", person: "bob", text: "use it up" });
    await waitFor(() => readPlatform(other).some((line) => line.person === ME && line.text?.startsWith("I stopped: ")), { what: "the other bot's stopped line" });
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 2, { what: "the stopped line and the answer" });
    expect(gateway.sent()[0]!.text).toMatch(/^I stopped: .* I will carry on by myself at about /);
    expect(agentRequests(model).at(-1)!.model).toBe("helper");
    forget();
  });

  it("stays on the fallback after a restart until its own model answers", async () => {
    let spent = true;
    model = await startFakeModel((request) => (request.model === "coworker" && spent ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: [{ model: "fake/helper", thinking: "high" }] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => gateway.sent().length === 1, { what: "the first answer" });
    await gateway.stop();
    await gateway.start();
    gateway.say("dm-alice", "alice", "two");
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the restart" });
    expect(agentRequests(model).filter((request) => request.model === "coworker")).toHaveLength(1);
    expect(agentRequests(model).at(-1)!.thinking).toBe("high");
    spent = false;
    await waitFor(async () => (await gateway.command("status")).includes("coworker: Coworker, fake/coworker,"), { what: "the return" });
    forget();
  });

  it("says no second line after a restart while every model is at its limit, asks its own model only at its time, and goes on with the first that is back", async () => {
    const limit = limitedFromFirst({ coworker: 25_000, helper: 600_000 }, coworker);
    model = await startFakeModel(limit.reply);
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stopped line" });
    await gateway.stop();
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { what: "the answer" });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    expect(agentRequests(model).at(-1)!.model).toBe("coworker");
    expect(model.requests.filter((request) => request.model === "coworker" && request.at < limit.until("coworker")!)).toHaveLength(1);
    forget();
  });

  it("only asks its own model again when another login changes, and stays on the fallback until it answers", async () => {
    model = await startFakeModel((request) => (request.model === "coworker" ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => gateway.sent().length === 1, { what: "the first answer" });
    const pings = () => model.requests.filter((request) => request.model === "coworker" && isPing(request)).length;
    const before = pings();
    writeFileSync(join(gateway.home, "pi", "auth.json"), JSON.stringify({ locked: { type: "api_key", key: "new-key" } }));
    await waitFor(() => pings() > before, { what: "the check" });
    gateway.say("dm-alice", "alice", "two");
    await waitFor(() => gateway.sent().length === 2, { what: "the second answer" });
    expect(agentRequests(model).filter((request) => request.model === "coworker")).toHaveLength(1);
    forget();
  });

  it("goes on with a model that someone set while the gateway was down, and does not take the old one's limit for its own", async () => {
    model = await startFakeModel((request) => (request.model === "coworker" ? { fail: { status: 402, message: "payment required" } } : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stopped line" });
    await gateway.stop();
    writeBotJson({ model: "fake/helper", fallback: ["fake/other"] });
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { what: "the answer" });
    expect(agentRequests(model).at(-1)!.model).toBe("helper");
    expect(gateway.pots("status")).toContain("coworker: Coworker, fake/helper,");
    forget();
  });

  it("keeps the fallback when only the thinking level changes, and does not take one that the list no longer has", async () => {
    model = await startFakeModel((request) => (request.model === "coworker" ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ thinking: "low", fallback: ["fake/helper", "fake/other"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => gateway.sent().length === 1, { what: "the first answer" });
    writeBotJson({ thinking: "high" });
    await waitFor(() => gateway.output.some((line) => line.message === "definition applied"), { what: "the thinking level" });
    gateway.say("dm-alice", "alice", "two");
    await waitFor(() => gateway.sent().length === 2, { what: "the second answer" });
    expect(agentRequests(model).filter((request) => request.model === "coworker")).toHaveLength(1);
    expect(agentRequests(model).at(-1)).toMatchObject({ model: "helper", thinking: "high" });
    writeBotJson({ fallback: ["fake/other"] });
    await waitFor(async () => (await gateway.command("status")).includes("fake/other (fallback for fake/coworker"), { what: "the other fallback" });
    gateway.say("dm-alice", "alice", "three");
    await waitFor(() => gateway.sent().length === 3, { what: "the third answer" });
    expect(agentRequests(model).at(-1)!.model).toBe("other");
    forget();
  });

  it("keeps the conversation at the size of the bot's own model on a larger fallback, so the bot can go back", async () => {
    let spent = false;
    let tokens = 0;
    model = await startFakeModel(
      (request) => {
        tokens = Math.round((JSON.stringify(request.messages).length + request.system.length) / 4);
        if (request.model === "coworker" && spent) return spentReply();
        return request.tools.length === 0 && !isPing(request) ? { text: "A short summary." } : coworker(request);
      },
      { promptTokens: () => tokens },
    );
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeModels(model.url, [
      { id: "coworker", contextWindow: 128_000 },
      { id: "helper", contextWindow: 1_000_000 },
    ]);
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    const say = async (n: number) => {
      gateway.say("dm-alice", "alice", `${n} ${"lorem ipsum dolor sit amet ".repeat(2_000)}`);
      await waitFor(() => gateway.sent().length === n, { what: `answer ${n}` });
    };
    await say(1);
    spent = true;
    for (let n = 2; n <= 10; n++) await say(n);
    expect(Math.max(...agentRequests(model).filter((request) => request.model === "helper").map((request) => JSON.stringify(request.messages).length / 4))).toBeLessThan(128_000);
    spent = false;
    await waitFor(async () => (await gateway.command("status")).includes("coworker: Coworker, fake/coworker,"), { what: "the return" });
    forget();
  });

  it("resets the failure count after switching to a fallback model so the first network error does not stop the run", async () => {
    let helperAttempts = 0;
    model = await startFakeModel((request) => {
      if (request.model === "coworker") return spentReply();
      if (request.model === "helper" && helperAttempts++ === 0) return { fail: { status: 503, message: "The service is temporarily unavailable" } };
      return coworker(request);
    });
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the reply after retry on fallback" });
    await waitFor(() => helperAttempts === 3, { what: "the final answer on fallback" });
    expect(agentRequests(model).filter((request) => request.model === "helper" && request.messages.at(-1)?.role === "user")).toHaveLength(2);
    expect(gateway.sent()[0]!.text).toBe("ack: [wake] DM");
    expect(gateway.output.filter((line) => line.message === "agent run failed")).toHaveLength(1);
    forget();
  });

  it("returns to a higher-priority model between runs, never mid-run, and with no cooldown", async () => {
    let coworkerSpent = true;
    model = await startFakeModel((request) => {
      if (request.model === "coworker") return coworkerSpent ? spentReply() : coworker(request);
      const last = request.messages.at(-1);
      if (last?.role === "user" && last.content.includes("hold here")) {
        return { call: { name: "bash", arguments: { command: "until [ -e go ]; do sleep 0.1; done" } } };
      }
      return coworker(request);
    });
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.002" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "hold here");
    await waitFor(() => agentRequests(model).some((request) => request.model === "helper"), { what: "helper to take over" });
    await waitFor(() => gateway.pots("status").includes("fake/helper (fallback for fake/coworker"), { what: "fallback status" });

    coworkerSpent = false;
    await waitFor(() => model.requests.some((request) => request.model === "coworker" && isPing(request)), { what: "coworker recovery ping mid-run" });
    await pause(300);
    expect(gateway.pots("status")).toContain("fake/helper (fallback for fake/coworker");

    writeFileSync(join(gateway.botDir, "workspace", "go"), "");
    await waitFor(() => gateway.pots("status").includes("coworker: Coworker, fake/coworker,"), { what: "return to coworker between runs" });
    const helperCallsDuringRun = agentRequests(model).filter((request) => request.model === "helper");
    expect(helperCallsDuringRun.length).toBeGreaterThanOrEqual(2);
    expect(agentRequests(model).some((request) => request.model === "coworker" && request.messages.at(-1)?.role === "tool")).toBe(false);

    gateway.say("dm-alice", "alice", "back on primary?");
    await waitFor(() => gateway.sent().length >= 1 && agentRequests(model).filter((request) => request.model === "coworker").length >= 2, { what: "primary reply" });
    expect(agentRequests(model).at(-1)!.model).toBe("coworker");

    coworkerSpent = true;
    gateway.say("dm-alice", "alice", "hit limit again");
    await waitFor(() => agentRequests(model).filter((request) => request.model === "helper").length > helperCallsDuringRun.length, { what: "immediate fallback again" });
    coworkerSpent = false;
    await waitFor(() => gateway.pots("status").includes("coworker: Coworker, fake/coworker,"), { what: "immediate return again with no cooldown" });
    forget();
  });

  it("stops checking its own model 6 hours after a limit without a time, asks it again when someone writes, and goes back once it answers", async () => {
    let spent = true;
    model = await startFakeModel((request) => (request.model === "coworker" && spent ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.0005" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => gateway.sent().length === 1, { what: "the answer on the fallback" });
    await waitFor(async () => (await gateway.command("status")).includes("no checks since"), { what: "the checks to end" });
    spent = false;
    await pause(1_000);
    expect(gateway.pots("status")).toContain("fake/helper (fallback for fake/coworker");
    gateway.say("dm-alice", "alice", "two");
    await waitFor(async () => (await gateway.command("status")).includes("coworker: Coworker, fake/coworker,"), { what: "the return" });
    expect(gateway.sent().map((line) => line.text)).toEqual(["ack: [wake] DM", "ack: [wake] DM"]);
    forget();
  });

  it("ends the checks of its own model no later after it moved on to a third model and restarted", async () => {
    let helperSpent = false;
    model = await startFakeModel((request) => {
      if (request.model === "coworker") return isPing(request) ? spentReply() : limited(Date.now() + 5_000);
      return request.model === "helper" && helperSpent ? spentReply() : coworker(request);
    });
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper", "fake/other"] });
    await gateway.start();
    const shown = async () => /model fake\/coworker: .*(no answer since .+?) \(.*(checks until .+?);/.exec(await gateway.command("status"))?.slice(1);
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => model.requests.filter((request) => request.model === "coworker" && isPing(request)).length === 2, { what: "two checks after the named time" });
    const before = await shown();
    expect(before).toHaveLength(2);
    helperSpent = true;
    gateway.say("dm-alice", "alice", "two");
    await waitFor(() => gateway.sent().length === 2, { what: "the answer of the third model" });
    expect(await shown()).toEqual(before);
    await gateway.stop();
    await gateway.start();
    expect(await gateway.command("status")).toContain("fake/other (fallback for fake/coworker");
    expect(await shown()).toEqual(before);
    forget();
  });

  it("asks its own model again before the named time when someone writes, and goes back once it answers", async () => {
    const until = Date.now() + 600_000;
    let spent = true;
    model = await startFakeModel((request) => (request.model === "coworker" && spent ? limited(until) : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();
    gateway.say("dm-alice", "alice", "one");
    await waitFor(() => gateway.sent().length === 1, { what: "the answer on the fallback" });
    spent = false;
    gateway.say("dm-alice", "alice", "I added usage");
    await waitFor(async () => (await gateway.command("status")).includes("coworker: Coworker, fake/coworker,"), { what: "the return" });
    expect(model.requests.filter((request) => request.model === "coworker").map(isPing)).toEqual([false, true]);
    forget();
  });

  it("moves unpinned children and judge: main to the active fallback while pinned children stay on their model and fail when held", async () => {
    let coworkerSpent = false;
    let otherSpent = false;
    model = await startFakeModel((request) => {
      if (request.system.startsWith("You judge events")) {
        return { text: JSON.stringify({ related: 0.9, respond: 0.9 }) };
      }
      if (request.model === "coworker" && coworkerSpent) return spentReply();
      if (request.model === "other" && otherSpent) return spentReply();
      if (isChild(request)) {
        const last = request.messages.at(-1);
        if (last?.role === "user" && last.content.includes("wait for go")) {
          return { call: { name: "bash", arguments: { command: "until [ -e go ]; do sleep 0.1; done" } } };
        }
        return { text: "child done" };
      }
      const last = request.messages.at(-1);
      if (last?.role === "user" && last.content.includes("start pinned")) {
        return { call: { name: "task", arguments: { action: "start", title: "pinned", brief: "wait for go", model: "fake/other" } } };
      }
      if (last?.role === "user" && last.content.includes("start unpinned")) {
        return { call: { name: "task", arguments: { action: "start", title: "unpinned", brief: "wait for go" } } };
      }
      return coworker(request);
    });
    gateway = new TestGateway({ model, moreModels: true, judge: "main", env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();

    gateway.say("general", "alice", `@${ME} start pinned`);
    await waitFor(() => model.requests.some((request) => isChild(request) && request.model === "other"), { what: "pinned child" });
    gateway.say("general", "alice", `@${ME} start unpinned`);
    await waitFor(() => model.requests.some((request) => isChild(request) && request.model === "coworker"), { what: "unpinned child" });

    coworkerSpent = true;
    gateway.say("dm-alice", "alice", "switch now");
    await waitFor(() => gateway.pots("status").includes("fake/helper (fallback for fake/coworker"), { what: "fallback switch" });

    writeFileSync(join(gateway.botDir, "workspace", "go"), "");
    await waitFor(async () => /c1 "pinned": ended/.test(await gateway.command("children")) && /c2 "unpinned": ended/.test(await gateway.command("children")), { what: "both children to finish" });
    expect(model.requests.filter((request) => isChild(request) && request.messages.at(-1)?.role === "tool").map((request) => request.model).sort()).toEqual(["helper", "other"]);

    const judgesBefore = judgeRequests(model).length;
    gateway.say("general", "bob", "does this follow fallback?");
    await waitFor(() => judgeRequests(model).length > judgesBefore, { what: "judge request on fallback" });
    expect(judgeRequests(model).at(-1)!.model).toBe("helper");

    otherSpent = true;
    gateway.say("dm-alice", "alice", "start pinned");
    await waitFor(() => gateway.query("SELECT id FROM bot_wakes WHERE reason = 'child'").length >= 1, { what: "pinned child failure" });
    expect(await gateway.command("children")).toMatch(/c3 "pinned": failed \(model_error: Pots stopped asking fake\/other: its usage limit is reached\./);
    forget();
  });

  it("leaves classifier judges unaffected when switching to a fallback model", async () => {
    let coworkerSpent = false;
    model = await startFakeModel((request) => (request.model === "coworker" && coworkerSpent ? spentReply() : coworker(request)));
    gateway = new TestGateway({ model, moreModels: true, judge: "typesafe/jev-latest", env: { POTS_TEST_TIME_SCALE: "0.01" } });
    writeModels(
      model.url,
      [
        { id: "coworker", contextWindow: 128_000 },
        { id: "helper", contextWindow: 128_000 },
      ],
      {
        typesafe: { baseUrl: model.url },
      },
    );
    writeFileSync(join(gateway.home, "pi", "auth.json"), JSON.stringify({ typesafe: { type: "api_key", key: "good-key" } }));
    writeBotJson({ fallback: ["fake/helper"] });
    await gateway.start();

    coworkerSpent = true;
    gateway.say("dm-alice", "alice", "switch now");
    await waitFor(() => gateway.pots("status").includes("fake/helper (fallback for fake/coworker"), { what: "fallback switch" });

    const before = agentRequests(model).filter((request) => request.model === "helper").length;
    gateway.say("general", "bob", "can you check pricing?");
    await waitFor(() => gateway.sent().some((line) => line.place === "general"), { what: "classifier judge woke bot" });
    expect(judgeRequests(model)).toHaveLength(0);
    expect(agentRequests(model).filter((request) => request.model === "helper").length).toBeGreaterThan(before);
    forget();
  });

  it("carries on a stopped run when onWorks of the fallback provider switches to a higher-priority model on another provider", async () => {
    let midSignedIn = false;
    let helperAttempts = 0;
    model = await startFakeModel((request) => {
      if (request.model === "coworker") {
        return { fail: { status: 429, message: "you (alice) have reached your session usage limit, upgrade for higher limits", headers: { "retry-after": "3600" } } };
      }
      if (request.model === "helper") {
        if (isPing(request)) {
          if (!midSignedIn) {
            midSignedIn = true;
            writeFileSync(join(gateway.home, "pi", "auth.json"), JSON.stringify({ mid: { type: "api_key", key: "mid-key" } }));
          }
          return { text: "OK" };
        }
        helperAttempts++;
        return spentReply();
      }
      return coworker(request);
    });
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.02" } });
    writeModels(
      model.url,
      [{ id: "coworker", contextWindow: 128_000 }],
      {
        mid: { baseUrl: model.url, api: "openai-completions", models: [{ id: "model", contextWindow: 128_000 }] },
        backup: { baseUrl: model.url, api: "openai-completions", apiKey: "fake", models: [{ id: "helper", contextWindow: 128_000 }] },
      },
    );
    writeBotJson({ fallback: ["mid/model", "backup/helper"] });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stopped line" });
    expect(helperAttempts).toBe(1);
    expect(gateway.sent()[0]!.text).toBe(noUsageLine());

    await waitFor(() => gateway.sent().length === 2, { what: "the reply carried on by mid/model", timeout: 30_000 });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    const switchToMid = gateway.output.findIndex((line) => line.message === "switched to fallback model" && line.from === "backup/helper" && line.to === "mid/model");
    expect(switchToMid).toBeGreaterThanOrEqual(0);
    const afterMid = gateway.output.slice(switchToMid + 1);
    const carryAt = afterMid.findIndex((line) => line.message === "carrying on where the run stopped");
    expect(carryAt).toBeGreaterThanOrEqual(0);
    expect(afterMid[carryAt]!.model).toBe("mid/model");
    const returnedAt = afterMid.findIndex((line) => line.message === "returned to primary model");
    expect(returnedAt === -1 || carryAt < returnedAt).toBe(true);
    expect(agentRequests(model).some((request) => request.model === "model")).toBe(true);
    forget();
  });

  it("writes invalid fallback errors to bot.json.error", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, moreModels: true });
    await gateway.start();
    const file = join(gateway.botDir, "bot.json");
    const errorFile = join(gateway.botDir, "bot.json.error");
    writeBotJson({ fallback: ["nope"] });
    await waitFor(() => existsSync(errorFile), { what: "bot.json.error" });
    expect(readFileSync(errorFile, "utf8")).toBe(`${file}: "fallback" entry 0 must be "provider/modelId" or {"model": "provider/modelId", "thinking": "<level>"}\n`);
  });
});
