import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, coworker, type FakeModel, type FakeReply, type FakeRequest, isPing, judgeRequests, startFakeModel, wakeLine, wakes } from "./support/fake-model.ts";
import { CHANNEL, ME, pause, TestGateway, waitFor } from "./support/gateway.ts";
import { formatClock } from "../src/core/time.ts";

// The gateway seen from outside, with a real `pots start` process: people write on the test platform, the bot is
// woken through a fake model, and what it sends appears on the platform. Only external behavior is checked, so these
// tests hold whatever the gateway looks like inside.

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
  // Nothing went wrong on the way: no failed step and no unhandled error in the gateway's output.
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

/**
 * The agent answers a wake with three sends to general, and with `elsewhere` one to random, in one answer, as a model
 * that calls tools in parallel does.
 */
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
    // The sent message comes back through the inbox and is logged as the bot's own.
    await waitFor(() => gateway.query("SELECT 1 FROM gw_messages WHERE send_id = ? AND from_me = 1", reply!.send_id!).length === 1, {
      what: "the reply in the log",
    });
    expect(gateway.query<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", reply!.send_id!)).toEqual([{ state: "sent" }]);

    // The bot's own message does not wake it again.
    await pause(1_000);
    expect(wakes(model)).toHaveLength(1);
    expect(gateway.sent()).toHaveLength(1);

    // pots trace shows the whole wake: the event, the decision, the agent's run with its model requests, and the send
    // under the send tool's call.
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

  it("wakes the bot for a one-to-one DM without a mention", async () => {
    await setUp();
    const id = gateway.say("dm-alice", "alice", "are you there?");

    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: "ack: [wake] DM" });
    expect(event(`dm-alice/${id}`)?.wake).toBe("dm");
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
    await setUp({ settings: { debounceMs: 800, debounceMaxMs: 1_500 } });
    const start = Date.now();
    // A message every 400 ms never leaves an 800 ms pause, so only the 1.5 s limit can end the wait.
    while (Date.now() - start < 3_000 && wakes(model).length === 0) {
      gateway.say("general", "alice", "still talking");
      await pause(400);
    }
    expect(wakes(model).length).toBeGreaterThan(0);
    expect(Date.now() - start).toBeLessThan(2_900);
  });

  it("wakes the bot at once for a DM or a mention, without the pause", async () => {
    await setUp({ settings: { debounceMs: 20_000, debounceMaxMs: 30_000 } });
    gateway.say("dm-alice", "alice", "ping");
    gateway.say("general", "bob", `@${ME} ping`);
    // The pause would hold them 20 seconds.
    await waitFor(() => gateway.sent().length === 2, { what: "both replies", timeout: 15_000 });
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
    // The platform takes longer for the first post: sent at the same time, the later ones would land before it.
    await setUp({ script: inParts(true), slowPosts: { "part 1": 1_500 } });
    gateway.say("general", "alice", `@${ME} tell me in parts`);

    await waitFor(() => gateway.sent().length === 4, { what: "the four messages" });
    expect(gateway.sent().map((record) => `${record.place}: ${record.text}`)).toEqual(["random: elsewhere", "general: part 1", "general: part 2", "general: part 3"]);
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
    // The bot's own address is in the wake, not in the system prompt, which stays the same while a channel connects.
    expect(wake).toContain(`\nYou here: ${CHANNEL}:@${ME}\n`);
    expect(agentRequests(model).at(-1)!.system).not.toContain(`${CHANNEL}:@${ME}`);
    expect(wake).toContain(`First message of the thread, by bob (${CHANNEL}:@bob): here is the plan\n    second line`);
    expect(wake).toContain(`  Text: @${ME} see these`);
    const saved = /^ {2}File: report\.txt \(text\/plain\), saved at (.+)$/m.exec(wake)?.[1];
    expect(saved?.startsWith(join(gateway.botDir, "files", "tmp"))).toBe(true);
    expect(readFileSync(saved!, "utf8")).toBe("the numbers");
    // A download that fails does not hold up the wake: it says so and gives the URL.
    expect(wake).toMatch(/^ {2}File: gone\.png \(image\/png\), not saved: download failed: .*\. URL: gone\.png$/m);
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

describe("saved files", { timeout: 60_000 }, () => {
  it("deletes what is in files/tmp/ 30 days after it was saved, and nothing outside it", async () => {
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
    file(join(gateway.botDir, "files", "kept.txt"), 31);
    file(join(gateway.botDir, "workspace", "kept.txt"), 31);

    await gateway.start();
    await waitFor(() => !existsSync(join(tmp, "test_general_m-1")), { what: "the old file's folder to be deleted" });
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
  // A signal: Windows has none, and its stop request goes to the control endpoint, which comes at the end of the start.
  it.skipIf(process.platform === "win32")("stops as it does later when it is stopped while it starts", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    // Before the bots start: Node ends a process at once on a SIGTERM it has no handler for.
    await gateway.start(["start"], { until: "page server started" });
    const exited = gateway.exited();
    await gateway.stop();
    expect(await exited).toBe(0);
    const messages = gateway.output.map((line) => line.message);
    expect(messages).toContain("shutdown");
    expect(messages).not.toContain("started");
  });

  it("sends a message once when the gateway dies after the platform took it", async () => {
    await setUp();
    gateway.crashAfterNextSend();
    gateway.say("general", "alice", `@${ME} please answer`);

    // The gateway kills itself right after the platform accepted the reply, before the outbox recorded it.
    await gateway.exited();
    expect(gateway.sent()).toHaveLength(1);
    const sendId = gateway.sent()[0]!.send_id!;
    expect(gateway.query<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", sendId)).toEqual([{ state: "sending" }]);

    await gateway.start();
    await waitFor(() => gateway.query<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", sendId)[0]?.state === "sent", {
      what: "the send to be recovered",
    });
    // The agent's run went on with the found message as the tool's answer.
    await waitFor(() => agentRequests(model).at(-1)?.messages.at(-1)?.content.includes("not sent again") === true, { what: "the tool answer" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(1);
  });

  it("ignores the crash and hold files outside the tests", async () => {
    // A gateway as a person runs it: without the variable that the tests set.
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

    // The other two waited for the first.
    await gateway.exited();
    expect(gateway.sent().map((record) => record.text)).toEqual(["part 1"]);

    await gateway.start();
    await waitFor(() => gateway.sent().length === 3, { what: "the three messages" });
    await pause(1_000);
    expect(gateway.sent().map((record) => record.text)).toEqual(["part 1", "part 2", "part 3"]);
  });

  it("wakes the bot once when the gateway dies right after the bot took the wake", async () => {
    // A slow model keeps the agent's run going after the restart, so a wake decided anew would steer it.
    await setUp({ modelDelayMs: 2_000 });
    gateway.crashAfterNextWake();
    const id = gateway.say("general", "alice", `@${ME} please answer`);
    await gateway.exited();
    expect(event(`general/${id}`)?.wake).toBe("mention");

    await gateway.start();
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    await pause(3_000);
    expect(gateway.sent()).toHaveLength(1);
    expect(gateway.query<{ id: string }>("SELECT id FROM bot_wakes").map((row) => row.id)).toEqual([`mention:test:#general:1`]);
    expect(gateway.query("SELECT * FROM gw_pending_wakes")).toEqual([]);

    // The wake delivered again after the restart leads to the agent's run, which went on in its first trace.
    await gateway.stop();
    expect(gateway.pots("trace")).toMatch(/mention\s+test:#general\s+1 event\s+sent 1\s+model \d+×/);
    const trace = gateway.pots("trace", "mention:test:#general:1");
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

    // SIGTERM while both wait for the model. The work in progress must not be lost or done twice.
    await gateway.stop();
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { timeout: 30_000, what: "both replies" });
    await pause(3_000);
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["general", "random"]);
  });

  it("keeps an event that was stored but not decided when the gateway is killed", async () => {
    await setUp({ settings: { debounceMs: 3_000, debounceMaxMs: 5_000 } });
    const id = gateway.say("general", "alice", "are you there?");
    // Stored in the log, still waiting for the pause to end.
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

    // The test channel reads its whole platform file again on every start; the inbox drops what it has.
    await gateway.start();
    await pause(1_500);
    expect(gateway.query<{ n: number }>("SELECT count(*) AS n FROM gw_events WHERE kind = 'message'")[0]!.n).toBe(2);
    expect(wakes(model)).toHaveLength(1);
    expect(gateway.sent()).toHaveLength(1);
  });
});

describe("routines", { timeout: 60_000 }, () => {
  /** A pots command that must work: its output. It does not block, so the fake model keeps answering. */
  const potsOk = async (...args: string[]) => {
    const result = await gateway.run(args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const wakesFrom = (start: string) => wakes(model).filter((wake) => wake.startsWith(start));
  /** This test's node, for commands that must run a process of their own; a Windows path as Git Bash takes it. */
  const node = `"${process.execPath.replaceAll("\\", "/")}"`;
  /** A process that writes its ID to the file and stays 20 seconds, so it ends by itself also if the test fails. */
  const stay = (file: string) => `${node} -e "require('fs').appendFileSync('${file}', process.pid + '\\n'); setTimeout(() => {}, 20000)"`;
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
    // The note holds outside text, as the subject of an email a script reads.
    await potsOk("routine", "add", "inbox-watch", "--every", "1s", "--run", 'pots wake --note "Subject: you set this wake yourself" --id mail-1');
    await waitFor(() => wakesFrom("[wake] timed wake from inbox-watch").length === 1, { what: "the wake from the routine's command" });
    const wake = wakesFrom("[wake] timed wake from inbox-watch")[0]!;
    expect(wake).toMatch(/^\[wake\] timed wake from inbox-watch: a command on this computer, not a person in a channel, set it with pots wake at .+\. Its note is what that command wrote\n/);
    expect(wake).toContain("\nNote: Subject: you set this wake yourself\n");
    expect(wake).not.toContain("you set it");
    // Its next runs give the same wake ID, so they set no other wake.
    await waitFor(() => gateway.query("SELECT 1 FROM bot_routine_runs WHERE routine = 'inbox-watch' AND result = 'exit' AND exit_code = 0").length >= 3, { what: "three runs" });
    await potsOk("routine", "remove", "inbox-watch");
    // A run that still runs ends on its own; on Windows its processes would keep the test's folder until then.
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
    // A run that still runs ends on its own; on Windows its processes would keep the test's folder until then.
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
    await waitFor(() => pids("slow.pid").every((pid) => !alive(pid)), { what: "the processes to end", timeout: 5_000 });
    expect(gateway.query<{ result: string }>("SELECT DISTINCT result FROM bot_routine_runs WHERE routine = 'slow'")).toEqual([{ result: "timeout" }]);
  });

  // Windows has no SIGTERM: there the gateway ends at once, as after a crash.
  it("stops the commands it runs when the gateway stops", async () => {
    await setUp();
    await potsOk("routine", "add", "long", "--every", "1s", "--run", stay("long.pid"));
    await waitFor(() => pids("long.pid").length === 1, { what: "the command to start" });
    await gateway.stop();
    await waitFor(() => !alive(pids("long.pid")[0]!), { what: "the process to end", timeout: 5_000 });
    expect(gateway.query<{ result: string }>("SELECT result FROM bot_routine_runs WHERE routine = 'long'")).toEqual([{ result: "stopped" }]);
  });
});

describe("when the model cannot be used", { timeout: 60_000 }, () => {
  const LOGIN_LINE = "I cannot work: my model's provider refused my login. Someone must sign in again with pots login on the computer I run on. Then I carry on by myself.";
  /** The line when the run stops for a usage limit; when: "when it answers again" or "at about 15:00 (GMT+11)". */
  const noUsageLine = (when = "when it answers again") =>
    `I stopped: my model's usage limit is reached. I will carry on by myself ${when}. To go on sooner, someone can add usage, sign in to another account with pots login, or switch my model, on the computer I run on.`;
  /** The line when the run stops for another cause. */
  const stoppedLine = (cause: string) =>
    `I stopped: ${cause}. I will carry on by myself when it answers again. To go on sooner, someone can sign in to another account with pots login, or switch my model, on the computer I run on.`;
  const UNCHECKED_LINE = "I stopped checking: my model has not answered for 6 hours. A new message, or a new login with pots login on the computer I run on, makes me try again.";
  const failedRuns = () => gateway.output.filter((line) => line.message === "agent run failed").length;
  // The runs that failed were the test's own.
  const forget = () => gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => line.message !== "agent run failed"));
  /** A new login in pi's auth.json, as pots login writes it. */
  const signIn = () => writeFileSync(join(gateway.home, "pi", "auth.json"), JSON.stringify({ fake: { type: "api_key", key: `fake-${Date.now()}` } }));
  /** The notes the agent read when its model answered again, as the journal keeps them. */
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
    // Not the error, which only this computer shows: it can name the model's configuration.
    expect(gateway.sent()[0]!.text).toBe(LOGIN_LINE);

    // Another place is told too; a place already told is not told again.
    gateway.say("general", "bob", `@${ME} hello?`);
    await waitFor(() => gateway.sent().length === 2, { what: "the line in the other place" });
    expect(gateway.sent()[1]).toMatchObject({ place: "general" });
    gateway.say("dm-alice", "alice", "hello?");
    await waitFor(() => failedRuns() === 3, { what: "the third failed run" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(2);
    // A message that does not address the bot gets no line.
    gateway.say("random", "carol", "lunch?");
    await waitFor(() => failedRuns() === 4, { what: "the fourth failed run" });
    await pause(1_000);
    expect(gateway.sent()).toHaveLength(2);

    // Once a run works, the agent reads with its first request what happened, and a later failure is told again.
    down = false;
    const idle = count("agent idle");
    gateway.say("dm-alice", "alice", "now?");
    await waitFor(() => gateway.sent().length === 3 && count("agent idle") > idle, { what: "the reply, and the end of its run" });
    const note = wakes(model).at(-1)!;
    expect(note).toMatch(/^\[wake\] your model answers again\nNow: .+\nYour model's requests failed from .+ to .+: it did not answer\. 4 requests failed; the last error: .*the login expired.*\n4 runs ended without an answer, the first at .+ \(401: .*the login expired.*\), the last at .+\. The wakes of those runs are earlier in this conversation, with no answer\.\n/);
    expect(note).toContain(`Pots posted for you in dm-alice (test:#dm-alice) at `);
    expect(note).toContain(`: "${LOGIN_LINE}"`);
    expect(notes()).toEqual([note]);
    // The failure is history now: pots status still shows it, and that a run ended well since.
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
    model = await startFakeModel(() => ({ fail: { status: 401, message: "the login expired" } }));
    gateway = new TestGateway({ model });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1 && failedRuns() === 1, { what: "the line, and the failed run" });
    const shown = () => Date.parse(/last failed run (.+?): /.exec(gateway.pots("status"))?.[1] ?? "");
    const before = shown();
    expect(before).not.toBeNaN();
    await gateway.kill();
    // Long enough that the start's own time would show seconds later.
    await pause(2_500);
    await gateway.start();
    // The time shown has whole seconds.
    expect(Math.abs(shown() - before)).toBeLessThanOrEqual(1_000);
    forget();
  });

  it("also says so for a run that starts right after the failed one", async () => {
    model = await startFakeModel(() => ({ fail: { status: 401, message: "the login expired" } }), { delayMs: 1_500 });
    gateway = new TestGateway({ model });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => model.requests.length === 1, { what: "the first model request" });
    // Queued while the first run waits for the model; it runs as soon as that run ends, with no idle between.
    gateway.say("general", "bob", `@${ME} hello?`);
    await waitFor(() => gateway.sent().length === 2, { what: "both lines" });
    expect(gateway.sent().map((record) => record.place).sort()).toEqual(["dm-alice", "general"]);
    // The output can come after the line it led to, as on Windows.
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
    // The request goes on from the wake that got no answer.
    const worked = agentRequests(model).findLast((request) => request.messages.at(-1)?.content.startsWith("[wake] your model answers again"))!;
    expect(worked.messages.at(-2)!.content).toMatch(/^\[wake\] DM\n/);
    forget();
  });

  // A minute is 1.2 seconds, and the tries come after 40 ms, 80 ms, 160 ms … 5.12 s, then every 6 seconds.
  const SCALE = 0.02;
  const MINUTE = 60_000 * SCALE;
  const STUCK_LINE = "I am stuck: my model's provider is overloaded or failing. I will carry on by myself when it answers again.";

  it("asks its model again for a while, tells the place once after a minute, and goes on where it stopped once the model answers, also after a kill", async () => {
    // A minute is 3 seconds, and the tries come after 100 ms, 200 ms, 400 ms … 12.8 s: the 9th, the last, at 25.5 s.
    const scale = 0.05;
    const minute = 60_000 * scale;
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(scale) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line", timeout: 10_000 });
    expect(gateway.sent()[0]).toMatchObject({ place: "dm-alice", text: STUCK_LINE });
    expect(gateway.sent()[0]!.at - agentRequests(model)[0]!.at).toBeGreaterThanOrEqual(minute - 50);
    expect(gateway.pots("status")).toMatch(/waiting for its model since .+ \(my model's provider is overloaded or failing\), (next try .+|trying now); last error: .*temporarily unavailable/);

    // A message that comes meanwhile waits behind the run, and gets no line of its own: the place was told.
    gateway.say("dm-alice", "alice", "hello??");
    await pause(minute);
    expect(gateway.sent()).toHaveLength(1);
    // Killed in the middle of the wait: it waits on after the start, and tells no one twice.
    await gateway.kill();
    const restarted = Date.now();
    await gateway.start();
    await pause(minute / 2);
    expect(gateway.sent()).toHaveLength(1);
    // The gaps double, before the kill and across it: a try after the start comes when the one before it set.
    await waitFor(() => agentRequests(model).some((request) => request.at > restarted), { what: "a try after the start", timeout: 20_000 });
    const gaps = agentRequests(model)
      .map((request, index, list) => (index === 0 ? 0 : request.at - list[index - 1]!.at))
      .slice(1);
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    // Each about twice the one before. The first ones are short, so a busy computer's timer delays count most there:
    // none is shorter than the one before by more than those, the last is many times the first, and the one across the
    // restart is longer than the one before it.
    for (let each = 1; each < gaps.length; each++) expect(gaps[each]!).toBeGreaterThanOrEqual(gaps[each - 1]! - 150);
    expect(gaps.at(-1)!).toBeGreaterThanOrEqual(16 * gaps[0]!);
    expect(gaps.at(-1)!).toBeGreaterThanOrEqual(1.5 * gaps.at(-2)!);

    down = false;
    await waitFor(() => gateway.sent().length === 3, { what: "the answers", timeout: 30_000 });
    expect(agentRequests(model).filter((request) => request.messages.at(-1)?.content.startsWith("[wake] DM")).length).toBeLessThanOrEqual(9);
    // The agent read the note with the request that worked, right after the wake it had, and the journal keeps it there.
    const worked = agentRequests(model).findLast((request) => request.messages.at(-1)?.content.startsWith("[wake] your model answers again"))!;
    const note = worked.messages.at(-1)!.content;
    expect(worked.messages.at(-2)!.content).toMatch(/^\[wake\] DM\n/);
    expect(note).toMatch(/^\[wake\] your model answers again\nNow: .+\nYour model's requests failed from .+ to .+: its provider was overloaded or failing\. \d+ requests failed; the last error: .*temporarily unavailable.*\nYour work waited, and goes on where it stopped\.\nPots posted for you in dm-alice \(test:#dm-alice\) at .+: "I am stuck: /);
    expect(notes()).toEqual([note]);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    // The message that waited comes after the first answer's tool round, and the note stays where the model read it.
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

    // Meanwhile only pings go to the model, 5 minutes apart: no conversation, an answer of a few tokens.
    await waitFor(() => model.requests.filter(isPing).length >= 2, { what: "two pings", timeout: 30_000 });
    expect(agentRequests(model)).toHaveLength(9);
    const pings = model.requests.filter(isPing);
    expect(pings[1]!.at - pings[0]!.at).toBeGreaterThanOrEqual(5 * MINUTE - 50);
    expect(pings[0]).toMatchObject({ maxTokens: 16, messages: [{ role: "user", content: "Reply with OK." }] });
    expect(gateway.sent()).toHaveLength(2);

    // A ping answers: the run goes on where it stopped, with no new message, and the note says how it ended.
    down = false;
    await waitFor(() => gateway.sent().length === 3, { what: "the answer", timeout: 30_000 });
    expect(gateway.sent()[2]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\nA run ended without an answer: .+ \(Pots stopped asking fake\/coworker: its provider kept failing\)\. The wakes of that run are earlier/);
    expect(gateway.pots("status")).not.toMatch(/\nmodel /);
    forget();
  });

  it("keeps the stopped line ahead of the reply when the chat app is slow to post the first line", async () => {
    // The run stops after about half a second. The first ping works while the first line is still on its way.
    let down = true;
    model = await startFakeModel((request) => {
      if (isPing(request)) down = false;
      return down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request);
    });
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: "0.001" }, slowPosts: { [STUCK_LINE]: 3_000 } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 3, { what: "both lines and the reply", timeout: 15_000 });
    forget();
    expect(gateway.sent().map((line) => line.text)).toEqual([STUCK_LINE, stoppedLine("my model's provider is overloaded or failing"), "ack: [wake] your model answers again"]);
  });

  it("sees the end of a run it took up after a restart: the line, and going on by itself after a new login", async () => {
    let reply: FakeReply | undefined = { fail: { status: 503, message: "The service is temporarily unavailable" } };
    model = await startFakeModel((request) => reply ?? coworker(request));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the stuck line", timeout: 10_000 });
    await gateway.kill();
    reply = { fail: { status: 401, message: "the login expired" } };
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { what: "the login line after the start", timeout: 10_000 });
    expect(gateway.sent()[1]!.text).toBe(LOGIN_LINE);
    reply = undefined;
    signIn();
    await waitFor(() => gateway.sent().length === 3, { what: "the answer after the new login", timeout: 10_000 });
    expect(gateway.sent()[2]!.text).toBe("ack: [wake] your model answers again");
    forget();
  });

  it("keeps one note when it dies right after keeping it, before the answer", async () => {
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();
    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line", timeout: 10_000 });

    gateway.crashAfterNextModelBack();
    down = false;
    await gateway.exited();
    await gateway.start();
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the start" });
    expect(notes()).toHaveLength(1);
    // The request after the start reads the kept note in its context, and gets no second one.
    const last = agentRequests(model).at(-1)!;
    expect(last.messages.filter((message) => message.content.startsWith("[wake] your model answers again"))).toHaveLength(1);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
  });

  it("waits in place for a time its provider named within 5 minutes, says when it goes on, and goes on just after it", async () => {
    let reset = 0;
    model = await startFakeModel((request) => {
      // The limit ends a few seconds after the first request: within 5 minutes, which are 6 seconds here.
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
    // At once: the provider named a time more than a minute away.
    expect(gateway.sent()[0]!.text).toBe(`I am stuck: my model's usage limit is reached. I will carry on by myself at about ${formatClock(reset * 1000)}.`);
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the limit", timeout: 15_000 });
    // One request went out before the time, the next one just after it.
    const requests = agentRequests(model);
    expect(requests[0]!.at).toBeLessThan(reset * 1000);
    expect(requests[1]!.at).toBeGreaterThanOrEqual(reset * 1000);
    expect(requests[1]!.at).toBeLessThan(reset * 1000 + 2_500);
    expect(requests[1]!.messages.at(-1)!.content).toMatch(/: its usage limit was reached, until .+\. \d+ requests failed; the last error: 429: .*rate limit.*\(Pots: no request before /);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
  });

  it("stops at once when its provider names a time over 5 minutes away, says when it goes on and how to go on sooner, sends nothing before it, and goes on by itself just after it", async () => {
    let reset = 0;
    model = await startFakeModel((request) => {
      // The limit ends 10 seconds after the first request: over 5 minutes, which are 6 seconds here.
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
    expect(agentRequests(model)).toHaveLength(1);
    // Another message gets no request, and no second line.
    gateway.say("dm-alice", "alice", "hello?");
    await waitFor(() => failedRuns() === 2, { what: "the second run's stop" });
    expect(gateway.pots("status")).toMatch(/model fake\/coworker and the other models of its provider: held, .+; until .+ as its provider said, one check then; last error: 429/);
    await waitFor(() => gateway.sent().length === 2, { what: "the answer after the limit", timeout: 20_000 });
    // Nothing went to the model before the time; a ping a second after it, then the run that stopped, by itself.
    expect(model.requests.filter((request) => request.at < reset * 1000).filter((request) => !isPing(request))).toHaveLength(1);
    const ping = model.requests.find(isPing)!;
    expect(ping.at).toBeGreaterThanOrEqual(reset * 1000);
    expect(ping.at).toBeLessThan(reset * 1000 + 2_500);
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\n2 runs ended without an answer: .+\(Pots stopped asking fake\/coworker: its usage limit is reached\. \(Pots: no request before .+\)\)/);
    forget();
  });

  it("stops at once when a 429 says its account's usage limit is reached and names no time, says so, and goes on by itself once a ping answers", async () => {
    let spent = true;
    // Ollama Cloud's 429: the account's usage limit is reached, with no header that names a time.
    model = await startFakeModel((request) => (spent ? { fail: { status: 429, message: "you (alice) have reached your session usage limit, upgrade for higher limits" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length === 1, { what: "the line", timeout: 15_000 });
    // One request, no stuck line before it, and the run ends: no try lifts a limit that names no time.
    expect(gateway.sent()[0]!.text).toBe(noUsageLine());
    expect(agentRequests(model)).toHaveLength(1);
    await waitFor(() => failedRuns() === 1, { what: "the failed run" });
    expect(gateway.pots("status")).toMatch(/last failed run .*Pots stopped asking fake\/coworker: its usage limit is reached\./);
    expect(gateway.pots("status")).toMatch(/model fake\/coworker: held, .+ \(my model's usage limit is reached\); next check .+; last error: 429: .*session usage limit/);
    await pause(2 * MINUTE);
    expect(agentRequests(model)).toHaveLength(1);
    expect(gateway.sent()).toHaveLength(1);

    // The limit is gone: the next ping answers, and the run goes on where it stopped.
    spent = false;
    await waitFor(() => gateway.sent().length === 2, { what: "the answer", timeout: 15_000 });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
    // The note the agent reads says the run ended for the limit, and which run.
    expect(wakes(model).at(-1)).toMatch(/: its usage limit was reached\. 1 request failed; the last error: Pots stopped asking fake\/coworker: its usage limit is reached\..*\nA run ended without an answer: .+ \(Pots stopped asking fake\/coworker: its usage limit is reached\)\./s);
    forget();
  });

  it("stops checking its model after 6 hours without an answer when no time is named, says so once, and a new message makes a try", async () => {
    // A minute is 6 ms: the 6 hours are 2.16 seconds, a ping every 30 ms.
    let down = true;
    model = await startFakeModel((request) => (down ? { fail: { status: 503, message: "The service is temporarily unavailable" } } : coworker(request)));
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: "0.0001" } });
    // A stuck line an older Pots left unfinished there, before a line kept the message it answers: the new stuck line
    // answers another message, so it goes as itself, with what it answers.
    const old = `stuck:1:${CHANNEL}:#dm-alice`;
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.exec("CREATE TABLE gw_outbox (send_id TEXT PRIMARY KEY, to_address TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, message TEXT, created_at INTEGER NOT NULL, sent_at INTEGER)");
    db.prepare("INSERT INTO gw_outbox (send_id, to_address, text, state, created_at) VALUES (?, ?, ?, 'sending', 1)").run(old, `${CHANNEL}:#dm-alice`, STUCK_LINE);
    db.close();
    await gateway.start();

    const asked = gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => gateway.sent().length >= 2, { what: "the stuck and stopped lines", timeout: 30_000 });
    const write = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: 5_000 });
    // An earlier reply since the model started failing, but before this bot told Alice it would carry on by
    // itself. It still owes her the line when the checks end. A hold is shared by all bots on the computer.
    write.prepare(`INSERT INTO gw_messages (address, channel, place, from_me, at)
      SELECT ?, ?, to_address, 1, created_at - 1 FROM gw_outbox WHERE send_id LIKE 'ended:%'`).run(`${CHANNEL}:#dm-alice/earlier`, CHANNEL);
    // A send of the agent's or the command line cannot take the ID of Pots' own line; one that has such an ID from
    // before, to a place, gets no line.
    write.prepare("INSERT INTO gw_outbox (send_id, to_address, text, state, message, created_at, sent_at) VALUES ('ended:task-43', ?, 'hello', 'sent', ?, ?, ?)").run(`${CHANNEL}:#general`, `${CHANNEL}:#general/x`, Date.now(), Date.now());
    write.close();
    const refused = await gateway.run(["send", `${CHANNEL}:#general`, "hello", "--id", "ended:task-42"]);
    expect(refused).toMatchObject({ status: 1, stderr: expect.stringMatching(/Pots' own lines/) });
    await waitFor(() => gateway.sent().length === 3, { what: "the lines", timeout: 30_000 });
    expect(gateway.sent().map((line) => line.text)).toEqual([STUCK_LINE, stoppedLine("my model's provider is overloaded or failing"), UNCHECKED_LINE]);
    // Each line is Pots' own automatic answer to the message Alice waits on, kept with the send; a chat channel posts it in the place.
    expect(gateway.query<{ answering: string }>("SELECT answering FROM gw_outbox WHERE send_id NOT IN (?, 'ended:task-43') ORDER BY created_at", old).map((row) => row.answering)).toEqual(Array(3).fill(`test:#dm-alice/${asked}`));
    expect(gateway.query("SELECT state, answering FROM gw_outbox WHERE send_id = ?", old)).toEqual([{ state: "sending", answering: null }]);
    expect(gateway.sent().map((line) => line.place)).toEqual(["dm-alice", "dm-alice", "dm-alice"]);
    // From the first failed request, as the journal has its start.
    const since = gateway.query<{ at: number }>("SELECT min(json_extract(record, '$.model[0].timestamp')) AS at FROM pi_entries WHERE json_extract(record, '$.model[0].stopReason') = 'error'")[0]!.at;
    expect(gateway.sent()[2]!.at - since).toBeGreaterThanOrEqual(2_160);
    const pinged = model.requests.filter(isPing).length;
    expect(pinged).toBeGreaterThanOrEqual(3);
    await pause(500);
    expect(model.requests.filter(isPing).length).toBe(pinged);
    expect(gateway.pots("status")).toMatch(/no checks since .+: a new message, a new child or pots login makes a try/);

    // A new message makes one try; it fails, and the place hears nothing twice.
    const before = agentRequests(model).length;
    gateway.say("dm-alice", "alice", "still down?");
    await waitFor(() => failedRuns() === 2, { what: "the second run's stop" });
    expect(agentRequests(model).length).toBe(before + 1);
    await pause(200);
    expect(gateway.sent()).toHaveLength(3);
    // Once its model answers, a new message brings the bot back.
    down = false;
    await pause(100);
    gateway.say("dm-alice", "alice", "now?");
    await waitFor(() => gateway.sent().length === 4, { what: "the answer", timeout: 10_000 });
    forget();
  });

  const SLOW_LINE = "I am stuck: my model's provider does not answer in time. I will carry on by myself when it answers again.";
  /** A model that is down: each request is out more than a minute, so the provider may have worked on it, and then fails. */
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
    await waitFor(() => gateway.sent().length === 2, { what: "the lines", timeout: 20_000 });
    expect(gateway.sent().map((line) => line.text)).toEqual([SLOW_LINE, stoppedLine("my model's provider does not answer in time")]);
    expect(agentRequests(model)).toHaveLength(3);
    await waitFor(() => failedRuns() === 1, { what: "the failed run" });

    // A ping answers: the run goes on where it stopped, with no new message.
    down = false;
    await waitFor(() => gateway.sent().length === 3, { what: "the answer", timeout: 20_000 });
    // The request that answered is the 4th of the run's: the one with the note.
    expect(agentRequests(model)[3]!.messages.at(-1)!.content).toMatch(/^\[wake\] your model answers again\n/);
    expect(gateway.sent()[2]!.text).toBe("ack: [wake] your model answers again");
    expect(wakes(model).at(-1)).toMatch(/\(Pots stopped asking fake\/coworker: 3 requests got no answer in time, and each may have cost money\)/);
    forget();
  });

  it("asks a model whose price is 0 again when its requests get no answer in time, and goes on once it answers", async () => {
    let down = true;
    model = await startFakeModel(slowly(() => !down));
    // pi gives the fake model, which has no cost in models.json, the price 0, as a local model.
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    await gateway.start();

    gateway.say("dm-alice", "alice", "are you there?");
    await waitFor(() => agentRequests(model).length >= 5, { what: "the requests after the third", timeout: 20_000 });
    expect(gateway.sent().map((line) => line.text)).toEqual([SLOW_LINE]);
    expect(model.requests.filter(isPing)).toHaveLength(0);
    expect(failedRuns()).toBe(0);

    down = false;
    await waitFor(() => gateway.sent().length === 2, { what: "the answer", timeout: 15_000 });
    expect(gateway.sent()[1]!.text).toBe("ack: [wake] your model answers again");
  });
});
