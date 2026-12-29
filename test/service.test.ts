import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { psLiteral } from "../src/windows/powershell.ts";

const home = mkdtempSync(join(tmpdir(), "pots-service-"));
process.env.POTS_HOME = join(home, "pots");
const { launchdManager, notYours, run, systemdManager, windowsManager } = await import("../src/cli/service.ts");
const { BIN_DIR, PID_FILE, runningGateway } = await import("../src/core/home.ts");
const { lingerCommand, USER_UNIT } = await import("../src/core/linger.ts");
const { userError } = await import("../src/cli/control.ts");
const { words } = await import("../src/cli/words.ts");

afterAll(() => rmSync(home, { recursive: true, force: true }));
const POWERSHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const administratorsOnlyOnWindows = (script: string) => script.replace(/\[Security\.Principal\.WindowsPrincipal\].*\(544\)/, () => "$false");
const hasPowerShell = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;

function fakeSystem(bin: string): Record<string, string> {
  for (const command of ["systemctl", "loginctl", "sudo"]) if (existsSync(join(bin, command))) accessSync(join(bin, command), constants.X_OK);
  const runtime = mkdtempSync(join(home, "runtime-"));
  return {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: mkdtempSync(join(home, "home-")),
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(runtime, "bus")}`,
  };
}

function setUp(systemUnitUser?: string, fails: readonly string[] = []) {
  const dir = mkdtempSync(join(home, "units-"));
  const files = { user: join(dir, "user", "pots.service"), system: join(dir, "system", "pots.service") };
  if (systemUnitUser !== undefined) {
    mkdirSync(join(dir, "system"));
    writeFileSync(files.system, `[Service]\nUser=${systemUnitUser}\nExecStart=/usr/bin/node pots.js start\n`);
  }
  const commands: string[] = [];
  const manager = systemdManager(files, (command, args) => {
    const line = [command, ...args].join(" ");
    commands.push(line);
    return fails.includes(line) ? Effect.fail(userError(`${line} failed: Failed to connect to bus: No medium found`)) : Effect.succeed("");
  });
  return { files, commands, manager };
}

describe("the systemd service", () => {
  it("leaves another user's system service alone, and gives this user a user service of their own", async () => {
    const { files, commands, manager } = setUp("someone-else");
    expect(manager.installed()).toBe(false);
    expect(manager.kind).toBe("systemd --user");
    await Effect.runPromise(manager.uninstall());
    await Effect.runPromise(manager.restart());
    expect(commands).toEqual(["systemctl --user restart pots.service"]);

    commands.length = 0;
    await Effect.runPromise(manager.install({ system: false }));
    expect(readFileSync(files.user, "utf8")).toContain("WantedBy=default.target");
    expect(readFileSync(files.user, "utf8")).toContain("\nOOMPolicy=continue\n");
    expect(readFileSync(files.user, "utf8")).toContain("\nTimeoutStopSec=30\n");
    expect(commands).toEqual([
      "systemctl --user show-environment",
      `loginctl enable-linger ${userInfo().username}`,
      "systemctl --user daemon-reload",
      "systemctl --user enable pots.service",
      "systemctl --user restart pots.service",
    ]);
    expect(manager.installed()).toBe(true);

    commands.length = 0;
    const system = await Effect.runPromise(Effect.flip(manager.install({ system: true })));
    expect(system.message).toBe(`a system service of user someone-else is installed (${files.system}); use a user service: pots service install`);
    expect(commands).toEqual([]);
    await Effect.runPromise(manager.uninstall());
    expect(commands).toEqual(["systemctl --user disable --now pots.service", "systemctl --user daemon-reload"]);
    expect(existsSync(files.user)).toBe(false);
    expect(readFileSync(files.system, "utf8")).toContain("User=someone-else");
  });

  it.each([
    { version: "0.7.2", missing: ["ManagedOOMPreference=avoid\n", "OOMPolicy=continue\n"] },
    { version: "0.9.11", missing: ["ManagedOOMPreference=avoid\n"] },
  ])("brings a unit that Pots $version wrote up to date when it restarts", async ({ missing }) => {
    const { files, commands, manager } = setUp();
    await Effect.runPromise(manager.install({ system: false }));
    const current = readFileSync(files.user, "utf8");
    for (const line of missing) expect(current).toContain(`\n${line}`);
    writeFileSync(files.user, missing.reduce((text, line) => text.replace(line, ""), current));
    commands.length = 0;
    await Effect.runPromise(manager.restart());
    expect(readFileSync(files.user, "utf8")).toBe(current);
    expect(commands).toEqual(["systemctl --user daemon-reload", "systemctl --user restart pots.service"]);

    commands.length = 0;
    await Effect.runPromise(manager.restart());
    const own = "[Service]\nExecStart=/usr/bin/node pots.js start\nTimeoutStopSec=30\n";
    writeFileSync(files.user, own);
    await Effect.runPromise(manager.restart());
    expect(readFileSync(files.user, "utf8")).toBe(own);
    expect(commands).toEqual(["systemctl --user restart pots.service", "systemctl --user restart pots.service"]);
  });

  it.runIf(process.platform === "linux")("gives the command that turns lingering on, with sudo only where this computer has it, and only while the user service needs it", () => {
    const bin = mkdtempSync(join(home, "linger-"));
    const { PATH } = process.env;
    const { username } = userInfo();
    const linger = (value: string) => writeFileSync(join(bin, "loginctl"), `#!/bin/sh\n[ "$*" = "show-user ${username} --property=Linger --value" ] && echo ${value}\n`, { mode: 0o755 });
    process.env.PATH = bin;
    try {
      linger("no");
      expect(lingerCommand()).toBeUndefined();
      mkdirSync(join(USER_UNIT, ".."), { recursive: true });
      writeFileSync(USER_UNIT, "");
      expect(lingerCommand()).toBe(`loginctl enable-linger ${username}`);
      writeFileSync(join(bin, "sudo"), "");
      expect(lingerCommand()).toBe(`sudo loginctl enable-linger ${username}`);
      linger("yes");
      expect(lingerCommand()).toBeUndefined();
      rmSync(join(bin, "loginctl"));
      expect(lingerCommand()).toBe(`sudo loginctl enable-linger ${username}`);
    } finally {
      process.env.PATH = PATH;
      rmSync(USER_UNIT, { force: true });
    }
  });

  it("writes no unit where systemd's user manager does not answer, and takes back a new unit that did not start", async () => {
    const none = setUp(undefined, ["systemctl --user show-environment"]);
    const error = await Effect.runPromise(Effect.flip(none.manager.install({ system: false })));
    expect(error.message).toBe(
      "systemctl --user show-environment failed: Failed to connect to bus: No medium found. Without systemd's user manager, Pots cannot be a service here; run the gateway without one: pots start",
    );
    expect(none.commands).toEqual(["systemctl --user show-environment"]);
    expect(existsSync(none.files.user)).toBe(false);
    expect(none.manager.installed()).toBe(false);

    const fresh = setUp(undefined, ["systemctl --user restart pots.service"]);
    await Effect.runPromise(Effect.flip(fresh.manager.install({ system: false })));
    expect(fresh.commands).toEqual([
      "systemctl --user show-environment",
      `loginctl enable-linger ${userInfo().username}`,
      "systemctl --user daemon-reload",
      "systemctl --user enable pots.service",
      "systemctl --user restart pots.service",
      "systemctl --user disable pots.service",
      "systemctl --user daemon-reload",
    ]);
    expect(fresh.manager.installed()).toBe(false);

    const update = setUp(undefined, ["systemctl --user restart pots.service"]);
    mkdirSync(join(update.files.user, ".."));
    writeFileSync(update.files.user, "# Written by pots service install.\n");
    await Effect.runPromise(Effect.flip(update.manager.install({ system: false })));
    expect(update.manager.installed()).toBe(true);

    const noSystem = setUp(undefined, ["sudo systemctl show-environment"]);
    expect((await Effect.runPromise(Effect.flip(noSystem.manager.install({ system: true })))).message).toMatch(/^sudo systemctl show-environment failed: .*\. Without systemd, Pots cannot be a service here; run the gateway without one: pots start$/);
    expect(noSystem.commands).toEqual(["sudo systemctl show-environment"]);
    const system = setUp(undefined, ["sudo systemctl restart pots.service"]);
    await Effect.runPromise(Effect.flip(system.manager.install({ system: true })));
    expect(system.commands).toEqual([
      "sudo systemctl show-environment",
      `sudo tee ${system.files.system}`,
      "sudo systemctl daemon-reload",
      "sudo systemctl enable pots.service",
      "sudo systemctl restart pots.service",
      "sudo systemctl disable pots.service",
      `sudo rm -f ${system.files.system}`,
      "sudo systemctl daemon-reload",
    ]);
  });

  it("takes back only a unit it wrote itself", async () => {
    const dir = mkdtempSync(join(home, "units-"));
    const files = { user: join(dir, "user", "pots.service"), system: join(dir, "system", "pots.service") };
    const commands: string[] = [];
    const manager = systemdManager(files, (command, args) => {
      const line = [command, ...args].join(" ");
      commands.push(line);
      return command === "sudo" && args[0] === "tee" ? Effect.fail(userError(`${line} failed`)) : Effect.succeed("");
    });
    await Effect.runPromise(Effect.flip(manager.install({ system: true })));
    expect(commands).toEqual(["sudo systemctl show-environment", `sudo tee ${files.system}`]);
  });

  it.skipIf(process.platform === "win32")("leaves no half user unit when its write fails, as on a full disk", () => {
    const dir = mkdtempSync(join(home, "full-"));
    const files = { user: join(dir, "user", "pots.service"), system: join(dir, "system", "pots.service") };
    const script = [
      'import { existsSync } from "node:fs";',
      'import { Effect, Exit } from "effect";',
      `const { systemdManager } = await import(${JSON.stringify(new URL("../src/cli/service.ts", import.meta.url).pathname)});`,
      `const files = ${JSON.stringify(files)};`,
      'const manager = systemdManager(files, () => Effect.succeed(""));',
      "const exit = await Effect.runPromiseExit(manager.install({ system: false }));",
      "console.log(JSON.stringify({ failed: Exit.isFailure(exit), unit: existsSync(files.user), installed: manager.installed() }));",
    ].join("\n");
    const child = spawnSync("/bin/sh", ["-c", 'ulimit -f 1; exec "$0" --input-type=module -e "$1"', process.execPath, script], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, POTS_HOME: join(dir, "pots"), HOME: dir },
      encoding: "utf8",
    });
    expect(child.stderr).toBe("");
    expect(JSON.parse(child.stdout)).toEqual({ failed: true, unit: false, installed: false });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says which file it may not write, as an error for people, not a crash", async () => {
    const { files, manager } = setUp();
    const folder = join(files.user, "..");
    mkdirSync(folder);
    chmodSync(folder, 0o555);
    try {
      const exit = await Effect.runPromiseExit(manager.install({ system: false }));
      expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(true);
      expect(String(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause))).toContain(`EACCES: permission denied, open '${files.user}.`);
      expect(manager.installed()).toBe(false);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")("names a folder of another user in the home folder, and the command that makes it yours", () => {
    const own = process.getuid!();
    const other = own + 1;
    const before = process.env.HOME;
    const homeFolder = realpathSync(mkdtempSync(join(home, "home-")));
    process.env.HOME = homeFolder;
    try {
      const agents = join(homeFolder, "Library", "LaunchAgents");
      mkdirSync(agents, { recursive: true });
      const told = notYours(join(agents, "pots.plist"), other);
      expect(told).toContain(`${agents} belongs to `);
      expect(told).toContain(`. To make it yours: sudo chown "$(whoami)" '${agents}'`);
      writeFileSync(join(agents, "mine.plist"), "");
      expect(notYours(join(agents, "mine.plist"), own)).toBeUndefined();
      const outside = mkdtempSync(join(home, "shared-"));
      symlinkSync(outside, join(homeFolder, "shared"));
      expect(notYours(join(homeFolder, "shared", "pots.service"), other)).toBeUndefined();
      const odd = join(homeFolder, "it's $HOME");
      mkdirSync(odd);
      expect(notYours(join(odd, "x"), other)).toContain(`sudo chown "$(whoami)" '${join(homeFolder, "it'\\''s $HOME")}'`);
    } finally {
      process.env.HOME = before;
    }
  });

  it("takes a system service that runs as this user as its own", async () => {
    const { files, commands, manager } = setUp(userInfo().username);
    expect(manager.installed()).toBe(true);
    expect(manager.kind).toBe("systemd");
    const user = await Effect.runPromise(Effect.flip(manager.install({ system: false })));
    expect(user.message).toBe(`a system service is installed (${files.system}); use pots service install --system, or uninstall it first`);
    await Effect.runPromise(manager.restart());
    await Effect.runPromise(manager.uninstall());
    expect(commands).toEqual([
      "sudo systemctl restart pots.service",
      "sudo systemctl disable --now pots.service",
      `sudo rm -f ${files.system}`,
      "sudo systemctl daemon-reload",
    ]);
  });
});

describe("the Windows service", { timeout: 60_000 }, () => {
  const started: ChildProcess[] = [];
  const gateway = async () => {
    const child = spawn(process.execPath, ["-e", "console.log('runs'); setInterval(() => {}, 1000)", "pots.js", "start"], { stdio: ["ignore", "pipe", "ignore"] });
    started.push(child);
    await once(child.stdout, "data");
    return child;
  };
  const ended = async (child: ChildProcess) => {
    child.kill("SIGKILL");
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  };
  beforeEach(() => mkdirSync(BIN_DIR, { recursive: true }));
  afterEach(() => {
    for (const child of started.splice(0)) child.kill("SIGKILL");
    rmSync(PID_FILE, { force: true });
  });

  type Answer = string | Error;
  const cleanup = (calls: string[]) => ({
    removeVncService: async () => (calls.push("remove VNC service"), true),
    removeAdmin: async () => (calls.push("remove admin task"), true),
  });
  function windowsWith(answers: { task: Answer[]; taskkill?: (pid: number) => Answer | Promise<Answer>; unregister?: Answer; ask?: (pid: number) => Promise<boolean> }) {
    writeFileSync(join(BIN_DIR, "gateway.vbs"), "");
    const calls: string[] = [];
    const asked: number[] = [];
    const answer = (value: Answer) => (value instanceof Error ? Effect.fail(userError(value.message)) : Effect.succeed(value));
    const manager = windowsManager({
      exec: (command, args) => {
        if (command === "taskkill") {
          calls.push(`taskkill ${args[1]}`);
          return Effect.promise(async () => answers.taskkill!(Number(args[1]))).pipe(Effect.flatMap(answer));
        }
        const script = args.at(-1)!;
        const call = script.includes("Unregister-ScheduledTask") ? "unregister" : script.includes("Stop-ScheduledTask") ? "stop task" : script.includes("Start-ScheduledTask") ? "start task" : "task state";
        if (script.includes("Set-ScheduledTask")) return answer("");
        calls.push(call);
        if (call === "unregister") return answer(answers.unregister ?? "");
        if (call === "start task") return answer("");
        return answer(answers.task.shift() ?? new Error("asked for the task's state more often than the test answers"));
      },
      ask: async (pid) => {
        asked.push(pid);
        return (await answers.ask?.(pid)) ?? false;
      },
      hasVbscript: () => true,
      ...cleanup(calls),
    });
    return { manager, calls, asked };
  }
  const pidFile = () => (existsSync(PID_FILE) ? readFileSync(PID_FILE, "utf8").trim() : undefined);

  it("asks the gateway to stop, and removes the task once it stopped", async () => {
    const running = await gateway();
    writeFileSync(PID_FILE, `${running.pid}\n`);
    const { manager, calls, asked } = windowsWith({ task: ["Ready"], ask: async () => (await ended(running), true) });
    await Effect.runPromise(manager.uninstall());
    expect(asked).toEqual([running.pid]);
    expect(calls).toEqual(["stop task", "remove VNC service", "remove admin task", "unregister"]);
    expect(pidFile()).toBeUndefined();
    expect(manager.installed()).toBe(false);
  });

  it("ends a gateway that does not stop, and goes on once it ended", async () => {
    const stuck = await gateway();
    writeFileSync(PID_FILE, `${stuck.pid}\n`);
    const { manager, calls } = windowsWith({ task: ["Ready"], taskkill: async () => (await ended(stuck), "SUCCESS") });
    await Effect.runPromise(manager.uninstall());
    expect(calls).toEqual(["stop task", `taskkill ${stuck.pid}`, "remove VNC service", "remove admin task", "unregister"]);
    expect(pidFile()).toBeUndefined();
  });

  it("goes on when the gateway ended by itself before taskkill reached it", async () => {
    const leaving = await gateway();
    writeFileSync(PID_FILE, `${leaving.pid}\n`);
    const { manager, calls } = windowsWith({ task: ["Ready"], taskkill: async (pid) => (await ended(leaving), new Error(`ERROR: The process "${pid}" not found.`)) });
    await Effect.runPromise(manager.uninstall());
    expect(calls).toEqual(["stop task", `taskkill ${leaving.pid}`, "remove VNC service", "remove admin task", "unregister"]);
    expect(pidFile()).toBeUndefined();
  });

  it("says the gateway still runs when taskkill cannot end it, keeps gateway.pid, and neither removes nor starts the task", async () => {
    const stuck = await gateway();
    writeFileSync(PID_FILE, `${stuck.pid}\n`);
    const refused = "ERROR: The process could not be terminated. Reason: Access is denied.";
    const { manager, calls } = windowsWith({ task: ["Ready", "Ready"], taskkill: () => new Error(refused) });
    const error = await Effect.runPromise(Effect.flip(manager.uninstall()));
    expect(error.message).toBe(`the gateway still runs as process ${stuck.pid} (${refused})`);
    expect(calls).toEqual(["stop task", `taskkill ${stuck.pid}`]);
    expect(pidFile()).toBe(String(stuck.pid));
    expect(manager.installed()).toBe(true);

    calls.length = 0;
    expect((await Effect.runPromise(Effect.flip(manager.restart()))).message).toBe(error.message);
    expect(calls).not.toContain("start task");
  });

  it("says the gateway still runs when the task's launcher started it again", async () => {
    const first = await gateway();
    writeFileSync(PID_FILE, `${first.pid}\n`);
    let next: ChildProcess | undefined;
    const { manager, calls } = windowsWith({
      task: ["Ready"],
      taskkill: async () => {
        await ended(first);
        next = await gateway();
        writeFileSync(PID_FILE, `${next.pid}\n`);
        return "SUCCESS";
      },
    });
    const error = await Effect.runPromise(Effect.flip(manager.uninstall()));
    expect(error.message).toBe(`the gateway still runs as process ${next!.pid}`);
    expect(calls).toEqual(["stop task", `taskkill ${first.pid}`]);
    expect(pidFile()).toBe(String(next!.pid));
  });

  it("says the task still runs when its launcher can start the gateway again", async () => {
    const stuck = await gateway();
    writeFileSync(PID_FILE, `${stuck.pid}\n`);
    const { manager, calls } = windowsWith({ task: ["Running", "Running"], taskkill: async () => (await ended(stuck), "SUCCESS") });
    const error = await Effect.runPromise(Effect.flip(manager.uninstall()));
    expect(error.message).toBe(`Windows' task "Pots" still runs, so it can start the gateway again`);
    expect(calls).toEqual(["stop task", `taskkill ${stuck.pid}`, "task state"]);
    expect(pidFile()).toBe(String(stuck.pid));
    expect(manager.installed()).toBe(true);
  });

  it.each(["is ended", "ends by itself"])("does not take a task it cannot ask about for stopped, and keeps gateway.pid: the gateway %s", async (how) => {
    const stuck = await gateway();
    writeFileSync(PID_FILE, `${stuck.pid}\n`);
    const denied = "Get-ScheduledTask : Access is denied.";
    const { manager, calls } = windowsWith({
      task: [new Error(denied), new Error(denied)],
      taskkill: async (pid) => (await ended(stuck), how === "is ended" ? "SUCCESS" : new Error(`ERROR: The process "${pid}" not found.`)),
    });
    const error = await Effect.runPromise(Effect.flip(manager.uninstall()));
    expect(error.message).toBe(`could not tell whether Windows' task "Pots" stopped, so it may start the gateway again: ${denied}`);
    expect(calls).toEqual(["stop task", `taskkill ${stuck.pid}`, "task state"]);
    expect(pidFile()).toBe(String(stuck.pid));
    expect(manager.installed()).toBe(true);
  });

  it("says so when the task cannot be removed, and keeps its launcher", async () => {
    const denied = "Unregister-ScheduledTask : Access is denied.";
    const { manager, calls } = windowsWith({ task: ["Ready"], unregister: new Error(denied) });
    const error = await Effect.runPromise(Effect.flip(manager.uninstall()));
    expect(error.message).toBe(`could not remove Windows' task "Pots": ${denied}`);
    expect(calls).toEqual(["stop task", "remove VNC service", "remove admin task", "unregister"]);
    expect(manager.installed()).toBe(true);
  });

  function windowsThrough(task: string) {
    writeFileSync(join(BIN_DIR, "gateway.vbs"), "");
    const calls: string[] = [];
    const printed: string[] = [];
    const standIns = [
      "$ProgressPreference = 'SilentlyContinue'",
      `function Get-ScheduledTask { [CmdletBinding()] param([string] $TaskName) ${task} }`,
      "function Stop-ScheduledTask { [CmdletBinding()] param([string] $TaskName) }",
      "function Unregister-ScheduledTask { [CmdletBinding(SupportsShouldProcess)] param([string] $TaskName) 'unregistered' }",
      "function Start-ScheduledTask { [CmdletBinding()] param([string] $TaskName) 'started' }",
    ].join("; ");
    const manager = windowsManager({
      exec: (command, args, options) =>
        command === "powershell.exe"
          ? run(POWERSHELL, [...args.slice(0, -1), `${standIns}; ${args.at(-1)}`], options).pipe(Effect.tap((out) => Effect.sync(() => printed.push(out))))
          : Effect.fail(userError(`the test does not run ${command}`)),
      ask: async () => false,
      hasVbscript: () => true,
      ...cleanup(calls),
    });
    return { manager, calls, printed };
  }
  it.runIf(hasPowerShell).each([
    ["Windows refuses to say", "Write-Error -Category PermissionDenied -Message 'Task query access denied'", /: Task query access denied \(.*\)$/],
    ["its state is Queued", "[pscustomobject]@{ State = 'Queued' }", /: Windows gives its state as "Queued"$/],
    ["its state is Unknown", "[pscustomobject]@{ State = 'Unknown' }", /: Windows gives its state as "Unknown"$/],
  ] as const)("does not take the task for stopped when %s, keeps gateway.pid, and removes nothing", async (_, task, says) => {
    const gone = await gateway();
    await ended(gone);
    writeFileSync(PID_FILE, `${gone.pid}\n`);
    const { manager, calls, printed } = windowsThrough(task);
    const said = await Effect.runPromise(Effect.match(manager.uninstall(), { onFailure: (error) => error.message, onSuccess: () => "Stopped and removed" }));
    expect(said).toMatch(/^could not tell whether Windows' task "Pots" stopped, so it may start the gateway again: /);
    expect(said).toMatch(says);
    expect(pidFile()).toBe(String(gone.pid));
    expect(manager.installed()).toBe(true);
    expect(calls).toEqual([]);
    expect(printed).not.toContain("unregistered");
  });

  it.runIf(hasPowerShell).each([
    ["Ready", "[pscustomobject]@{ State = 'Ready' }", true],
    ["Disabled", "[pscustomobject]@{ State = 'Disabled' }", true],
    ["missing", "Write-Error -Category ObjectNotFound -Message 'No MSFT_ScheduledTask objects found with property TaskName equal to Pots.'", false],
  ] as const)("takes a task that is %s for stopped, and removes it", async (_, task, unregisters) => {
    const { manager, calls, printed } = windowsThrough(task);
    await Effect.runPromise(manager.uninstall());
    expect(pidFile()).toBeUndefined();
    expect(manager.installed()).toBe(false);
    expect(calls).toEqual(["remove VNC service", "remove admin task"]);
    expect(printed.includes("unregistered")).toBe(unregisters);
  });

  it("neither asks nor ends a process that took over the gateway's process ID and whose command line it cannot read", async () => {
    const stranger = process.platform === "win32" ? 4 : process.platform === "linux" ? 2 : 1;
    writeFileSync(PID_FILE, `${stranger}\n`);
    expect(runningGateway()).toBeUndefined();
    const { manager, calls, asked } = windowsWith({ task: ["Ready"] });
    await Effect.runPromise(manager.uninstall());
    expect(asked).toEqual([]);
    expect(calls).toEqual(["stop task", "remove VNC service", "remove admin task", "unregister"]);
    expect(pidFile()).toBeUndefined();
  });
});

describe("the Windows service's launcher", () => {
  const VBS = join(BIN_DIR, "gateway.vbs");
  const JS = join(BIN_DIR, "gateway.js");
  const ENTRY = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
  const PATH = [...new Set([dirname(process.execPath), ...process.env.PATH!.split(delimiter)])].filter(Boolean).join(delimiter);
  const COMMAND = `cmd /s /c ""${process.execPath}" "${ENTRY}" start >> "${join(process.env.POTS_HOME!, "logs", "gateway.log")}" 2>&1"`;
  let vbscript: boolean;
  let failing: string | undefined;
  let disabled: string | undefined;
  let blocked: boolean;
  let elevated: boolean;
  let task: string | undefined;
  let scripts: string[];
  const manager = windowsManager({
    exec: (command, args) => {
      if (command === "schtasks") return task === undefined ? Effect.fail(userError("ERROR: The system cannot find the file specified.")) : Effect.succeed(task);
      const script = args.at(-1)!;
      scripts.push(script);
      if (script.includes("Start-Process")) return blocked ? Effect.fail(userError("Access is denied")) : Effect.succeed(elevated ? "True" : "False");
      if (failing !== undefined && script.includes("Register-ScheduledTask")) return Effect.fail(userError(failing));
      if (disabled !== undefined && script.includes("Start-ScheduledTask")) return Effect.fail(userError(disabled));
      return Effect.succeed(script.includes("Stop-ScheduledTask") ? "Ready" : "");
    },
    ask: async () => false,
    hasVbscript: () => vbscript,
    removeVncService: async () => true,
    removeAdmin: async () => true,
  });
  const install = () => Effect.runPromise(manager.install({ system: false, admin: false }));
  const action = () => scripts.map((script) => /New-ScheduledTaskAction [^;]*/.exec(script)?.[0]).find(Boolean);
  const starts = () => scripts.filter((script) => script.includes("Start-ScheduledTask")).length;
  beforeEach(() => {
    vbscript = true;
    scripts = [];
    failing = undefined;
    disabled = undefined;
    blocked = false;
    elevated = false;
    for (const file of [VBS, JS]) rmSync(file, { force: true });
  });

  it("stays VBScript, byte for byte, on a Windows that has it", async () => {
    await install();
    const quoted = (text: string) => `"${text.replaceAll('"', '""')}"`;
    const text = [
      "' Written by pots service install. Task Scheduler runs it at logon.",
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Environment("Process")("PATH") = ${quoted(PATH)}`,
      `shell.Environment("Process")("POTS_HOME") = ${quoted(process.env.POTS_HOME!)}`,
      "Do",
      `  code = shell.Run(${quoted(COMMAND)}, 0, True)`,
      "  If code = 0 Then Exit Do",
      "  WScript.Sleep 5000",
      "Loop",
      "",
    ].join("\r\n");
    expect(readFileSync(VBS).equals(Buffer.from(`\ufeff${text}`, "utf16le"))).toBe(true);
    expect(action()).toBe(`New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"${VBS}"'`);
    expect(existsSync(JS)).toBe(false);

    scripts = [];
    await Effect.runPromise(manager.restart());
    expect(action()).toBeUndefined();
    expect(starts()).toBe(1);
  });

  it("is JScript on a Windows without VBScript, starts the gateway again until it ends well, and goes with the service", async () => {
    vbscript = false;
    await install();
    expect(action()).toBe(`New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '//Nologo //E:JScript "${JS}"'`);
    expect(existsSync(VBS)).toBe(false);
    expect(manager.installed()).toBe(true);

    const environment = new Map<string, string>();
    const calls: unknown[] = [];
    const exits = [1, 137, 0];
    const text = readFileSync(JS, "ascii").replace(/\.Item\((".*?")\) = (".*");/g, ".set($1, $2);");
    new Function("ActiveXObject", "WScript", text)(
      function () {
        return { Environment: () => environment, Run: (...args: unknown[]) => (calls.push(args), exits.shift()) };
      },
      { Sleep: (ms: number) => calls.push(ms) },
    );
    const run = [COMMAND, 0, true];
    expect(calls).toEqual([run, 5_000, run, 5_000, run]);
    expect(Object.fromEntries(environment)).toEqual({ PATH, POTS_HOME: process.env.POTS_HOME });

    scripts = [];
    await Effect.runPromise(manager.restart());
    expect(action()).toBeUndefined();
    expect(starts()).toBe(1);

    await Effect.runPromise(manager.uninstall());
    expect(existsSync(JS)).toBe(false);
    expect(manager.installed()).toBe(false);
  });

  it("changes to JScript at the restart after Windows lost VBScript, also when the task could not be changed the first time", async () => {
    await install();
    vbscript = false;
    failing = "Access is denied (HRESULT 0x80070005,Register-ScheduledTask)";
    await Effect.runPromise(manager.restart());
    expect(scripts.at(-1)).toContain(`Start-Process -FilePath wscript.exe -ArgumentList '//Nologo //E:JScript "${JS}"'`);
    expect(existsSync(VBS)).toBe(true);

    failing = undefined;
    scripts = [];
    await Effect.runPromise(manager.restart());
    expect(action()).toContain(`//E:JScript "${JS}"`);
    expect(starts()).toBe(1);
    expect(existsSync(VBS)).toBe(false);

    scripts = [];
    vbscript = true;
    await install();
    expect(action()).toBe(`New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"${VBS}"'`);
    expect(existsSync(JS)).toBe(false);
  });

  it.runIf(hasPowerShell)("starts only the new launcher, and tries again at the next restart, when Windows refuses to change a task that it would still start", { timeout: 60_000 }, async () => {
    await install();
    vbscript = false;
    let refuses = true;
    const started = join(process.env.POTS_HOME!, "started");
    const through = windowsManager({
      exec: (_, args, options) => {
        const standIns = [
          "$ProgressPreference = 'SilentlyContinue'",
          "function Get-ScheduledTask { [CmdletBinding()] param([string] $TaskName) [pscustomobject]@{ State = 'Ready'; Principal = [pscustomobject]@{ RunLevel = 'Highest' }; Settings = [pscustomobject]@{ Priority = 4 } } }",
          "function Stop-ScheduledTask { [CmdletBinding()] param([string] $TaskName) }",
          ...["Action", "Trigger", "SettingsSet", "Principal"].map((part) => `function New-ScheduledTask${part} { 'made' }`),
          `function Register-ScheduledTask { [CmdletBinding()] param([string] $TaskName, $Action, $Trigger, $Settings, $Principal, [string] $Description, [switch] $Force) ${refuses ? "Write-Error -Category PermissionDenied -Message '拒绝访问。'" : ""} }`,
          `function Start-ScheduledTask { [CmdletBinding()] param([string] $TaskName) Add-Content -LiteralPath ${psLiteral(started)} -Value 'the task' }`,
          `function Start-Process { [CmdletBinding()] param([string] $FilePath, [string] $ArgumentList) Add-Content -LiteralPath ${psLiteral(started)} -Value "$FilePath $ArgumentList" }`,
        ].join("; ");
        return run(POWERSHELL, [...args.slice(0, -1), `${standIns}; ${administratorsOnlyOnWindows(args.at(-1)!)}`], options);
      },
      ask: async () => false,
      hasVbscript: () => vbscript,
      removeVncService: async () => true,
      removeAdmin: async () => true,
    });
    await Effect.runPromise(through.restart());
    const said = through.runsOnlyNow!();
    expect(said).toContain("拒绝访问 (");
    expect(said).not.toContain("New-ScheduledTask");
    expect(readFileSync(started, "utf8").trim()).toBe(`wscript.exe //Nologo //E:JScript "${JS}"`);
    expect(existsSync(VBS)).toBe(true);

    refuses = false;
    await Effect.runPromise(through.restart());
    expect(readFileSync(started, "utf8").trim().split(/\r?\n/).slice(1)).toEqual(["the task"]);
    expect(existsSync(VBS)).toBe(false);
    expect(existsSync(JS)).toBe(true);
  });

  it("says that nothing ran while the gateway's log stays as it was at the start, after the old gateway's last words", async () => {
    const log = join(process.env.POTS_HOME!, "logs", "gateway.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "from before\n");
    const through = windowsManager({
      exec: (_, args) => {
        const stops = args.at(-1)!.includes("Stop-ScheduledTask");
        if (stops) writeFileSync(log, "from before\nthe old gateway stops\n");
        return Effect.succeed(stops ? "Ready" : "");
      },
      ask: async () => false,
      hasVbscript: () => true,
      removeVncService: async () => true,
      removeAdmin: async () => true,
    });
    expect(through.whyNothingRuns!(90)).toBeUndefined();
    await Effect.runPromise(through.restart());
    expect(through.whyNothingRuns!(90)).toBe(words().nothingRan(90));
    writeFileSync(log, "from before\nthe old gateway stops\nstarted\n");
    expect(through.whyNothingRuns!(90)).toBeUndefined();
    rmSync(log);
  });

  it("starts Pots without its task when Windows does not make or start it, and says so once Pots runs", async () => {
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    failing = "Access is denied (HRESULT 0x80070005,Register-ScheduledTask)";
    await install();
    const direct = `Start-Process -FilePath wscript.exe -ArgumentList '"${VBS}"'`;
    expect(scripts.at(-1)).toContain(direct);
    expect(manager.installed()).toBe(true);
    expect(manager.runsOnlyNow!()).toBe(words().runsOnlyNow(failing));
    expect(manager.whyNothingRuns!(90)).toBe(words().taskRefused(failing));
    elevated = true;
    disabled = "The task is disabled (HRESULT 0x80041326,Start-ScheduledTask)";
    await Effect.runPromise(manager.restart());
    expect(scripts.at(-1)).toContain(direct);
    expect(manager.runsOnlyNow!()).toBe(`${words().runsOnlyNow(disabled)}\n${words().runsElevated}`);
    disabled = undefined;
    await Effect.runPromise(manager.restart());
    expect(manager.runsOnlyNow!()).toBeUndefined();
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });

  it("says why the task did not start when there is no launcher to start in its place", async () => {
    disabled = "The system cannot find the file specified (HRESULT 0x80070002,Start-ScheduledTask)";
    expect((await Effect.runPromise(Effect.flip(manager.restart()))).message).toBe(words().taskRefused(disabled));
    expect(scripts.join()).not.toContain("Start-Process");
  });

  it.runIf(hasPowerShell)("starts one launcher when two restarts without the task come at once", { timeout: 60_000 }, async () => {
    await install();
    const started = join(process.env.POTS_HOME!, "started-at-once");
    const one = () =>
      windowsManager({
        exec: (_, args, options) => {
          const standIns = [
            "function Get-ScheduledTask { [CmdletBinding()] param([string] $TaskName) [pscustomobject]@{ State = 'Disabled' } }",
            "function Stop-ScheduledTask { [CmdletBinding()] param([string] $TaskName) }",
            "function Start-ScheduledTask { [CmdletBinding()] param([string] $TaskName) throw 'The task is disabled.' }",
            "function Get-Process { [CmdletBinding()] param([string] $Name) 'wscript' }",
            `function Get-CimInstance { [CmdletBinding()] param([string] $Class, [string] $Filter) if (Test-Path -LiteralPath ${psLiteral(started)}) { [pscustomobject]@{ ProcessId = 0; CommandLine = ${psLiteral(VBS)} } } }`,
            "function Stop-Process { [CmdletBinding()] param([int] $Id, [switch] $Force) }",
            `function Start-Process { [CmdletBinding()] param([string] $FilePath, [string] $ArgumentList) Start-Sleep 2; Add-Content -LiteralPath ${psLiteral(started)} -Value $FilePath }`,
          ].join("; ");
          return run(POWERSHELL, [...args.slice(0, -1), `${standIns}; ${administratorsOnlyOnWindows(args.at(-1)!)}`], options);
        },
        ask: async () => false,
        hasVbscript: () => true,
        removeVncService: async () => true,
        removeAdmin: async () => true,
      });
    const both = [one(), one()];
    await Promise.all(both.map((each) => Effect.runPromise(each.restart())));
    expect(readFileSync(started, "utf8").trim()).toBe("wscript.exe");
    for (const each of both) expect(each.runsOnlyNow!()).toContain("The task is disabled");
  });

  it("takes back a new launcher that Windows does not start either way", async () => {
    vbscript = false;
    failing = "Access is denied (HRESULT 0x80070005,Register-ScheduledTask)";
    blocked = true;
    expect((await Effect.runPromise(Effect.flip(manager.install({ system: false, admin: false })))).message).toBe(words().taskRefused(failing));
    expect(manager.installed()).toBe(false);
  });

  it.each([
    ["is there and on", "<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Settings><Enabled>true</Enabled></Settings></Task>", true],
    ["is off", "<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Settings><Hidden>false</Hidden><Enabled>false</Enabled></Settings></Task>", false],
    ["says nothing of it", "<Task><Triggers><LogonTrigger><Enabled>false</Enabled></LogonTrigger></Triggers><Settings><Hidden>false</Hidden></Settings></Task>", true],
    ["is missing", undefined, false],
  ] as const)("knows whether Pots starts at sign-in when its task %s", async (_, xml, starts) => {
    task = xml;
    expect(await Effect.runPromise(manager.startsAtSignIn!)).toBe(starts);
  });
});

describe("the launchd service", () => {
  it("takes back a new plist that launchd did not load, and keeps the plist of a service it replaced", async () => {
    const plist = join(mkdtempSync(join(home, "agents-")), "LaunchAgents", "io.github.crokily.pots.plist");
    const manager = launchdManager(plist, (command, args) =>
      args[0] === "bootstrap" ? Effect.fail(userError(`${[command, ...args].join(" ")} failed: Bootstrap failed: 5: Input/output error`)) : Effect.succeed(""),
    );
    const install = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.flip(manager.install({ system: false })));
          yield* TestClock.adjust("1 minute");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer())),
      );

    const fresh = await install();
    expect(fresh.message).toBe(`launchctl bootstrap gui/${userInfo().uid} ${plist} failed: Bootstrap failed: 5: Input/output error`);
    expect(existsSync(plist)).toBe(false);
    expect(manager.installed()).toBe(false);

    writeFileSync(plist, "<plist/>\n");
    await install();
    expect(manager.installed()).toBe(true);
  });
});

describe("after a restart", () => {
  it.runIf(process.platform === "linux")("says that a gateway runs only while it runs, and waits for the next one when it ended", { timeout: 60_000 }, async () => {
    const { restarted } = await import("../src/cli/service.ts");
    const { BOTS_DIR, PID_FILE } = await import("../src/core/home.ts");
    const gateway = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "pots.js", "start"], { stdio: "ignore" });
    const bot = join(BOTS_DIR, "b");
    mkdirSync(bot, { recursive: true });
    writeFileSync(join(bot, "bot.json"), "{}");
    const errorFile = join(bot, "bot.json.error");
    const started: ReturnType<typeof gateway>[] = [];
    try {
      const first = gateway();
      started.push(first);
      writeFileSync(PID_FILE, String(first.pid));
      const result = Effect.runPromise(restarted({ pid: undefined, errors: new Map(), service: systemdManager() }, "Restarted", 20_000));
      await sleep(1_500);
      first.kill();
      await once(first, "exit");
      writeFileSync(errorFile, "boom.\n");
      await sleep(1_500);
      const second = gateway();
      started.push(second);
      writeFileSync(PID_FILE, String(second.pid));
      expect(await result).toBe(`Restarted: the gateway runs as process ${second.pid} with 0 of 1 bot.\nb is not running: boom (${errorFile}).\nSee pots service logs.`);

      second.kill();
      await once(second, "exit");
      const third = gateway();
      started.push(third);
      writeFileSync(PID_FILE, String(third.pid));
      rmSync(errorFile);
      const none = Effect.runPromise(Effect.flip(restarted({ pid: undefined, errors: new Map(), service: systemdManager() }, "Restarted", 4_000)));
      await sleep(1_000);
      third.kill();
      expect((await none).message).toMatch(/did not start again within 4 seconds; see pots service logs$/);
    } finally {
      for (const each of started) each.kill();
      rmSync(BOTS_DIR, { recursive: true, force: true });
      rmSync(PID_FILE, { force: true });
    }
  });
});

describe("pots service restart", () => {
  it.runIf(process.platform === "linux" && !existsSync("/etc/systemd/system/pots.service"))("waits for the new gateway, then says which Pots runs, with which bots, and why a bot does not", { timeout: 120_000 }, async () => {
    const { TestGateway } = await import("./support/gateway.ts");
    const { startFakeModel } = await import("./support/fake-model.ts");
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const bin = mkdtempSync(join(home, "bin-"));
    writeFileSync(
      join(bin, "systemctl"),
      '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\n[ "$*" = "--user restart pots.service" ] || exit 1\npid=$(cat "$POTS_HOME/gateway.pid")\nkill -TERM "$pid"\nwhile kill -0 "$pid" 2>/dev/null; do sleep 0.1; done\n',
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\necho "sudo $*" >> "$(dirname "$0")/calls"\nexit 1\n', { mode: 0o755 });
    const model = await startFakeModel();
    const gateway = new TestGateway({ model });
    try {
      await gateway.start();
      const broken = join(gateway.home, "bots", "broken");
      mkdirSync(broken);
      writeFileSync(join(broken, "bot.json"), "{");
      const restart = gateway.run(["service", "restart"], { env: fakeSystem(bin) });
      expect(await gateway.exited()).toBe(0);
      await gateway.start();
      const result = await restart;
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readFileSync(join(bin, "calls"), "utf8")).toBe("--user restart pots.service\n");
      const pid = readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim();
      const errorFile = join(broken, "bot.json.error");
      const error = readFileSync(errorFile, "utf8").trim().split("\n")[0]!.replace(/\.$/, "");
      expect(result.stdout).toBe(`Restarted: Pots ${version} runs as process ${pid} with 1 of 2 bots: coworker.\nbroken is not running: ${error} (${errorFile}).\nSee pots service logs.\n`);
    } finally {
      await gateway.dispose();
      await model.close();
    }
  });
});

describe("pots service install", () => {
  it.runIf(process.platform === "linux" && !existsSync("/etc/systemd/system/pots.service"))("restarts the gateway once, waits for the new one, then says which Pots runs, with which bots", { timeout: 120_000 }, async () => {
    const { TestGateway } = await import("./support/gateway.ts");
    const { startFakeModel } = await import("./support/fake-model.ts");
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const bin = mkdtempSync(join(home, "bin-"));
    writeFileSync(
      join(bin, "systemctl"),
      '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\n[ "$*" = "--user restart pots.service" ] || exit 0\npid=$(cat "$POTS_HOME/gateway.pid")\nkill -TERM "$pid"\nwhile kill -0 "$pid" 2>/dev/null; do sleep 0.1; done\n',
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "loginctl"), '#!/bin/sh\n[ "$1" = show-user ] && exec echo yes\necho "loginctl $*" >> "$(dirname "$0")/calls"\n', { mode: 0o755 });
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\necho "sudo $*" >> "$(dirname "$0")/calls"\nexit 1\n', { mode: 0o755 });
    const model = await startFakeModel();
    const gateway = new TestGateway({ model });
    try {
      await gateway.start();
      const env = fakeSystem(bin);
      const install = gateway.run(["service", "install"], { env });
      expect(await gateway.exited()).toBe(0);
      await gateway.start();
      const result = await install;
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readFileSync(join(bin, "calls"), "utf8")).toBe(
        ["--user show-environment", `loginctl enable-linger ${userInfo().username}`, "--user daemon-reload", "--user enable pots.service", "--user restart pots.service", ""].join("\n"),
      );
      expect(existsSync(join(env.HOME!, ".config/systemd/user/pots.service"))).toBe(true);
      const pid = readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim();
      expect(result.stdout).toBe(`Installed and started (systemd --user): Pots ${version} runs as process ${pid} with 1 bot: coworker.\n`);
    } finally {
      await gateway.dispose();
      await model.close();
    }
  });
});
