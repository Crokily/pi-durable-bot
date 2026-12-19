import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { OutputBuffer } from "@earendil-works/chord/output";
import { ROOT_CONVERSATION_ID, type TaskId, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import { describe, expect, it } from "vitest";

// The parts of moving the main agent's commands to the background, on their own: the move against a command that ends
// while the move is kept, pi-durable's field that gives a command's process, and the texts. background.test.ts shows the
// same from outside, with a real gateway.

// The 10 s before a move are 0.2 s here. Read when the modules load, so they are loaded after this.
process.env.POTS_TEST_TIME_SCALE = "0.02";
const background = await import("../src/agent/background.ts");
const { BackgroundCommands, commandPid, stopHint } = background;
const { renderCommandEnded, renderHandoff } = await import("../src/bot/prompt.ts");
type CommandRecord = import("../src/agent/background.ts").CommandRecord;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const STATUS = { used: 12_000, window: 128_000, compactAt: 100_000 };

/** A bash call of the main agent, with the document of moved commands in memory; its moves wait for `gate`. */
function setUp(
  gate: Promise<void> = Promise.resolve(),
  abort = new AbortController(),
  hostGate: () => Promise<void> = async () => {},
  more: { failMoves?: number; onEnded?: (task: string, record: CommandRecord | undefined) => void; breakLog?: () => boolean } = {},
) {
  const state: { commands: Record<string, CommandRecord> } = { commands: {} };
  const tx = { doc: async () => state };
  const ended: string[] = [];
  let failMoves = more.failMoves ?? 0;
  const background = new BackgroundCommands({
    ...(more.breakLog ? { breakLog: more.breakLog } : {}),
    outputs: new Map(),
    commit: async (change) => {
      await hostGate();
      return change(tx as never);
    },
    places: () => ["test:#general"],
    ended: (task) => {
      ended.push(task);
      more.onEnded?.(task, state.commands[task]);
    },
    screenFree: () => {},
    log: () => {},
  });
  const env = new NodeExecutionEnv({ cwd: process.cwd() });
  const output = new OutputBuffer({ maxBytes: 50 * 1024, maxLines: 2_000, retain: "tail" });
  const api = {
    taskId: 41 as TaskId,
    conversationId: ROOT_CONVERSATION_ID,
    callId: "call",
    env,
    outputWindow: undefined,
    output: (chunk: string) => void output.push(chunk),
    retainedOutput: () => ({ text: output.snapshot().text, truncated: false }),
    diagnostic: () => {},
    commit: async (change: (tx: never) => unknown) => {
      await gate;
      if (failMoves > 0) {
        failMoves--;
        throw new Error("the database is busy");
      }
      return change(tx as never);
    },
  } as unknown as ToolExecutionApi;
  const call = withAbortSignal(abort.signal, BACKGROUND_CONTEXT);
  const run = (command: string) => background.run("bash", { command }, api, call, (inner) => createBashTool().execute({ command }, inner, call)) as Promise<ToolExecutionResult>;
  return { background, state, ended, run };
}

const textOf = (result: ToolExecutionResult) => (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");

describe("moving a command to the background", { timeout: 20_000 }, () => {
  it("returns the move of a command that ends while the move is kept, and keeps its end and tells it at once", async () => {
    let release!: () => void;
    const { background, state, ended, run } = setUp(new Promise((resolve) => (release = resolve)));
    background.setWaiting(true);
    const result = run("echo before; sleep 0.6; echo after");
    // The move starts after 0.2 s and waits for its commit; the command ends meanwhile.
    await pause(1_500);
    expect(ended).toEqual([]);
    release();
    const moved = await result;
    expect(textOf(moved)).toMatch(/^Still running, not finished: a message from a person came for you, so this command moved to the background after 0 s\./);
    expect(moved.isError).toBeUndefined();
    expect(moved.structuredOutput).toMatchObject({ truncated: false, exitCode: 0 });
    await pause(200);
    expect(ended).toEqual(["41"]);
    const record = state.commands["41"]!;
    expect(record).toMatchObject({ task: "41", tool: "bash", places: ["test:#general"], outcome: { exitCode: 0, tail: "before\nafter\n", truncated: false } });
    expect(readFileSync(record.log!, "utf8")).toBe("before\nafter\n");
    expect(background.running()).toEqual([]);
  });

  it("moves nothing when the person stops waiting before the 10 s", async () => {
    const { background, state, ended, run } = setUp();
    background.setWaiting(true);
    const result = run("sleep 0.5; echo done");
    await pause(50);
    background.setWaiting(false);
    const done = await result;
    expect(done.structuredOutput).toMatchObject({ output: "done\n", exitCode: 0 });
    expect(done.structuredOutput).not.toHaveProperty("fullOutputPath");
    expect(state.commands).toEqual({});
    expect(ended).toEqual([]);
  });

  it("lists a moved command while it runs, with when its output last came", async () => {
    const { background, state, run } = setUp();
    background.setWaiting(true);
    const moved = await run("echo started; sleep 1; echo over");
    expect(textOf(moved)).toContain("\nOutput so far:\nstarted\nIts whole output goes to ");
    const [running] = background.running();
    expect(running).toMatchObject({ task: "41", tool: "bash", command: "echo started; sleep 1; echo over" });
    expect(running!.lastOutput).toBeTypeOf("number");
    // Made just after the move, which does not wait for the disk.
    for (let tries = 0; tries < 50 && !existsSync(running!.log!); tries++) await pause(20);
    expect(existsSync(running!.log!)).toBe(true);
    await pause(1_500);
    expect(background.running()).toEqual([]);
    expect(state.commands["41"]!.outcome).toMatchObject({ exitCode: 0, tail: "started\nover\n" });
  });
});

describe("moving a command, against a stop and an abort", { timeout: 30_000 }, () => {
  // On Windows, Git Bash's process IDs are not Windows', so whether it runs is not known there.
  const alive = (pid: number) => {
    if (process.platform === "win32") return undefined;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Git Bash takes a Windows path with forward slashes.
  const sh = (path: string) => path.replaceAll("\\", "/");
  const pidOf = async (file: string) => {
    for (let tries = 0; tries < 100 && !(existsSync(file) && readFileSync(file, "utf8").trim() !== ""); tries++) await pause(20);
    return Number(readFileSync(file, "utf8"));
  };

  it("moves nothing when the bot stops while a move is kept; the stop ends the command with the call", async () => {
    let release!: () => void;
    const abort = new AbortController();
    const { background, state, run } = setUp(new Promise((resolve) => (release = resolve)), abort);
    const file = join(mkdtempSync(join(tmpdir(), "pots-bg-")), "pid");
    background.setWaiting(true);
    const result = run(`echo $$ > ${sh(file)}; sleep 30`);
    const pid = await pidOf(file);
    // The move waits for its commit; the stop begins meanwhile, then the commit lands, and the stop waits for it.
    await pause(400);
    const closed = background.close();
    await pause(200);
    release();
    await closed;
    expect(state.commands).toEqual({});
    // Then pi-durable aborts the call, as the harness does when it closes, and the command ends with it.
    abort.abort();
    await expect(result).rejects.toBeDefined();
    await pause(200);
    expect(alive(pid)).not.toBe(true);
  });

  it("moves nothing when the call is aborted while its move is kept; the command ends with the call", async () => {
    let release!: () => void;
    const abort = new AbortController();
    const { background, state, ended, run } = setUp(
      new Promise((resolve) => (release = resolve)),
      abort,
    );
    const dir = mkdtempSync(join(tmpdir(), "pots-bg-"));
    background.setWaiting(true);
    const result = run(`echo $$ > ${sh(join(dir, "pid"))}; sleep 2; touch ${sh(join(dir, "did"))}`);
    await pidOf(join(dir, "pid"));
    await pause(400);
    abort.abort();
    await pause(100);
    release();
    await expect(result).rejects.toBeDefined();
    await pause(2_500);
    expect(existsSync(join(dir, "did"))).toBe(false);
    expect(state.commands).toEqual({});
    expect(ended).toEqual([]);
  });

  it("stops a moved command before it marks it stopped, so a crash in between leaves no false stop", async () => {
    let release!: () => void;
    let gated = false;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { background, state, run } = setUp(undefined, undefined, () => (gated ? held : Promise.resolve()));
    const file = join(mkdtempSync(join(tmpdir(), "pots-bg-")), "pid");
    background.setWaiting(true);
    await run(`echo $$ > ${sh(file)}; sleep 30`);
    const pid = await pidOf(file);
    gated = true;
    const closed = background.close();
    // Its record is not written yet, and the command has ended already.
    await pause(500);
    expect(state.commands["41"]).not.toHaveProperty("stoppedByPots");
    expect(alive(pid)).not.toBe(true);
    release();
    await closed;
    expect(state.commands["41"]!.stoppedByPots).toBeTypeOf("number");
  });

  it("keeps a moved command's end when keeping it failed once, and tells it", async () => {
    let fail = false;
    const { background, state, ended, run } = setUp(undefined, undefined, async () => {
      if (!fail) return;
      fail = false;
      throw new Error("the database is busy");
    });
    background.setWaiting(true);
    await run("echo before; sleep 0.5; echo after");
    fail = true;
    await pause(1_500);
    expect(state.commands["41"]!.outcome).toMatchObject({ exitCode: 0, tail: "before\nafter\n" });
    expect(ended).toEqual(["41"]);
  });

  it("shows the end of one long line in the move, and the move itself", async () => {
    const { background, run } = setUp();
    background.setWaiting(true);
    const moved = await run("printf '%60000s' | tr ' ' x; echo; sleep 1");
    const text = textOf(moved);
    expect(text).toMatch(/^Still running, not finished: .*\(background command 41\)\.\nOutput so far \(its end\):\n…x+\nIts whole output goes to /);
    expect(Buffer.byteLength(text)).toBeLessThan(6_000);
    await background.close();
  });

  it("names pi's spill file, with the whole output, once a moved command's output passes pi's limits", async () => {
    const { background, state, run } = setUp();
    background.setWaiting(true);
    const moved = await run("echo start; sleep 0.5; head -c 200000 /dev/zero | tr '\\0' y | fold -w 99; echo last");
    const own = /^Its whole output goes to (\S+)\.$/m.exec(textOf(moved))![1]!;
    await pause(1_500);
    const record = state.commands["41"]!;
    expect(record.outcome).toMatchObject({ exitCode: 0, truncated: true });
    expect(record.log).not.toBe(own);
    const whole = readFileSync(record.log!, "utf8");
    expect(whole.startsWith("start\n")).toBe(true);
    expect(whole.endsWith("last\n")).toBe(true);
    expect(whole.length).toBeGreaterThan(200_000);
    // Pots' own file has what came before pi's spill began, then where the whole output is.
    const mine = readFileSync(own, "utf8");
    expect(mine.startsWith("start\n")).toBe(true);
    expect(mine.endsWith(`\n[The whole output, from its start, goes on in ${record.log}.]\n`)).toBe(true);
  });

  it("starts a new base of its document once no command is left, so the output it held goes", () => {
    const { BackgroundCommandsDoc } = background;
    expect(BackgroundCommandsDoc.definition.checkpointWhen({ commands: {} }, [], { deltasSinceBase: 3 })).toBe(true);
    expect(BackgroundCommandsDoc.definition.checkpointWhen({ commands: { 41: {} as CommandRecord } }, [], { deltasSinceBase: 3 })).toBe(false);
  });
});

describe("moving a command, against the disk, the database and a stop that takes long", { timeout: 30_000 }, () => {
  const alive = (pid: number) => {
    if (process.platform === "win32") return undefined;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const sh = (path: string) => path.replaceAll("\\", "/");
  const pidOf = async (file: string) => {
    for (let tries = 0; tries < 100 && !(existsSync(file) && readFileSync(file, "utf8").trim() !== ""); tries++) await pause(20);
    return Number(readFileSync(file, "utf8"));
  };

  it("tells the end of a command that ended while its move was kept only once its output file has its output", async () => {
    let release!: () => void;
    let atEnd: string | undefined;
    const { background, run } = setUp(new Promise((resolve) => (release = resolve)), undefined, undefined, {
      onEnded: (_task, record) => (atEnd = record?.log && existsSync(record.log) ? readFileSync(record.log, "utf8") : undefined),
    });
    background.setWaiting(true);
    const result = run("echo before; sleep 0.5; echo after");
    await pause(1_200);
    release();
    await result;
    await pause(300);
    expect(atEnd).toBe("before\nafter\n");
  });

  it("says the file is incomplete when a command ended while its move was kept and the file cannot be made", async () => {
    const blocker = join(mkdtempSync(join(tmpdir(), "pots-bg-")), "not-a-folder");
    writeFileSync(blocker, "");
    const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = join(blocker, "tmp");
    try {
      let release!: () => void;
      const { background, state, run } = setUp(new Promise((resolve) => (release = resolve)));
      background.setWaiting(true);
      const result = run("echo before; sleep 0.5; echo after");
      await pause(1_200);
      release();
      await result;
      await pause(300);
      const record = state.commands["41"]!;
      expect(record.outcome!.logNote).toMatch(/^Its output file .* is incomplete: /);
      const text = renderCommandEnded(record, { restarted: false }, STATUS);
      expect(text).toContain("is incomplete");
      expect(text).not.toContain("also in");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("moves nothing once the bot stops, also when the move's record is kept after the stop's wait: the stop ends it with the call", async () => {
    let release!: () => void;
    const abort = new AbortController();
    const { background, state, run } = setUp(new Promise((resolve) => (release = resolve)), abort);
    const dir = mkdtempSync(join(tmpdir(), "pots-bg-"));
    background.setWaiting(true);
    const result = run(`echo $$ > ${sh(join(dir, "pid"))}; sleep 7; touch ${sh(join(dir, "did"))}`);
    const pid = await pidOf(join(dir, "pid"));
    await pause(400);
    // The stop waits 5 s for the move, which is kept only after that.
    await background.close();
    release();
    await pause(100);
    // Then pi-durable aborts the call, as the harness does when it closes.
    abort.abort();
    await expect(result).rejects.toBeDefined();
    await pause(300);
    expect(alive(pid)).not.toBe(true);
    await pause(2_500);
    expect(existsSync(join(dir, "did"))).toBe(false);
    expect(state.commands).toEqual({});
  });

  it("keeps the end of a command at the stop when keeping it had failed just before", async () => {
    let fails = 1;
    const { background, state, run } = setUp(undefined, undefined, async () => {
      if (fails === 0) return;
      fails--;
      throw new Error("the database is busy");
    });
    background.setWaiting(true);
    await run("echo work-done; sleep 0.3");
    // The end's first commit fails; the stop comes while it waits to try again.
    for (let tries = 0; tries < 100 && fails > 0; tries++) await pause(10);
    await background.close();
    expect(state.commands["41"]!.outcome).toMatchObject({ exitCode: 0, tail: "work-done\n" });
  });

  it("names pi's spill file at the stop when pi began it while the move was kept", async () => {
    let release!: () => void;
    const { background, state, run } = setUp(new Promise((resolve) => (release = resolve)));
    background.setWaiting(true);
    const result = run("echo start; sleep 0.4; head -c 100000 /dev/zero | tr '\\0' a | fold -w 99; sleep 10");
    await pause(1_200);
    release();
    await result;
    await background.close();
    const record = state.commands["41"]!;
    expect(record.stoppedByPots).toBeTypeOf("number");
    expect(existsSync(record.log!)).toBe(true);
    expect(readFileSync(record.log!, "utf8").startsWith("start\n")).toBe(true);
  });

  it("names pi's spill file, not an incomplete note, when Pots' file failed before pi's spill began", async () => {
    const { background, state, run } = setUp(undefined, undefined, undefined, { breakLog: () => true });
    background.setWaiting(true);
    await run("echo start; sleep 0.4; echo mid; sleep 0.2; head -c 100000 /dev/zero | tr '\\0' b | fold -w 99; echo end");
    await pause(1_500);
    const record = state.commands["41"]!;
    expect(record.outcome!.logNote).toBeUndefined();
    expect(readFileSync(record.log!, "utf8").length).toBeGreaterThan(100_000);
    expect(renderCommandEnded(record, { restarted: false }, STATUS)).toContain(`whole output in ${record.log}`);
  });

  it("tries a move again when keeping its record failed once", async () => {
    const { background, state, run } = setUp(undefined, undefined, undefined, { failMoves: 1 });
    background.setWaiting(true);
    const moved = await run("sleep 1.5; echo finished");
    expect(textOf(moved)).toMatch(/^Still running, not finished/);
    expect(Object.keys(state.commands)).toEqual(["41"]);
    await background.close();
  });

  it("does not call Pots' file the whole output when the tail dropped its start before the move", async () => {
    const { background, state, run } = setUp();
    background.setWaiting(true);
    // 30,000 bytes that are not UTF-8: below pi's 50 KB, so pi does not spill, but 90,000 bytes in the tail.
    await run(`node -e "process.stdout.write('HEAD\\n'); process.stdout.write(Buffer.alloc(30000, 0xff)); process.stdout.write('\\nTAIL\\n')"; sleep 0.6; echo AFTER`);
    await pause(1_200);
    const record = state.commands["41"]!;
    expect(record.outcome!.logNote).toBe(`Its output file ${record.log} misses the start of the output.`);
    expect(renderCommandEnded(record, { restarted: false }, STATUS)).not.toContain("whole output in");
  });
});

describe("the process of a command", () => {
  // pi-durable keeps it in a field its types call private: this fails when a new version moves it.
  it("is in the environment while the command runs, and leads its process group", async () => {
    const env = new NodeExecutionEnv({ cwd: process.cwd() });
    const stop = new AbortController();
    const result = env.exec("sleep 5", {}, withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
    let pid: number | undefined;
    for (let tries = 0; pid === undefined && tries < 50; tries++) {
      pid = commandPid(env);
      if (pid === undefined) await pause(50);
    }
    expect(pid).toBeTypeOf("number");
    expect(() => process.kill(pid!, 0)).not.toThrow();
    if (process.platform === "win32") stop.abort();
    // As the stop a move gives: the whole group.
    else process.kill(-pid!, "SIGTERM");
    const ended = await result;
    expect(ended.ok ? ended.value.exitCode : ended.error.code).not.toBe(0);
    expect(commandPid(env)).toBeUndefined();
  });
});

describe("what the agent reads about a moved command", () => {
  const NOW = Date.parse("2026-12-19T10:05:12Z");
  const record: CommandRecord = {
    task: "48211",
    tool: "bash",
    command: "grep -r -i poteto-raw",
    startedAt: NOW - 386_000,
    movedAt: NOW - 376_000,
    places: ["slack:#C0CL3N10P0A"],
    log: "/tmp/pots-out-Ab12/48211.log",
    unit: "pots-5b535e03-probe-12345-m4x9a00.scope",
  };

  it("gives the stop for each kind of computer", () => {
    expect(stopHint({ unit: "pots-x-1-a.scope", pid: 7 })).toBe("systemctl --user stop pots-x-1-a.scope");
    expect(stopHint({ pid: 4242 }, "darwin")).toBe("kill -TERM -- -4242");
    expect(stopHint({ pid: 4242 }, "linux")).toBe("kill -TERM -- -4242");
    expect(stopHint({ pid: 4242 }, "win32")).toBe("taskkill //F //T //PID 4242");
    expect(stopHint({})).toBeUndefined();
  });

  it("tells how it ended, with the end of its output", () => {
    const text = renderCommandEnded({ ...record, outcome: { endedAt: NOW, exitCode: 0, tail: "a\nb\n", truncated: true } }, { restarted: false }, STATUS, [], [], NOW);
    expect(text).toMatch(/^\[command ended\] background command 48211 \(bash\) ended after 6 min: exit code 0\.\nNow: .*\nCommand: grep -r -i poteto-raw\nStarted: .*, moved to the background after 10 s\nStarted while you worked on: slack:#C0CL3N10P0A\nOutput \(last 2 lines; whole output in \/tmp\/pots-out-Ab12\/48211\.log\):\n {2}a\n {2}b\nContext: /);
    expect(renderCommandEnded({ ...record, timeout: 300, outcome: { endedAt: NOW, timedOut: true, tail: "", truncated: false } }, { restarted: false }, STATUS, [], [], NOW)).toMatch(
      /^\[command ended\] background command 48211 \(bash\) timed out after its time limit of 300 s\.\n[\s\S]*\nOutput: \(none\)\. Output file: \/tmp\/pots-out-Ab12\/48211\.log\n/,
    );
    expect(renderCommandEnded({ ...record, outcome: { endedAt: NOW, error: "Command aborted", tail: "", truncated: false, logNote: "Its output file is incomplete from byte 7: disk full." } }, { restarted: true }, STATUS, [], [], NOW)).toMatch(
      /^\[command ended\] background command 48211 \(bash\) failed: Command aborted\.\nNow: .*\nPots restarted before it could tell you\.\n[\s\S]*\nIts output file is incomplete from byte 7: disk full\.\n/,
    );
  });

  it("says after a restart only what Pots saw", () => {
    const check = "Check whether it did its work before you run it again.";
    expect(renderCommandEnded({ ...record, stoppedByPots: NOW - 60_000 }, { restarted: true }, STATUS, [], [], NOW).split("\n")[0]).toMatch(
      new RegExp(`^\\[command ended\\] background command 48211 \\(bash\\) was stopped when Pots stopped, at .*\\. ${check}$`),
    );
    expect(renderCommandEnded(record, { restarted: true, scopeStopped: true }, STATUS, [], [], NOW).split("\n")[0]).toBe(
      `[command ended] background command 48211 (bash): Pots restarted before its end was recorded. It still ran, and Pots stopped its scope at this start. ${check}`,
    );
    expect(renderCommandEnded(record, { restarted: true, scopeStopped: false }, STATUS, [], [], NOW).split("\n")[0]).toBe(
      `[command ended] background command 48211 (bash): Pots restarted before its end was recorded. It no longer ran. ${check}`,
    );
    // This start could not look at the scopes: it says so, and no more.
    expect(renderCommandEnded(record, { restarted: true }, STATUS, [], [], NOW).split("\n")[0]).toBe(
      `[command ended] background command 48211 (bash): Pots restarted before its end was recorded. Pots could not look at its scope ${record.unit} at this start: it may still run. ${check}`,
    );
    const { unit: _unit, ...unscoped } = record;
    expect(renderCommandEnded({ ...unscoped, pid: 4242 }, { restarted: true }, STATUS, [], [], NOW).split("\n")[0]).toMatch(
      new RegExp(`^\\[command ended\\] background command 48211 \\(bash\\): Pots restarted before its end was recorded\\. It may still run: process 4242, which Pots started at .*\\. ${check}$`),
    );
    expect(renderCommandEnded(record, { restarted: true, scopeStopped: true }, STATUS, [], [], NOW)).toContain("\nIts output, as far as Pots kept it: /tmp/pots-out-Ab12/48211.log\n");
  });

  it("lists the commands that still run in a new page's handoff", () => {
    const text = renderHandoff("go on", "", "/bot/notes.md", [], [{ task: "48211", tool: "bash", command: "grep -r\n  -i poteto-raw", startedAt: Date.now() - 240_000, movedAt: Date.now() - 230_000, lastOutput: Date.now() - 180_000, log: "/tmp/x.log" }]);
    expect(text).toContain("\nYour commands running in the background (1):\n- 48211 bash, for 4 min (moved after 10 s): grep -r -i poteto-raw\n  Last output 3 min ago. Output: /tmp/x.log\n");
    expect(renderHandoff("go on", "", "/bot/notes.md", [], [{ task: "1", tool: "screen", command: "x", startedAt: Date.now(), movedAt: Date.now() }])).toContain("\n- 1 screen, for 0 s (moved after 0 s): x\n  No output yet.\n");
  });
});
