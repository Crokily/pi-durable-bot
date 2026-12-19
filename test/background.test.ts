import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { agentRequests, type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

// The main agent stays able to answer while its own command runs: a person's message that waits behind a bash or
// screen command of the main agent that has run 10 s (1 s here) moves the command to the background, where it runs on,
// and its end comes back later as "[command ended]"; a person's message ends the main agent's task wait at once. The
// main agent that does not answer, a command stopped for a message, or an end told twice or never, would show only as a
// confused bot, so these are checked from outside: the platform, the model requests, the bot's log and the processes.

/** POTS_TEST_TIME_SCALE: the 10 s before a command moves are 1 s. */
const SCALE = 0.1;
const MOVE_MS = 10_000 * SCALE;

let model: FakeModel;
let gateway: TestGateway;
/** The model's answer to a request that names it waits until the test lets it go. */
let held: Promise<void> | undefined;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

/** A command that says it started, runs until a person puts the file `name` in the workspace, and says it ended. */
const until = (name: string) => `echo $$ > ${name}.pid; echo before; until [ -e ${name} ]; do sleep 0.2; done; echo after; echo > ${name}.done`;
const SECRET = "sk-live-0123456789ABCDEFghij";

/**
 * The main agent: for "please run slow" a command that runs until go (with "with a limit", 6 s at most), for "please run
 * other" one that runs until go2, for "please run quick" one that ends at once, for "please run secret" one that prints
 * a secret in two parts around go, for "please run on screen" a screen command until go, for "please run in a script" a
 * codemode script whose bash runs until go. For "please wait for a child" it starts c1 on "wait for go" and waits for it;
 * for "please nest" c1 starts c2 on "wait for go" and waits for it. For "please stop the command" it reads the moved
 * command's output file, then runs the stop the move gave. Any other message it answers in its place; the end of a
 * command it tells in #general.
 */
async function script(request: FakeRequest): Promise<FakeReply> {
  const last = request.messages.at(-1);
  if (isChild(request)) {
    const brief = request.messages[0]?.content ?? "";
    if (brief.includes("start a grandchild")) {
      if (last?.role === "user") return { call: { name: "task", arguments: { action: "start", title: "grand", brief: "wait for go" } } };
      if (last?.content.startsWith("Started c2")) return { call: { name: "task", arguments: { action: "wait", children: ["c2"] } } };
      return { text: `child done: ${last?.content.split("\n")[0]}` };
    }
    if (brief.includes("wait for go")) return last?.role === "user" ? { call: { name: "bash", arguments: { command: until("go") } } } : { text: "waited" };
    if (brief.includes("run slow")) return last?.role === "user" ? { call: { name: "bash", arguments: { command: until("go") } } } : { text: `ran: ${last?.content}` };
    return { text: "nothing" };
  }
  if (!last) return { text: "nothing to do" };
  if (last.role === "tool") {
    const called = request.messages.findLast((message) => message.role === "assistant")?.toolCalls?.[0];
    if (last.content.startsWith("Started c1") && called === "task") return { call: { name: "task", arguments: { action: "wait", children: ["c1"] } } };
    if (called === "read") {
      const stop = /^To stop it: (.*)$/m.exec(movedResults(request).at(-1) ?? "")?.[1];
      return stop ? { call: { name: "bash", arguments: { command: stop } } } : { text: "no stop" };
    }
    return { text: "done" };
  }
  if (last.role !== "user") return { text: "done" };
  const text = last.content;
  if (text.startsWith("[command ended]")) return { call: { name: "send", arguments: { to: "test:#general", text: `ended: ${text.split("\n")[0]}` } } };
  if (text.startsWith("[turned the page]") || text.startsWith("[wake] timed wake")) return { text: "noted" };
  if (text.includes("please hold")) {
    await held;
    return { call: { name: "bash", arguments: { command: until("go") } } };
  }
  if (text.includes("please run slow")) return { call: { name: "bash", arguments: { command: until("go"), ...(text.includes("with a limit") ? { timeout: 6 } : {}) } } };
  if (text.includes("please run other")) return { call: { name: "bash", arguments: { command: until("go2") } } };
  if (text.includes("please run quick")) return { call: { name: "bash", arguments: { command: "sleep 1; echo quick" } } };
  if (text.includes("please run colored secret"))
    return {
      call: {
        name: "bash",
        arguments: {
          command: `echo $$ > go.pid; ${text.includes("early") ? `printf 'pre ${SECRET.slice(0, 12)}\\033[0m${SECRET.slice(12)}\\n'; ` : ""}printf 'key ${SECRET.slice(0, 12)}'; until [ -e go ]; do sleep 0.2; done; printf '\\033[0m${SECRET.slice(12)} end\\n'`,
        },
      },
    };
  if (text.includes("please run secret")) return { call: { name: "bash", arguments: { command: `echo $$ > go.pid; printf 'key ${SECRET.slice(0, 12)}'; until [ -e go ]; do sleep 0.2; done; printf '${SECRET.slice(12)} end\\n'` } } };
  if (text.includes("please run on screen")) return { call: { name: "screen", arguments: { command: `echo "display $DISPLAY"; ${until("go")}` } } };
  if (text.includes("please run plain")) return { call: { name: "bash", arguments: { command: `echo "display [$DISPLAY] [$WAYLAND_DISPLAY]"; ${until("go")}` } } };
  if (text.includes("please run in a script")) {
    return { call: { name: "codemode", arguments: { code: `const r = await tools.bash({ command: ${JSON.stringify(until("go"))} }); return "script got exit " + r.exitCode;` } } };
  }
  if (text.includes("please wait for a child")) return { call: { name: "task", arguments: { action: "start", title: "waiter", brief: "wait for go" } } };
  if (text.includes("please nest")) return { call: { name: "task", arguments: { action: "start", title: "nest", brief: "start a grandchild and wait" } } };
  if (text.includes("please probe")) return { call: { name: "task", arguments: { action: "start", title: "probe", brief: "run slow" } } };
  if (text.includes("please stop the command")) {
    const log = /^Its whole output goes to (.*)\.$/m.exec(movedResults(request).at(-1) ?? "")?.[1];
    return log ? { call: { name: "read", arguments: { path: log } } } : { text: "no log" };
  }
  // A wake from a place: an answer there.
  const place = /^Place: .* \((test:#[\w-]+),/m.exec(text)?.[1];
  const said = /^ {2}Text: (.*)$/m.exec(text)?.[1] ?? "?";
  return place ? { call: { name: "send", arguments: { to: place, text: `answer: ${said}` } } } : { text: "nothing to do" };
}

/** The main agent's requests. */
const mainRequests = () => agentRequests(model).filter((request) => !isChild(request));
/** The tool results of moved calls in a request. */
const movedResults = (request: FakeRequest) => request.messages.filter((message) => message.role === "tool" && message.content.startsWith("Still running, not finished")).map((message) => message.content);
/** Every tool result the main agent got, once each. */
const toolResults = () => [...new Set(mainRequests().flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content)))];
const moves = () => toolResults().filter((text) => text.startsWith("Still running, not finished"));
/** Every input the main agent got, once each. */
const inputs = () => [...new Set(mainRequests().flatMap((request) => request.messages.filter((message) => message.role === "user").map((message) => message.content)))];
const ends = () => inputs().filter((text) => text.startsWith("[command ended]"));
const sent = (start: string) => gateway.sent().filter((record) => record.text?.startsWith(start));
const workspace = (file: string) => join(gateway.botDir, "workspace", file);
const put = (file: string) => writeFileSync(workspace(file), "");
const started = (name = "go") => waitFor(() => existsSync(workspace(`${name}.pid`)) && readFileSync(workspace(`${name}.pid`), "utf8").trim() !== "", { what: `the command until ${name}` });
/** Whether the command until go runs: on Windows, Git Bash's process IDs are not Windows', so undefined there. */
const runs = (name = "go") => {
  if (process.platform === "win32") return undefined;
  try {
    process.kill(Number(readFileSync(workspace(`${name}.pid`), "utf8")), 0);
    return true;
  } catch {
    return false;
  }
};
const commandWakes = () => gateway.query<{ id: string; place: string | null; text: string }>("SELECT id, place, text FROM bot_wakes WHERE reason = 'command'");
/** Drop the output lines of the test's own failures, which afterEach would count. */
const forgetFailures = () => gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => !/failed/i.test(String(line.message))));

async function setUp(options: { timeScale?: number; env?: Record<string, string>; definition?: Record<string, unknown>; files?: string[] } = {}): Promise<void> {
  held = undefined;
  model = await startFakeModel(script);
  gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(options.timeScale ?? SCALE), ...options.env } });
  if (options.definition) {
    const file = join(gateway.botDir, "bot.json");
    writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...options.definition }, null, 2)}\n`);
  }
  for (const file of options.files ?? []) writeFileSync(join(gateway.botDir, file), "");
  await gateway.start();
}

describe("the main agent's commands in the background", { timeout: 90_000 }, () => {
  it("moves a command a message waits behind; the command runs on, and its end comes at the next step", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    // No mention: a message in the place the bot works on, as on 12-18.
    gateway.say("general", "alice", "hello?");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer while the command runs" });
    expect(runs()).not.toBe(false);
    expect(existsSync(workspace("go"))).toBe(false);
    const [move] = moves();
    expect(move).toMatch(
      /^Still running, not finished: a message from a person came for you, so this command moved to the background after \d+ s\. It was not stopped, and it goes on changing what it changes\. Pots gives you its end as "\[command ended\]" \(background command (\d+)\)\.\nOutput so far:\nbefore\nIts whole output goes to (\S+)\.\nTo stop it: .+\nIf Pots stops first, it stops the command\.$/,
    );
    const task = /background command (\d+)\)/.exec(move!)![1]!;
    const log = /^Its whole output goes to (\S+)\.$/m.exec(move!)![1]!;
    expect(readFileSync(log, "utf8")).toBe("before\n");

    // Another command runs while the first one ends: the end is not a person's, so it moves nothing, and it comes right
    // after that command's result, in the same run, as a steer.
    gateway.say("general", "alice", `@${ME} please run other`);
    await started("go2");
    put("go");
    await waitFor(() => existsSync(workspace("go.done")), { what: "the first command's end" });
    await pause(3 * MOVE_MS);
    expect(moves()).toHaveLength(1);
    expect(ends()).toHaveLength(0);
    put("go2");
    await waitFor(() => sent("ended:").length === 1, { what: "the end's message" });
    const request = mainRequests().find((each) => each.messages.at(-1)?.content.startsWith("[command ended]"))!;
    expect(request.messages.at(-2)).toMatchObject({ role: "tool", content: "before\nafter\n" });
    const [end] = ends();
    expect(end).toMatch(new RegExp(`^\\[command ended\\] background command ${task} \\(bash\\) ended after \\d+ s: exit code 0\\.\\nNow: .*\\nCommand: echo \\$\\$ > go\\.pid;.*\\nStarted: .*, moved to the background after \\d+ s\\nStarted while you worked on: test:#general\\nOutput \\(also in ${log.replace(/[.\\]/g, "\\$&")}\\):\\n {2}before\\n {2}after\\n`));
    expect(readFileSync(log, "utf8")).toBe("before\nafter\n");
    // Told once, for no place.
    await pause(1_000);
    expect(ends()).toHaveLength(1);
    expect(commandWakes()).toEqual([expect.objectContaining({ id: `command-end:${task}`, place: null })]);
  });

  it("moves a command that a message queued before it started waits behind, with no further message", async () => {
    let release!: () => void;
    await setUp();
    held = new Promise((resolve) => (release = resolve));
    gateway.say("general", "alice", `@${ME} please hold`);
    await waitFor(() => mainRequests().length === 1, { what: "the held request" });
    gateway.say("general", "alice", "are you there?");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_wakes WHERE reason = 'steer'").length === 1, { what: "the steer" });
    release();
    await started();
    await waitFor(() => sent("answer: are you there?").length === 1, { what: "the answer" });
    expect(moves()).toHaveLength(1);
    expect(runs()).not.toBe(false);
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
  });

  it("moves a command that ran past the 10 s at once, and never moves one no person waits behind", async () => {
    // 5 s before a move, so that at once and after the wait are far apart.
    await setUp({ timeScale: 0.5 });
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    // No default time limit, and no move without a person.
    await pause(6_000);
    expect(moves()).toHaveLength(0);
    expect(runs()).not.toBe(false);
    const at = Date.now();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    expect(Date.now() - at).toBeLessThan(4_000);
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
  });

  it("does not move a command that ends before the 10 s: the message comes after it, as before", async () => {
    await setUp({ timeScale: 0.5 });
    gateway.say("general", "alice", `@${ME} please run quick`);
    await waitFor(() => mainRequests().length === 1, { what: "the command" });
    gateway.say("general", "alice", "hello?");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer" });
    expect(toolResults()).toContain("quick\n");
    expect(moves()).toHaveLength(0);
    await pause(1_000);
    expect(ends()).toHaveLength(0);
    expect(commandWakes()).toHaveLength(0);
  });

  it("moves the command for a DM from another place, which joins the running run", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("dm-bob", "bob", "a question");
    await waitFor(() => sent("answer: a question").length === 1, { what: "the answer in the DM" });
    expect(sent("answer: a question")[0]!.place).toBe("dm-bob");
    expect(runs()).not.toBe(false);
    expect(moves()).toHaveLength(1);
    // It joined the run: its wake is right after the moved result, in the request that has it.
    const request = mainRequests().find((each) => movedResults(each).length > 0)!;
    expect(request.messages.at(-1)!.content).toMatch(/^\[wake\] DM\n/);
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
  });

  it("does not move a command for a wake set with pots wake", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    await gateway.command("wake", "--note", "later");
    await waitFor(() => gateway.query("SELECT 1 FROM bot_wakes WHERE reason = 'timer'").length === 1, { what: "the timed wake" });
    await pause(3 * MOVE_MS);
    expect(moves()).toHaveLength(0);
    put("go");
    await waitFor(() => toolResults().includes("before\nafter\n"), { what: "the command's result" });
    expect(ends()).toHaveLength(0);
  });

  it("lets the agent read the output file and stop the command as the move says; the end comes with its exit status", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("general", "alice", `@${ME} please stop the command`);
    await waitFor(() => ends().length === 1, { what: "the end", timeout: 30_000 });
    // It read the file, then ran the stop.
    expect(toolResults()).toContain("before\n");
    expect(ends()[0]).toMatch(/^\[command ended\] background command \d+ \(bash\) ended after \d+ s: exit code [1-9]\d*\./);
    expect(runs()).not.toBe(true);
    expect(existsSync(workspace("go"))).toBe(false);
  });

  it("keeps the command's own time limit after the move", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow with a limit`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    expect(moves()[0]).toContain("\nIts time limit of 6 s still holds.\n");
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(ends()[0]).toMatch(/^\[command ended\] background command \d+ \(bash\) timed out after its time limit of 6 s\.\n/);
    expect(runs()).not.toBe(true);
  });

  it("masks a secret split around the move in the file, the end, the model's requests and the log", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    mkdirSync(join(gateway.home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(gateway.home, "secrets", "shop.env"), `SHOP_API_KEY=${SECRET}\n`, { mode: 0o600 });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} please run secret`);
    await started();
    await pause(500);
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(ends()[0]).toContain("\n  key [secret] end\n");
    const log = /^Its whole output goes to (\S+)\.$/m.exec(moves()[0]!)![1]!;
    expect(readFileSync(log, "utf8")).toBe("key [secret] end\n");
    for (const request of model.requests) expect(JSON.stringify(request)).not.toContain(SECRET);
    await gateway.kill();
    for (const name of readdirSync(gateway.botDir).filter((each) => each.startsWith("bot.sqlite"))) {
      expect(readFileSync(join(gateway.botDir, name)).includes(Buffer.from(SECRET)), name).toBe(false);
    }
  });

  it("masks a secret that a color code splits in the output, in the end, the model's requests and the log", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    mkdirSync(join(gateway.home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(gateway.home, "secrets", "shop.env"), `SHOP_API_KEY=${SECRET}\n`, { mode: 0o600 });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} please run colored secret`);
    await started();
    await pause(500);
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(ends()[0]).toContain("[secret]");
    expect(ends()[0]).not.toContain(SECRET);
    for (const request of model.requests) expect(JSON.stringify(request)).not.toContain(SECRET);
    await gateway.kill();
    for (const name of readdirSync(gateway.botDir).filter((each) => each.startsWith("bot.sqlite"))) {
      expect(readFileSync(join(gateway.botDir, name)).includes(Buffer.from(SECRET)), name).toBe(false);
    }
  });

  it("masks Pots' file when a color code joined a secret before the move", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
    mkdirSync(join(gateway.home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(gateway.home, "secrets", "shop.env"), `SHOP_API_KEY=${SECRET}\n`, { mode: 0o600 });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} please run colored secret early`);
    await started();
    await pause(500);
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
    // The file starts with the tail so far, which joins what a color code split.
    const log = /^Its whole output goes to (\S+)\.$/m.exec(moves()[0]!)![1]!;
    expect(readFileSync(log, "utf8")).toMatch(/^pre \[secret\]\n/);
    expect(ends()[0]).not.toContain(SECRET);
    for (const request of model.requests) expect(JSON.stringify(request)).not.toContain(SECRET);
    // Not checked here: what pi keeps of a running call's output joins it too, as for any command (not this change's).
  });

  it("keeps a moved command's environment: bash without the screen's variables", async () => {
    await setUp({ definition: { screen: { DISPLAY: ":4242" } } });
    gateway.say("general", "alice", `@${ME} please run plain`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    expect(moves()[0]).toContain("\nOutput so far:\ndisplay [] []\nbefore\n");
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
  });

  // A display of its own, so the machine's lease file has a screen no other Pots uses.
  it.runIf(process.platform === "linux")("moves a screen command with the screen's environment, and it keeps the screen until it ends", async () => {
    await setUp({ definition: { screen: { DISPLAY: ":4242" } } });
    const lease = () => {
      const db = new DatabaseSync(`/tmp/pots-screens-${process.getuid!()}.sqlite`, { readOnly: true });
      try {
        return db.prepare("SELECT running FROM leases WHERE screen = 'x11:local:4242'").get() as { running: number } | undefined;
      } finally {
        db.close();
      }
    };
    gateway.say("general", "alice", `@${ME} please run on screen`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer" });
    expect(moves()[0]).toContain("\nYou keep the screen until it ends.\n");
    expect(moves()[0]).toContain("\nOutput so far:\ndisplay :4242\nbefore\n");
    // The run that moved it ended: the screen stays the main agent's while the command runs.
    await pause(1_500);
    expect(lease()).toEqual({ running: 1 });
    put("go");
    await waitFor(() => sent("ended:").length === 1, { what: "the end" });
    await waitFor(() => lease() === undefined, { what: "the screen given up" });
  });

  it("ends the main agent's task wait at once when a person writes; the child goes on", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please wait for a child`);
    await waitFor(() => mainRequests().some((request) => request.messages.some((message) => message.content.startsWith("Started c1"))), { what: "the child" });
    await started();
    await pause(500);
    gateway.say("general", "alice", "hello?");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer" });
    expect(toolResults()).toContain("The wait ended: a message from a person came for you. c1 still works (not stopped).");
    expect(await gateway.command("children")).toMatch(/^c1 "waiter": working/m);
    put("go");
    await waitFor(async () => /^c1 "waiter": ended/m.test(await gateway.command("children")), { what: "the child's end" });
  });

  it("does not end a child's own task wait when a person writes to the main agent", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please nest`);
    await waitFor(() => model.requests.filter(isChild).some((request) => request.messages.some((message) => message.content.startsWith("Started c2"))), { what: "the grandchild" });
    await started();
    await pause(1_000);
    gateway.say("general", "alice", `@${ME} hello?`);
    await waitFor(() => sent("answer:").some((record) => record.text?.includes("hello?")), { what: "the answer" });
    await pause(2 * MOVE_MS);
    const childResults = () => model.requests.filter(isChild).flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content));
    expect(childResults().some((text) => text.startsWith("The wait ended"))).toBe(false);
    put("go");
    await waitFor(() => childResults().some((text) => text.startsWith("All of them ended: c2.")), { what: "the child's wait" });
  });

  it("stops a moved command when Pots stops, and tells the agent once at the next start", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer" });
    await gateway.stop();
    expect(gateway.output.some((line) => line.message === "bot stopped")).toBe(true);
    await waitFor(() => runs() !== true, { what: "the command's end" });
    expect(ends()).toHaveLength(0);
    await gateway.start();
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(ends()[0]).toMatch(/^\[command ended\] background command \d+ \(bash\) was stopped when Pots stopped, at .*\. Check whether it did its work before you run it again\.\n/);
    await pause(1_000);
    await gateway.stop();
    await gateway.start();
    await pause(2_000);
    expect(ends()).toHaveLength(1);
    expect(commandWakes()).toHaveLength(1);
  });

  for (const when of ["move", "outcome", "kill"] as const) {
    it(`tells the agent once about a moved command when the gateway dies ${when === "move" ? "right after the move is kept" : when === "outcome" ? "right after its end is kept" : "while it runs"}`, async () => {
      await setUp({ files: when === "move" ? ["crash-after-command-move"] : when === "outcome" ? ["crash-after-command-outcome"] : [] });
      gateway.say("general", "alice", `@${ME} please run slow`);
      await started();
      gateway.say("general", "alice", "hello?");
      if (when === "move") await gateway.exited();
      else {
        await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer" });
        if (when === "outcome") {
          put("go");
          await gateway.exited();
        } else await gateway.kill();
      }
      await gateway.start();
      await waitFor(() => ends().length === 1, { what: "the end" });
      if (when === "outcome") expect(ends()[0]).toMatch(/^\[command ended\] background command \d+ \(bash\) ended after \d+ s: exit code 0\.\nNow: .*\nPots restarted before it could tell you\.\n/);
      else {
        expect(ends()[0]).toMatch(
          /^\[command ended\] background command \d+ \(bash\): Pots restarted before its end was recorded\.( It still ran, and Pots stopped its scope at this start\.| It may still run: process \d+, which Pots started at .*\.)? Check whether it did its work before you run it again\.\n/,
        );
        // Its scope stopped on Linux with a user manager.
        if (/It still ran/.test(ends()[0]!)) await waitFor(() => runs() === false, { what: "the command's end" });
      }
      await pause(2_000);
      expect(ends()).toHaveLength(1);
      expect(commandWakes()).toHaveLength(1);
      put("go");
    });
  }

  it("tells an end again when telling it failed, once", async () => {
    await setUp({ files: ["fail-command-end"] });
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(gateway.output.some((line) => line.message === "could not tell the end of a background command")).toBe(true);
    await pause(2_000);
    expect(ends()).toHaveLength(1);
    expect(commandWakes()).toHaveLength(1);
  });

  it("moves no command of a child, and no command of a script; a script holds the step up as before", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run in a script`);
    await started();
    gateway.say("general", "alice", "hello?");
    await pause(3 * MOVE_MS);
    expect(sent("answer: hello?")).toHaveLength(0);
    put("go");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer after the script" });
    expect(toolResults().some((text) => text.includes("script got exit 0"))).toBe(true);
    expect(moves()).toHaveLength(0);

    // A child's command: the main agent is free, and the child's command does not move.
    writeFileSync(workspace("go.pid"), "");
    rmSync(workspace("go"));
    gateway.say("general", "alice", `@${ME} please probe`);
    await started();
    gateway.say("general", "alice", `@${ME} and now?`);
    await waitFor(() => sent("answer:").some((record) => record.text?.includes("and now?")), { what: "the second answer" });
    await pause(2 * MOVE_MS);
    put("go");
    await waitFor(async () => /^c1 "probe": ended/m.test(await gateway.command("children")), { what: "the child's end" });
    const childResults = model.requests.filter(isChild).flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content));
    expect(childResults).toContain("before\nafter\n");
    expect(moves()).toHaveLength(0);
  });

  it("lists a moved command that runs in later wakes and in a new page's handoff, and none after it ended", async () => {
    await setUp();
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => sent("answer: hello?").length === 1, { what: "the answer" });
    await gateway.command("wake", "--note", "look in");
    await waitFor(() => inputs().some((text) => text.includes("Note: look in")), { what: "the timed wake" });
    const listing = /\nYour commands running in the background \(1\):\n- \d+ bash, for \d+ s \(moved after \d+ s\): echo \$\$ > go\.pid; echo before; until \[ -e go \]; .*\n {2}Last output \d+ s ago\. Output: \S+\.log\n/;
    expect(inputs().find((text) => text.includes("Note: look in"))).toMatch(listing);
    expect((await gateway.run(["turn-page", "--note", "a new page"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} after the page`);
    await waitFor(() => sent("answer:").some((record) => record.text?.includes("after the page")), { what: "the answer on the new page" });
    expect(inputs().find((text) => text.startsWith("[turned the page]"))).toMatch(listing);
    put("go");
    await waitFor(() => sent("ended:").length === 1, { what: "the end" });
    await gateway.command("wake", "--note", "again");
    await waitFor(() => inputs().some((text) => text.includes("Note: again")), { what: "the second timed wake" });
    expect(inputs().find((text) => text.includes("Note: again"))).not.toContain("Your commands running in the background");
  });

  it("runs a command on when its output file cannot be made, and says so", async () => {
    // Under a file, so that no one can make the folder.
    const file = join(tmpdir(), `pots-not-a-folder-${randomUUID()}`);
    writeFileSync(file, "");
    onTestFinished(() => rmSync(file, { force: true }));
    const missing = join(file, "tmp");
    await setUp({ env: { TMPDIR: missing, TMP: missing, TEMP: missing } });
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("general", "alice", "hello?");
    // The move does not wait for the disk: it names the file, and the end says it could not be made.
    await waitFor(() => moves().length === 1, { what: "the move" });
    const log = /\nIts whole output goes to (\S+)\.\n/.exec(moves()[0]!)![1]!;
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(ends()[0]).toContain(`\nOutput:\n  before\n  after\nIts output file ${log} is incomplete: `);
    expect(ends()[0]).toMatch(/ The end gives the last of the output\.\n/);
  });

  it("runs a command on when its output file fails after it opened, and says it is incomplete", async () => {
    await setUp({ files: ["break-command-log"] });
    gateway.say("general", "alice", `@${ME} please run slow`);
    await started();
    gateway.say("general", "alice", "hello?");
    await waitFor(() => moves().length === 1, { what: "the move" });
    put("go");
    await waitFor(() => ends().length === 1, { what: "the end" });
    expect(ends()[0]).toMatch(/\n {2}before\n {2}after\nIts output file \S+ is incomplete: the test broke it\. The end gives the last of the output\.\n/);
    // A file that misses output is not called the whole of it.
    expect(ends()[0]).not.toContain("also in");
    forgetFailures();
  });
});
