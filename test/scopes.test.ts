import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel, wakes } from "./support/fake-model.ts";
import { pause, TestGateway, waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));

function scopesWork(): boolean {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", "true"], { stdio: "ignore", timeout: WAIT_MS });
    return true;
  } catch {
    return false;
  }
}
const SCOPES = scopesWork();

/** systemd-run has --expand-environment= since systemd 254 (https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html#--expand-environment=BOOL). */
function expansionWorks(): boolean {
  if (!SCOPES) return false;
  try {
    const out = execFileSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--expand-environment=yes", "--", "echo", "${HOME}"], { encoding: "utf8", timeout: WAIT_MS });
    return out.trim() === process.env.HOME;
  } catch {
    return false;
  }
}
const EXPANSION = expansionWorks();

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled/i.test(String(line.message)))).toEqual([]);
});

const node = `"${process.execPath}"`;
const stay = (file: string) => `${node} -e "require('fs').appendFileSync('${file}', process.pid + '\\n'); setTimeout(() => {}, 60000)"`;
const LEAVE = `setsid ${stay("left.pid")} > /dev/null 2>&1 & echo left one`;
const WAIT = `setsid ${stay("outside.pid")} > /dev/null 2>&1 & ${stay("waited.pid")}`;
/**
 * systemd expands ${…} and $$ in a command (https://github.com/systemd/systemd/blob/v258/src/basic/env-util.c#L726-L746),
 * and drops an argument that starts with $ when the rest is not a variable name (https://github.com/systemd/systemd/blob/v258/src/basic/env-util.c#L915-L951).
 */
const DOLLARS = `f=report.txt; echo "\${f%.txt} \${#f} $$ $(cat /proc/self/cgroup)" > dollars.txt`;
const OWN_AND_CHILD_OOM_SCORE = `echo "$(cat /proc/$$/oom_score_adj) $(cat /proc/self/oom_score_adj)"`;
const LEADING_DOLLAR = `$BASH -c 'echo "\${0##*/} $$ $(cat /proc/self/cgroup)"' > leading.txt`;

const KEEP = `setsid ${stay("kept.pid")} > /dev/null 2>&1 & echo kept one`;

function script(request: FakeRequest): FakeReply {
  const last = request.messages.at(-1);
  if (isChild(request)) {
    const brief = request.messages[0]!.content;
    const ran = request.messages.filter((message) => message.role === "tool").length;
    if (brief.includes("start a grandchild")) {
      if (ran > 0) return { text: "started it" };
      return { call: { name: "task", arguments: { action: "start", title: "grandchild", brief: brief.includes("ends on go") ? "keep one running, then end on go" : "keep one running, then wait" } } };
    }
    if (ran === 0) return { call: { name: "bash", arguments: { command: KEEP } } };
    if (ran === 1 && brief.includes("then wait")) return { call: { name: "bash", arguments: { command: stay("waited.pid") } } };
    if (ran === 1 && brief.includes("end on go")) return { call: { name: "bash", arguments: { command: "while [ ! -e go ]; do sleep 0.1; done" } } };
    return { text: "kept one" };
  }
  if (last?.role !== "user") return { text: "done" };
  if (last.content.includes("start a keeper")) return { call: { name: "task", arguments: { action: "start", title: "keeper", brief: "keep one running" } } };
  if (last.content.includes("start a waiter")) return { call: { name: "task", arguments: { action: "start", title: "waiter", brief: "keep one running, then wait" } } };
  if (last.content.includes("stop the waiter")) return { call: { name: "task", arguments: { action: "stop", child: "c1" } } };
  if (last.content.includes("grandchild that waits")) return { call: { name: "task", arguments: { action: "start", title: "starter", brief: "start a grandchild that waits" } } };
  if (last.content.includes("grandchild that ends")) return { call: { name: "task", arguments: { action: "start", title: "starter", brief: "start a grandchild that ends on go" } } };
  if (last.content.includes("stop the grandchild")) return { call: { name: "task", arguments: { action: "stop", child: "c2" } } };
  if (last.content.includes("keep yours")) return { call: { name: "bash", arguments: { command: `setsid ${stay("main.pid")} > /dev/null 2>&1 & echo kept mine` } } };
  if (last.content.includes("leave one running")) return { call: { name: "bash", arguments: { command: LEAVE } } };
  if (last.content.includes("wait long")) return { call: { name: "bash", arguments: { command: WAIT } } };
  if (last.content.includes("where are you")) return { call: { name: "bash", arguments: { command: "cat /proc/self/cgroup > where.txt" } } };
  if (last.content.includes("score in bash")) return { call: { name: "bash", arguments: { command: `${OWN_AND_CHILD_OOM_SCORE} > bash.txt` } } };
  if (last.content.includes("score on screen")) return { call: { name: "screen", arguments: { command: `${OWN_AND_CHILD_OOM_SCORE} > screen.txt` } } };
  if (last.content.includes("say your score")) return { call: { name: "bash", arguments: { command: OWN_AND_CHILD_OOM_SCORE } } };
  if (last.content.includes("dollars")) return { call: { name: "bash", arguments: { command: DOLLARS } } };
  return { text: "done" };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pids = (file: string) =>
  existsSync(join(gateway.botDir, "workspace", file)) ? readFileSync(join(gateway.botDir, "workspace", file), "utf8").split("\n").filter(Boolean).map(Number) : [];
const pid = (file: string) => pids(file)[0]!;
const mainRequests = () => agentRequests(model).filter((request) => !isChild(request));
const toldMain = () => [...new Set(mainRequests().flatMap((request) => request.messages.filter((message) => message.role === "user" && message.content.startsWith("[your child ")).map((message) => message.content)))];
const keptNote = (child: string, how: string) =>
  new RegExp(
    `^\\[your child ${child} ${how}\\]\\nCommands it ran left these running, each in its systemd scope:\\n- pots-${key()}-coworker-\\d+-[0-9a-z]+\\.scope: started .+, 1 process; the oldest: .*node.* -e .*kept\\.pid.*\\nThey run until they end or you stop them \\(systemctl --user stop <scope>\\)\\.$`,
  );
const oomScoreFile = () => `/proc/${readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim()}/oom_score_adj`;
const key = () => gateway.slice.slice("app-pots-".length, -".slice".length);

/** The shell empties a file it opens with `>` before the command writes (https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html#tag_19_07_02). */
async function written(file: string, what: string): Promise<string> {
  let text = "";
  await waitFor(
    () => {
      const path = join(gateway.botDir, "workspace", file);
      text = existsSync(path) ? readFileSync(path, "utf8") : "";
      return text.endsWith("\n");
    },
    { what },
  );
  return text;
}

async function setUp(env?: Record<string, string | undefined>): Promise<void> {
  model = await startFakeModel(script);
  gateway = new TestGateway({ model, ...(env ? { env } : {}) });
  await gateway.start();
}

async function leaveAndWait(): Promise<void> {
  gateway.say("dm-alice", "alice", "leave one running");
  await waitFor(() => pids("left.pid").length === 1, { what: "the process the command leaves" });
  await waitFor(() => wakes(model).length === 1 && agentRequests(model).at(-1)?.messages.at(-1)?.role === "tool", { what: "the command to return" });
  gateway.say("dm-alice", "alice", "wait long");
  await waitFor(() => pids("waited.pid").length === 1 && pids("outside.pid").length === 1, { what: "the command that runs on" });
}

interface Service {
  readonly unit: string;
  readonly systemctl: (...args: string[]) => string;
  readonly potsOk: (...args: string[]) => Promise<void>;
}

async function asService(use: (service: Service) => Promise<void>): Promise<void> {
  const unit = `pots-test-${randomUUID().slice(0, 8)}.service`;
  const systemctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 60_000 });
  const env = Object.entries({ ...process.env, POTS_HOME: gateway.home, PI_CODING_AGENT_DIR: join(gateway.home, "pi"), NO_COLOR: "1" }).flatMap(([name, value]) =>
    value === undefined || /^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID|_)$/.test(name) || /\n/.test(value) ? [] : [`--setenv=${name}=${value}`],
  );
  execFileSync("systemd-run", ["--user", "--quiet", "--collect", `--unit=${unit}`, "-p", "UnsetEnvironment=DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS", ...env, process.execPath, POTS, "start"], { timeout: WAIT_MS });
  try {
    const potsOk = async (...args: string[]) => {
      const result = await gateway.run(args);
      if (result.status !== 0) throw new Error(result.stderr);
    };
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      try {
        await potsOk("routine", "add", "leave", "--every", "1s", "--run", `[ -e left ] || { : > left; ${LEAVE}; }`);
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await pause(200);
      }
    }
    await use({ unit, systemctl, potsOk });
  } finally {
    try {
      execFileSync("systemctl", ["--user", "stop", unit], { stdio: "ignore", timeout: 60_000 });
    } catch {
    }
  }
}

describe.runIf(SCOPES)("commands in systemd scopes", { timeout: 60_000 }, () => {
  it("runs each command in a scope of its own, a routine's too, and tells the bot", async () => {
    await setUp();
    const scope = new RegExp(`/app-pots\\.slice/${gateway.slice.replaceAll(".", "\\.")}/pots-${key()}-coworker-\\d+-[0-9a-z]+\\.scope$`, "m");
    gateway.say("dm-alice", "alice", "where are you");
    expect(await written("where.txt", "the command")).toMatch(scope);
    const routine = await gateway.run(["routine", "add", "where", "--every", "1s", "--run", "cat /proc/self/cgroup > routine.txt"]);
    expect(routine.status).toBe(0);
    expect(await written("routine.txt", "the routine's command")).toMatch(scope);
    expect((await gateway.run(["routine", "remove", "where"])).status).toBe(0);
    expect(agentRequests(model)[0]!.system).toContain(
      `- Each command you run with bash or screen, and each command of your routines, runs in a systemd scope of its own, pots-${key()}-coworker-<process ID>-<id>.scope, in ${gateway.slice}.`,
    );
  });

  it.runIf(EXPANSION)("runs the command as written where systemd-run expands variables in it, as systemd 258 and later do", async () => {
    // systemd 258 expands variables in a scope's command by default (https://github.com/systemd/systemd/blob/v258/NEWS#L34-L37).
    const bin = mkdtempSync(join(tmpdir(), "pots-systemd-run-"));
    try {
      const real = execFileSync("sh", ["-c", "command -v systemd-run"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\nexec '${real}' --expand-environment=yes "$@"\n`);
      chmodSync(join(bin, "systemd-run"), 0o755);
      await setUp({ PATH: `${bin}:${process.env.PATH}` });
      const scope = new RegExp(`/app-pots\\.slice/${gateway.slice.replaceAll(".", "\\.")}/pots-${key()}-coworker-\\d+-[0-9a-z]+\\.scope$`, "m");
      gateway.say("dm-alice", "alice", "dollars");
      const dollars = await written("dollars.txt", "the command");
      expect(dollars).toMatch(/^report 10 \d+ /);
      expect(dollars).toMatch(scope);
      const routine = await gateway.run(["routine", "add", "leading", "--every", "1s", "--run", LEADING_DOLLAR]);
      expect(routine.status).toBe(0);
      const leading = await written("leading.txt", "the routine's command");
      expect(leading).toMatch(/^bash \d+ /);
      expect(leading).toMatch(scope);
      expect((await gateway.run(["routine", "remove", "leading"])).status).toBe(0);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("has the kernel stop each command, and what it starts, before the gateway when memory runs out", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    const file = join(gateway.botDir, "bot.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), screen: { DISPLAY: ":4243" } }));
    await gateway.start();
    const score = Number(readFileSync(oomScoreFile(), "utf8")) + 200;
    gateway.say("dm-alice", "alice", "score in bash");
    expect(await written("bash.txt", "the bash command")).toBe(`${score} ${score}\n`);
    gateway.say("dm-alice", "alice", "score on screen");
    expect(await written("screen.txt", "the screen command")).toBe(`${score} ${score}\n`);
    expect((await gateway.run(["routine", "add", "score", "--every", "1s", "--run", `${OWN_AND_CHILD_OOM_SCORE} > routine.txt`])).status).toBe(0);
    expect(await written("routine.txt", "the routine's command")).toBe(`${score} ${score}\n`);
    expect((await gateway.run(["routine", "remove", "score"])).status).toBe(0);
  });

  it("runs a command as before, and says nothing, where its oom_score_adj cannot be raised", async () => {
    await setUp();
    writeFileSync(oomScoreFile(), "1000");
    gateway.say("dm-alice", "alice", "say your score");
    await waitFor(() => agentRequests(model).at(-1)?.messages.at(-1)?.role === "tool", { what: "the command to return" });
    expect(agentRequests(model).at(-1)!.messages.at(-1)!.content).toBe("1000 1000\n");
  });

  it("after a crash, stops the commands it waited on, and the next wake tells what commands left running", async () => {
    await setUp();
    await leaveAndWait();
    await gateway.kill();
    expect([pid("left.pid"), pid("waited.pid"), pid("outside.pid")].every(alive)).toBe(true);
    await gateway.start();
    await waitFor(() => !alive(pid("waited.pid")) && !alive(pid("outside.pid")), { what: "the command Pots waited on to stop, with what it started" });
    await pause(500);
    expect(alive(pid("left.pid"))).toBe(true);
    const before = wakes(model).length;
    gateway.say("dm-alice", "alice", "hello again");
    await waitFor(() => wakes(model).length > before, { what: "the next wake" });
    const wake = wakes(model).at(-1)!;
    expect(wake).toMatch(
      new RegExp(
        `\\n\\nWhen Pots started at .+, commands you ran before it stopped had left these running, each in its systemd scope:\\n- pots-${key()}-coworker-\\d+-[0-9a-z]+\\.scope: started .+, 1 process; the oldest: .*node.* -e .*left\\.pid.*\\nThey run until they end or you stop them \\(systemctl --user stop <scope>\\)\\.`,
      ),
    );
    gateway.say("dm-alice", "alice", "and again");
    await waitFor(() => wakes(model).length > before + 1, { what: "the wake after" });
    expect(wakes(model).at(-1)).not.toContain("left these running");
  });

  it("a stop ends the commands it waits on with what they started, and keeps what commands left running", async () => {
    await setUp();
    await leaveAndWait();
    await gateway.stop();
    await waitFor(() => !alive(pid("waited.pid")) && !alive(pid("outside.pid")), { what: "the command Pots waited on to stop, with what it started" });
    await pause(500);
    expect(alive(pid("left.pid"))).toBe(true);
    await gateway.start();
    const before = wakes(model).length;
    gateway.say("dm-alice", "alice", "hello again");
    await waitFor(() => wakes(model).length > before, { what: "the next wake" });
    expect(wakes(model).at(-1)).toContain("commands you ran before it stopped had left these running");
  });

  it("a stop of a child tells the agent that started it what the child's commands left running", async () => {
    await setUp();
    gateway.say("dm-alice", "alice", "keep yours");
    await waitFor(() => pids("main.pid").length === 1, { what: "the process the main agent's command leaves" });
    gateway.say("dm-alice", "alice", "start a waiter");
    await waitFor(() => pids("kept.pid").length === 1 && pids("waited.pid").length === 1, { what: "the child's commands" });
    gateway.say("dm-alice", "alice", "stop the waiter");
    await waitFor(() => toldMain().length > 0, { what: "the note to the main agent" });
    expect(toldMain()).toHaveLength(1);
    expect(toldMain()[0]).toMatch(keptNote('c1 "waiter"', "was stopped"));
    expect(alive(pid("kept.pid"))).toBe(true);
    expect(alive(pid("waited.pid"))).toBe(false);
    expect(alive(pid("main.pid"))).toBe(true);
  });

  it("a child's end tells the agent that started it what the child's commands left running, and wakes no one", async () => {
    await setUp();
    gateway.say("dm-alice", "alice", "keep yours");
    await waitFor(() => pids("main.pid").length === 1, { what: "the process the main agent's command leaves" });
    gateway.say("dm-alice", "alice", "start a keeper");
    await waitFor(async () => pids("kept.pid").length === 1 && /^c1 "keeper": ended/m.test(await gateway.command("children")), { what: "the child to end" });
    await pause(500);
    const before = mainRequests().length;
    await pause(1_000);
    expect(mainRequests()).toHaveLength(before);
    gateway.say("dm-alice", "alice", "hello again");
    await waitFor(() => mainRequests().length > before, { what: "the next wake" });
    expect(toldMain()).toHaveLength(1);
    expect(toldMain()[0]).toMatch(keptNote('c1 "keeper"', "ended"));
  });

  it("a stop of a child whose starter no longer works tells the main agent what the child's commands left running", async () => {
    await setUp();
    gateway.say("dm-alice", "alice", "grandchild that waits");
    await waitFor(async () => pids("kept.pid").length === 1 && pids("waited.pid").length === 1 && /^c1 "starter": ended/m.test(await gateway.command("children")), {
      what: "the grandchild's commands, and its starter's end",
    });
    gateway.say("dm-alice", "alice", "stop the grandchild");
    await waitFor(() => toldMain().length > 0, { what: "the note to the main agent" });
    expect(toldMain()).toHaveLength(1);
    expect(toldMain()[0]).toMatch(keptNote('c2 "grandchild"', "was stopped; your child c1 started it and no longer works"));
    expect(alive(pid("kept.pid"))).toBe(true);
    expect(alive(pid("waited.pid"))).toBe(false);
  });

  it("a child's end after its starter's end tells the main agent what the child's commands left running", async () => {
    await setUp();
    gateway.say("dm-alice", "alice", "grandchild that ends");
    await waitFor(async () => pids("kept.pid").length === 1 && /^c1 "starter": ended/m.test(await gateway.command("children")), { what: "the grandchild's command, and its starter's end" });
    writeFileSync(join(gateway.botDir, "workspace", "go"), "");
    await waitFor(async () => /^c2 "grandchild": ended/m.test(await gateway.command("children")), { what: "the grandchild to end" });
    const before = mainRequests().length;
    gateway.say("dm-alice", "alice", "hello again");
    await waitFor(() => mainRequests().length > before, { what: "the next wake" });
    expect(toldMain()).toHaveLength(1);
    expect(toldMain()[0]).toMatch(keptNote('c2 "grandchild"', "ended; your child c1 started it and no longer works"));
  });

  it("as a systemd service: a restart keeps what commands left running, a stop on purpose ends it", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    await asService(async ({ unit, systemctl, potsOk }) => {
      await potsOk("routine", "add", "wait", "--every", "1s", "--run", `[ -e waited ] || { : > waited; ${WAIT}; }`);
      await waitFor(() => pids("left.pid").length === 1 && pids("waited.pid").length === 1 && pids("outside.pid").length === 1, { what: "the commands" });

      systemctl("restart", unit);
      await waitFor(() => !alive(pid("waited.pid")) && !alive(pid("outside.pid")), { what: "the command Pots waited on to stop, with what it started" });
      await pause(500);
      expect(alive(pid("left.pid"))).toBe(true);

      const runs = () => gateway.query<{ n: number }>("SELECT count(*) AS n FROM bot_routine_runs WHERE routine = 'leave'")[0]!.n;
      const after = runs();
      await waitFor(() => runs() > after, { what: "a run of the restarted gateway" });

      systemctl("stop", unit);
      await waitFor(() => !alive(pid("left.pid")), { what: "what the command left to stop with the service" });
    });
  });

  it("as a systemd service: a stop on purpose ends what commands left running also while a login refresh is stuck", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    const login = gateway.refreshLoginAtStart("stuck");
    await asService(async ({ unit, systemctl }) => {
      await waitFor(() => login.started() && pids("left.pid").length === 1, { what: "the refresh and the command" });
      systemctl("stop", unit);
      await waitFor(() => !alive(pid("left.pid")), { what: "what the command left to stop with the service" });
      expect(existsSync(join(gateway.home, "gateway.pid"))).toBe(false);
    });
  });
});

describe.runIf(process.platform === "linux")("commands without a systemd user manager", { timeout: 60_000 }, () => {
  it("run as they did before scopes", async () => {
    // Without DBUS_SESSION_BUS_ADDRESS and XDG_RUNTIME_DIR, sd-bus cannot connect to the user bus (https://github.com/systemd/systemd/blob/v258/src/libsystemd/sd-bus/sd-bus.c#L1373-L1381).
    await setUp({ XDG_RUNTIME_DIR: undefined, DBUS_SESSION_BUS_ADDRESS: undefined });
    gateway.say("dm-alice", "alice", "where are you");
    expect(await written("where.txt", "the command")).toBe(readFileSync("/proc/self/cgroup", "utf8"));
    expect(agentRequests(model)[0]!.system).not.toContain("systemd scope");
    await gateway.stop();
    await gateway.start();
    const before = wakes(model).length;
    gateway.say("dm-alice", "alice", "hello again");
    await waitFor(() => wakes(model).length > before, { what: "the next wake" });
    expect(wakes(model).at(-1)).not.toContain("left these running");
  });
});
