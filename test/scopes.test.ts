import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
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
const leave = (file: string) => `setsid ${stay(file)} > /dev/null 2>&1 & echo left one`;
const LEAVE = leave("left.pid");
const WAIT = `setsid ${stay("outside.pid")} > /dev/null 2>&1 & ${stay("waited.pid")}`;
const move = "systemd-run --user --scope --quiet --collect --slice=app.slice";
const chrome = (prefix = "") =>
  `mkdir -p config cache; DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus" XDG_CONFIG_HOME="$PWD/config" XDG_CACHE_HOME="$PWD/cache" ${prefix}nohup google-chrome --headless=new ` +
  "--disable-gpu --disable-dev-shm-usage --no-sandbox --no-first-run --disable-background-networking " +
  '--remote-debugging-port=0 --user-data-dir="$PWD/profile" about:blank </dev/null 1>&- 2>&- & echo $! > left.pid';
/**
 * systemd expands ${…} and $$ in a command (https://github.com/systemd/systemd/blob/v258/src/basic/env-util.c#L726-L746),
 * and drops an argument that starts with $ when the rest is not a variable name (https://github.com/systemd/systemd/blob/v258/src/basic/env-util.c#L915-L951).
 */
const DOLLARS = `f=report.txt; echo "\${f%.txt} \${#f} $$ $(cat /proc/self/cgroup)" > dollars.txt`;
const OWN_AND_CHILD_OOM_SCORE = `echo "$(cat /proc/$$/oom_score_adj) $(cat /proc/self/oom_score_adj)"`;
const LEADING_DOLLAR = `$BASH -c 'echo "\${0##*/} $$ $(cat /proc/self/cgroup)"' > leading.txt`;

function script(request: FakeRequest): FakeReply {
  const last = request.messages.at(-1);
  if (last?.role !== "user") return { text: "done" };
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
const oomScoreFile = () => `/proc/${readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim()}/oom_score_adj`;
const key = () => gateway.slice.slice("app-pots-".length, -".slice".length);
const scopeOf = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8").match(/\/([^/\n]+\.scope)$/m)![1]!;

async function stopChrome(owner: TestGateway) {
  const workspace = join(owner.botDir, "workspace");
  const file = join(workspace, "left.pid");
  const browser = existsSync(file) && Number(readFileSync(file, "utf8"));
  if (browser && alive(browser) && readFileSync(`/proc/${browser}/cmdline`, "utf8").includes(`--user-data-dir=${workspace}/profile`)) {
    process.kill(browser, "SIGTERM");
    await waitFor(() => !alive(browser), { what: "the test browser to exit" });
  }
}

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

async function restartWake({ unit, systemctl }: Service) {
  systemctl("restart", unit);
  gateway.say("dm-alice", "alice", "hello again");
  await waitFor(() => wakes(model).some((wake) => wake.includes("hello again")), { what: "the first wake after restart" });
  return wakes(model).find((wake) => wake.includes("hello again"))!;
}

async function asService(use: (service: Service) => Promise<void>, command = LEAVE): Promise<void> {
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
        await potsOk("routine", "add", "leave", "--every", "1s", "--run", `[ -e left ] || { : > left; ${command}; }`);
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

  it("after a crash, stops a waited command on a pty and still lists the job that moved out of its scope", async () => {
    await setUp();
    const moved = `app-crash-${key()}.scope`;
    const launch = `${move} --unit=${moved} -- env -i ${stay("moved.pid")} >/dev/null 2>&1 & script -qec 'echo $$ > waiting.pid; exec sleep 120' /dev/null`;
    try {
      await gateway.command("routine", "add", "move", "--every", "1s", "--run", `[ -e moved.pid ] || { ${launch}; }`);
      await waitFor(() => !!pid("moved.pid") && !!pid("waiting.pid"), { what: "the moved job and its command" });
      await gateway.kill();
      for (const message of ["after crash", "after restart"]) {
        await gateway.start();
        await waitFor(() => !alive(pid("waiting.pid")), { what: "the interrupted command to stop" });
        gateway.say("dm-alice", "alice", message);
        await waitFor(() => wakes(model).at(-1)?.includes(message) === true, { what: message });
        expect(wakes(model).at(-1)).toContain(`- ${moved}: `);
        expect(alive(pid("moved.pid"))).toBe(true);
        await gateway.stop();
      }
    } finally {
      if (pid("moved.pid") && alive(pid("moved.pid"))) execFileSync("systemctl", ["--user", "stop", moved], { timeout: WAIT_MS });
    }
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

  it("lists and stops a job that left its command scope and cleared its environment, leaving a person's pots chat terminal alone", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model, terminal: true });
    const moved = `app-moved-${key()}.scope`;
    const tab = `app-terminal-${key()}.scope`;
    await asService(async (service) => {
      const chat = spawn("systemd-run", [
        "--user", "--scope", "--quiet", "--collect", `--unit=${tab}`, "--", "bash", "-c",
        'sleep 120 & echo $! > unrelated.pid; POTS_BOT=coworker "$1" "$2" chat; wait', "terminal", process.execPath, POTS,
      ], {
        cwd: join(gateway.botDir, "workspace"),
        env: { ...process.env, POTS_HOME: gateway.home, PI_CODING_AGENT_DIR: join(gateway.home, "pi") },
      });
      try {
        let output = "";
        chat.stdout.on("data", (chunk) => (output += chunk));
        await waitFor(() => output.includes("> ") && !!pid("left.pid"), { what: "the chat prompt and the moved job" });
        const job = pid("left.pid");
        const unrelated = pid("unrelated.pid");
        expect(scopeOf(job)).toBe(moved);
        expect(scopeOf(unrelated)).toBe(tab);
        const wake = await restartWake(service);
        expect(alive(job)).toBe(true);
        expect(wake).toContain(`- ${moved}: `);
        expect(wake).not.toContain(tab);
        service.systemctl("stop", service.unit);
        await waitFor(() => !alive(job), { what: "the moved job to stop" });
        expect(alive(unrelated)).toBe(true);
      } finally {
        chat.stdin.end();
        if (pid("left.pid") && alive(pid("left.pid"))) service.systemctl("stop", moved);
        if (chat.exitCode === null && !chat.signalCode) service.systemctl("stop", tab);
      }
    }, `${move} --unit=${moved} -- env -i ${stay("left.pid")} >/dev/null 2>&1 & echo moved`);
  });

  it.runIf(existsSync("/usr/bin/google-chrome"))("lists and stops Chrome with closed output in its own scope, leaving another home's Chrome running", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    const peer = new TestGateway({ model });
    const launch = chrome(`${move} -- bash -c 'exec "$@" 1>&- 2>&-' bash `);
    const started = (owner: TestGateway) => existsSync(join(owner.botDir, "workspace", "profile", "DevToolsActivePort"));
    try {
      await peer.start();
      await peer.command("routine", "add", "browser", "--every", "1s", "--run", `[ -e left.pid ] || { ${launch}; }`);
      await asService(async (service) => {
        await waitFor(() => started(peer) && started(gateway), { what: "both browsers to start" });
        const own = pid("left.pid");
        const other = Number(readFileSync(join(peer.botDir, "workspace", "left.pid"), "utf8"));
        const wake = await restartWake(service);
        expect(alive(own)).toBe(true);
        const browser = scopeOf(own);
        const foreign = scopeOf(other);
        expect(wake.split("\n").filter((line) => line.startsWith(`- ${browser}: `))).toEqual([expect.stringContaining("--headless=new")]);
        expect(wake).not.toContain(foreign);
        service.systemctl("stop", service.unit);
        await waitFor(() => !alive(own), { what: "this home's Chrome to stop" });
        expect(alive(other)).toBe(true);
      }, launch);
    } finally {
      await Promise.all([stopChrome(gateway), stopChrome(peer)]);
      await peer.dispose();
    }
  });

  it("stops a moved job in another process group when the service stops while waiting on the shell", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    const moved = `app-wait-${key()}.scope`;
    await asService(async ({ systemctl, unit }) => {
      try {
        await written("left.pid", "the job in its own process group");
        const job = pid("left.pid");
        expect(scopeOf(job)).toBe(moved);
        systemctl("stop", unit);
        await waitFor(() => !alive(job), { what: "the moved job to stop with the service" });
      } finally {
        if (pid("left.pid") && alive(pid("left.pid"))) systemctl("stop", moved);
      }
    }, `set -m; ${move} --unit=${moved} -- env -i ${stay("left.pid")} >/dev/null 2>&1 & wait`);
  });

  it.runIf(existsSync("/usr/bin/tmux"))("lists a bot's tmux server and moved job without listing a person's session on that server", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    const socket = join(gateway.home, "tmux.sock");
    const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8", timeout: WAIT_MS });
    const moved = `app-tmux-${key()}.scope`;
    try {
      await asService(async (service) => {
        await written("ready", "the bot's tmux server");
        await written("left.pid", "the moved job");
        const server = Number(tmux("display-message", "-p", "#{pid}"));
        const pane = Number(tmux("new-session", "-d", "-s", "person", "-P", "-F", "#{pane_pid}", "sleep 123"));
        const wake = await restartWake(service);
        expect(wake).toContain(`- ${scopeOf(server)}: `);
        expect(wake).toContain(`- ${moved}: `);
        if (scopeOf(pane) !== scopeOf(server)) expect(wake).not.toContain(scopeOf(pane));
        expect(wake).not.toContain("sleep 123");
        service.systemctl("stop", service.unit);
        await waitFor(() => !alive(server) && !alive(pid("left.pid")), { what: "the bot's tmux server and moved job to stop" });
      }, `tmux -f /dev/null -S "${socket}" new-session -d -s bot 'sleep 120' && echo yes >ready; ${move} --unit=${moved} -- env -i ${stay("left.pid")} >/dev/null 2>&1 & echo left`);
    } finally {
      if (pid("left.pid") && alive(pid("left.pid"))) execFileSync("systemctl", ["--user", "stop", moved], { timeout: WAIT_MS });
      try {
        tmux("kill-server");
      } catch {}
    }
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

describe.runIf(SCOPES)("what a child leaves running", () => {
  const say = (text: string) => gateway.say("dm-alice", "alice", text);
  const workspace = (file: string) => join(gateway.botDir, "workspace", file);
  const scope = (file: string) => scopeOf(pid(file));
  const mainTurns = () => agentRequests(model).filter((request) => !isChild(request)).length;
  const messages = (who: string) =>
    agentRequests(model).findLast((request) => who === "main" ? !isChild(request) : isChild(request) && request.messages[0]?.content.includes(`you are child ${who}]`))?.messages ?? [];
  const result = (who: string, prefix: string) => messages(who).find((message) => message.role === "tool" && message.content.startsWith(prefix))?.content;
  const notes = (who: string) => messages(who).filter((message) => message.role === "user" && message.content.startsWith("[your child ")).map((message) => message.content);
  const line = (who: string, unit: string) => notes(who)[0]?.split("\n").find((each) => each.startsWith(`- ${unit}: `));
  const waiting = () => gateway.query("SELECT 1 FROM pi_tasks WHERE status = 'sleeping' AND record LIKE '%bot.child-ended%'").length > 0;
  const ended = (id: string) => waitFor(async () => new RegExp(`^${id} "[^"]+": ended`, "m").test(await gateway.command("children")), { what: `${id} to end` });
  const finish = () => writeFileSync(workspace("finish"), "");
  const task = (args: Record<string, unknown>) => ({ call: { name: "task", arguments: args } });
  const start = (title: string) => task({ action: "start", title, brief: title });
  const bash = (command: string) => ({ call: { name: "bash", arguments: { command } } });
  const steps = (request: FakeRequest) => request.messages.filter((message) => message.role === "tool").length;

  async function startWorker(parent: "main" | "waiting" | "answering" | "ended", command = () => LEAVE) {
    const worker = parent === "main" ? "c1" : "c2";
    const answer = Promise.withResolvers<void>();
    const wait = () => task({ action: "wait", children: [worker] });
    model = await startFakeModel(async (request) => {
      const last = request.messages.at(-1);
      const step = steps(request);
      if (!isChild(request)) {
        if (last?.role === "user") {
          if (last.content.includes("start job")) return start(parent === "main" ? "worker" : "starter");
          if (last.content.includes("wait here")) return wait();
          if (last.content.includes("stop job")) return task({ action: "stop", child: worker });
          if (last.content.includes("send more")) return task({ action: "send", child: worker, message: "wrap up" });
          if (last.content.includes("keep another")) {
            const other = (env: string, file: string) =>
              `POTS_CHILD=c1 ${env} systemd-run --user --scope --quiet --collect --slice=${gateway.slice} -- ${stay(file)} >/dev/null 2>&1 &`;
            return bash([other("POTS_BOT=other", "bot.pid"), other('POTS_HOME="$PWD/other"', "home.pid"), leave("main.pid")].join("\n"));
          }
        }
        return { text: "done" };
      }
      if (request.messages[0]?.content.includes(`you are child ${worker}]`)) {
        if (step === 0) return bash(command());
        if (step === 1) return bash("echo $$ > waited.pid; until [ -e finish ]; do sleep 0.1; done");
        return { text: "worker done" };
      }
      if (step === 0) return start("worker");
      if (step === 1 && parent === "waiting") return wait();
      if (parent === "answering") await answer.promise;
      return { text: "starter done" };
    });
    gateway = new TestGateway({ model });
    await gateway.start();
    say("start job");
    await waitFor(() => pids("left.pid").length === 1 && pids("waited.pid").length === 1, { what: "the background process and the busy bash" });
    if (parent === "waiting") await waitFor(waiting, { what: "the starter's wait" });
    if (parent === "answering") await waitFor(() => !!result("c1", "Started c2"), { what: "the starter's final model request" });
    if (parent === "ended") await ended("c1");
    return answer.resolve;
  }

  async function nextWake() {
    say("hello again");
    await waitFor(() => !!messages("main").at(-1)?.content.includes("hello again"), { what: "the main agent's next wake" });
  }

  async function crashDuringStop() {
    gateway.crashAfterNextChildStop();
    say("stop job");
    await gateway.exited();
    expect(gateway.output.some((line) => line.message === "crash test: dying after marking the child stopped")).toBe(true);
    await gateway.start();
  }

  function expectLeft(reader: string, worker: string, state: string) {
    const seen = notes(reader);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(`[your child ${worker} "worker"`);
    expect(seen[0]).toContain(state);
    expect(seen[0]!.match(/pots-[\w-]+\.scope/g)).toEqual([scope("left.pid")]);
  }

  it.each(["main", "waiting"] as const)("returns the answer and tells the waiting parent (%s) what still runs", async (parent) => {
    await startWorker(parent);
    const [reader, worker] = parent === "main" ? ["main", "c1"] : ["c1", "c2"];
    if (parent === "main") {
      say("wait here");
      await waitFor(waiting, { what: "the main agent's wait" });
    }
    finish();
    await ended(worker);
    await waitFor(() => !!result(reader, "All of them ended"), { what: "the result of task wait" });
    expect(result(reader, "All of them ended")).toContain(`All of them ended: ${worker}.`);
    expect(result(reader, "All of them ended")).toContain("worker done");
    expectLeft(reader, worker, "ended");
  });

  it("tells the parent once after a message during bash, without waking it or listing its own command", async () => {
    await startWorker("main");
    say("keep another");
    await waitFor(() => ["main.pid", "bot.pid", "home.pid"].every((file) => pids(file).length === 1));
    say("send more");
    await waitFor(async () => (await gateway.command("children")).includes("1 message from you waits"));
    await waitFor(() => !!result("main", "Sent to c1"));
    const before = mainTurns();
    finish();
    await ended("c1");
    expect(messages("c1").at(-1)?.content).toContain("wrap up");
    await nextWake();
    expect(mainTurns()).toBe(before + 1);
    expectLeft("main", "c1", "ended");
    for (const file of ["bot.pid", "home.pid"]) expect(notes("main")[0]).not.toContain(scope(file));
  });

  it.each(["ended", "stopped"])("reaches the main agent if the starter was writing its last answer when its child %s", async (state) => {
    const reply = await startWorker("answering");
    try {
      if (state === "ended") {
        finish();
        await ended("c2");
      } else {
        say("stop job");
        await waitFor(() => !!result("main", "Stopped c2"));
      }
    } finally {
      reply();
    }
    await ended("c1");
    await nextWake();
    expectLeft("main", "c2", state);
  });

  it.each([false, true])("tells a starter in task wait about the stop once, with a crash after the mark: %s", async (crash) => {
    await startWorker("waiting");
    if (crash) await crashDuringStop();
    else say("stop job");
    await ended("c1");
    await nextWake();
    expect(result("c1", "All of them ended")).toContain("c2");
    expectLeft("c1", "c2", "stopped");
    expect(notes("main")).toEqual([]);
  });

  it("recovers a main agent's stop once and still gives the restart list", async () => {
    await startWorker("main");
    await crashDuringStop();
    expect(await gateway.command("children", "--stop", "c1")).toContain("was stopped before");
    await nextWake();
    expect(messages("main").at(-1)?.content).toContain(scope("left.pid"));
    expectLeft("main", "c1", "stopped");
  });

  it("lists what a child left running once, at its end, also when it is stopped after it ended", async () => {
    await startWorker("main");
    finish();
    await ended("c1");
    expect((await gateway.command("children", "--stop", "c1")).trim()).toBe('Stopped c1 ("worker"). Nothing comes back from it.');
    await nextWake();
    expectLeft("main", "c1", "ended");
  });

  it("stops every child that works, leaves one that ended as it was, and tells what the stopped one left running", async () => {
    await startWorker("ended");
    expect((await gateway.command("children", "--stop-all")).trim()).toBe('Stopped c2 ("worker"). Nothing comes back from it.');
    expect(await gateway.command("children")).toMatch(/^c1 "starter": ended/m);
    await nextWake();
    expectLeft("main", "c2", "stopped");
  });

  it("reports the same process once when a stop overlaps a stop of the whole tree", async () => {
    await startWorker("ended");
    const before = mainTurns();
    const hold = join(gateway.botDir, "hold-after-child-stop");
    const marks = () => gateway.output.filter((line) => line.message === "crash test: holding after the stop mark").length;
    writeFileSync(hold, "");
    const child = gateway.command("children", "--stop", "c2");
    await waitFor(() => marks() === 1);
    const tree = gateway.command("children", "--stop", "c1");
    await waitFor(() => marks() === 2);
    rmSync(hold);
    await Promise.all([child, tree]);
    await nextWake();
    expect(mainTurns()).toBe(before + 1);
    expectLeft("main", "c2", "stopped");
  });

  it("counts every process of the scope a job moved to, and names its oldest, which no longer shows the child in its environment", async () => {
    const job = ["cat > job.sh <<'EOF'", "sleep 0.3", "sleep 60 &", `exec env -i ${stay("left.pid")}`, "EOF"];
    await startWorker("main", () => [...job, `setsid systemd-run --user --scope --quiet --collect --slice=${gateway.slice} -- bash job.sh >/dev/null 2>&1 &`].join("\n"));
    finish();
    await ended("c1");
    await nextWake();
    expect(notes("main")).toHaveLength(1);
    expect(line("main", scope("left.pid"))).toContain(`: 2 processes; the oldest: ${process.execPath} -e require('fs').appendFileSync('left.pid'`);
  });

  it("says that Pots could not check, when the query of what a child left fails", async () => {
    const bin = mkdtempSync(join(tmpdir(), "pots-bin-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const real = execFileSync("bash", ["-c", "command -v systemctl"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "systemctl"), `#!/bin/bash\nfor a; do [ "$a" = "*.scope" ] && { echo "Failed to connect to bus" >&2; exit 1; }; done\nexec ${real} "$@"\n`);
    chmodSync(join(bin, "systemctl"), 0o755);
    model = await startFakeModel((request) => {
      if (isChild(request)) return steps(request) === 0 ? bash(LEAVE) : { text: "worker done" };
      return request.messages.at(-1)?.content.includes("start job") ? start("worker") : { text: "done" };
    });
    gateway = new TestGateway({ model, env: { PATH: `${bin}:${process.env.PATH}` } });
    await gateway.start();
    say("start job");
    await ended("c1");
    await nextWake();
    expect(notes("main")).toEqual([expect.stringMatching(/^\[your child c1 "worker" ended\]\nPots could not check what its commands left running: .+/)]);
  });

  it("lists no job of another Pots home that differs only by HOME, though it has the same bot and child", async () => {
    const user = mkdtempSync(join(tmpdir(), "pots-user-"));
    const job = () => [LEAVE, `mkdir -p other; HOME="$PWD/other" systemd-run --user --scope --quiet --collect --slice=${gateway.slice} -- ${stay("other.pid")} >/dev/null 2>&1 &`].join("\n");
    model = await startFakeModel((request) => {
      if (isChild(request)) return steps(request) === 0 ? bash(job()) : { text: "worker done" };
      return request.messages.at(-1)?.content.includes("start job") ? start("worker") : { text: "done" };
    });
    gateway = new TestGateway({ model, env: { POTS_HOME: undefined, HOME: user } });
    symlinkSync(gateway.home, join(user, ".pots"));
    onTestFinished(() => {
      const slice = `app-pots-${createHash("sha256").update(join(user, ".pots")).digest("hex").slice(0, 8)}.slice`;
      execFileSync("systemctl", ["--user", "stop", slice], { stdio: "ignore", timeout: WAIT_MS });
      rmSync(user, { recursive: true, force: true });
    });
    await gateway.start();
    say("start job");
    await waitFor(() => pids("other.pid").length === 1, { what: "the job of the other home" });
    await ended("c1");
    await nextWake();
    expect(notes("main")).toHaveLength(1);
    expect(line("main", scope("left.pid"))).toContain("1 process; the oldest: ");
    expect(notes("main")[0]).not.toContain(scope("other.pid"));
  });

  it("tells a working child that stopped its child what the children below that one left running", async () => {
    model = await startFakeModel((request) => {
      const step = steps(request);
      const brief = request.messages[0]?.content ?? "";
      if (!isChild(request)) return request.messages.at(-1)?.content.includes("start job") ? start("top") : { text: "done" };
      if (brief.includes("you are child c1]")) return [start("middle"), bash("until [ -e finish ]; do sleep 0.1; done"), task({ action: "stop", child: "c2" })][step] ?? { text: "top done" };
      if (brief.includes("you are child c2]")) return [start("worker"), task({ action: "wait", children: ["c3"] })][step] ?? { text: "middle done" };
      return [bash(LEAVE), bash("echo $$ > waited.pid; until [ -e never ]; do sleep 0.1; done")][step] ?? { text: "worker done" };
    });
    gateway = new TestGateway({ model });
    await gateway.start();
    say("start job");
    await waitFor(() => pids("left.pid").length === 1 && pids("waited.pid").length === 1, { what: "the grandchild's background process and busy bash" });
    finish();
    await ended("c1");
    await nextWake();
    expect(result("c1", "Stopped c2")).toContain("and the children it started: c3");
    expectLeft("c1", "c3", "stopped");
    expect(notes("main")).toEqual([]);
  });

  it.runIf(existsSync("/usr/bin/google-chrome"))("tells the main agent where Chrome runs after the starter ends and the main agent stops its child", async () => {
    try {
      await startWorker("ended", chrome);
      await waitFor(() => existsSync(workspace("profile/DevToolsActivePort")), { what: "Chrome to start" });
      say("stop job");
      await waitFor(() => !!result("main", "Stopped c2"), { what: "task stop to return" });
      await waitFor(() => !alive(pid("waited.pid")), { what: "the busy bash to stop" });
      const command = readFileSync(`/proc/${pid("left.pid")}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      expect(notes("main")).toHaveLength(1);
      expect(notes("main")[0]).toContain("[your child c2 ");
      expect(line("main", scope("left.pid"))).toContain(`; the oldest: ${command.slice(0, 60)}`);
    } finally {
      await stopChrome(gateway);
    }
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
