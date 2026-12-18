import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { afterAll, describe, expect, it } from "vitest";

// The systemd service on Linux, with unit files in a folder of the test's own and the commands recorded, not run. These
// tests run on every system: the decisions are in the code, not in systemd.

const home = mkdtempSync(join(tmpdir(), "pots-service-"));
// Before service.ts reads it, so an install makes its folder here and never in ~/.pots.
process.env.POTS_HOME = join(home, "pots");
const { notYours, systemdManager } = await import("../src/cli/service.ts");
const { userError } = await import("../src/cli/control.ts");

afterAll(() => rmSync(home, { recursive: true, force: true }));

/**
 * The environment of a pots command whose systemctl, loginctl and sudo are the scripts in bin, which must run: where
 * they could not (a folder mounted noexec), the command would take the computer's own from PATH. A HOME, runtime folder
 * and session bus of its own as well, so that even this computer's systemctl reaches no user manager of this computer.
 */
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

/** fails: commands that fail, as systemctl does where there is no systemd manager. */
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
    // The kernel's kill of one of its processes for memory, such as an MCP server's, does not stop the gateway.
    expect(readFileSync(files.user, "utf8")).toContain("\nOOMPolicy=continue\n");
    expect(commands).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable pots.service",
      "systemctl --user restart pots.service",
      `loginctl enable-linger ${userInfo().username}`,
    ]);
    expect(manager.installed()).toBe(true);

    // A system service of this user's would replace the other user's.
    commands.length = 0;
    const system = await Effect.runPromise(Effect.flip(manager.install({ system: true })));
    expect(system.message).toBe(`a system service of user someone-else is installed (${files.system}); use a user service: pots service install`);
    expect(commands).toEqual([]);
    await Effect.runPromise(manager.uninstall());
    expect(commands).toEqual(["systemctl --user disable --now pots.service", "systemctl --user daemon-reload"]);
    expect(existsSync(files.user)).toBe(false);
    expect(readFileSync(files.system, "utf8")).toContain("User=someone-else");
  });

  it("brings a unit that an older version wrote up to date when it restarts", async () => {
    const { files, commands, manager } = setUp();
    await Effect.runPromise(manager.install({ system: false }));
    const current = readFileSync(files.user, "utf8");
    const old = current.replace("OOMPolicy=continue\n", "");
    writeFileSync(files.user, old);
    commands.length = 0;
    await Effect.runPromise(manager.restart());
    expect(readFileSync(files.user, "utf8")).toBe(current);
    expect(commands).toEqual(["systemctl --user daemon-reload", "systemctl --user restart pots.service"]);

    // Up to date, or not written by Pots: only the restart.
    commands.length = 0;
    await Effect.runPromise(manager.restart());
    const own = "[Service]\nExecStart=/usr/bin/node pots.js start\nTimeoutStopSec=30\n";
    writeFileSync(files.user, own);
    await Effect.runPromise(manager.restart());
    expect(readFileSync(files.user, "utf8")).toBe(own);
    expect(commands).toEqual(["systemctl --user restart pots.service", "systemctl --user restart pots.service"]);
  });

  it("writes no unit where systemd's user manager does not answer, and takes back a new unit that did not start", async () => {
    // A container, or WSL without systemd: nothing is written, so the service does not count as installed.
    const none = setUp(undefined, ["systemctl --user show-environment"]);
    const error = await Effect.runPromise(Effect.flip(none.manager.install({ system: false })));
    expect(error.message).toBe(
      "systemctl --user show-environment failed: Failed to connect to bus: No medium found. Without systemd's user manager, Pots cannot be a service here; run the gateway without one: pots start",
    );
    expect(none.commands).toEqual(["systemctl --user show-environment"]);
    expect(existsSync(none.files.user)).toBe(false);
    expect(none.manager.installed()).toBe(false);

    // A step after the unit is written fails: a new unit goes again.
    const fresh = setUp(undefined, ["systemctl --user restart pots.service"]);
    await Effect.runPromise(Effect.flip(fresh.manager.install({ system: false })));
    expect(fresh.commands).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable pots.service",
      "systemctl --user restart pots.service",
      "systemctl --user disable pots.service",
      "systemctl --user daemon-reload",
    ]);
    expect(fresh.manager.installed()).toBe(false);

    // An installed service that does not start again after an update stays installed.
    const update = setUp(undefined, ["systemctl --user restart pots.service"]);
    mkdirSync(join(update.files.user, ".."));
    writeFileSync(update.files.user, "# Written by pots service install.\n");
    await Effect.runPromise(Effect.flip(update.manager.install({ system: false })));
    expect(update.manager.installed()).toBe(true);

    // The same with --system.
    // Asked through sudo, as the steps after it: root reaches systemd also without the system bus.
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
    // The write failed: a unit that is there now is another install's, made after this one looked.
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

  // A file size limit (ulimit -f, a shell's) makes the write fail with EFBIG after part of the unit, as a full disk does.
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
      // A file that is not there yet: the folder it goes into.
      const told = notYours(join(agents, "pots.plist"), other);
      expect(told).toContain(`${agents} belongs to `);
      expect(told).toContain(`. To make it yours: sudo chown "$(whoami)" '${agents}'`);
      // This user's own read-only file: the folder's owner is not why.
      writeFileSync(join(agents, "mine.plist"), "");
      expect(notYours(join(agents, "mine.plist"), own)).toBeUndefined();
      // Through a link to a folder outside the home folder: nothing to make one's own.
      const outside = mkdtempSync(join(home, "shared-"));
      symlinkSync(outside, join(homeFolder, "shared"));
      expect(notYours(join(homeFolder, "shared", "pots.service"), other)).toBeUndefined();
      // A folder whose name the shell would read: quoted.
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

describe("stopping the Windows gateway", () => {
  it.each(["stuck", "restarted", "exited", "killed", "launcher", "stopped"])("checks which gateway is left after stopping the task: %s", async (outcome) => {
    const { stopWindowsGateway } = await import("../src/cli/service.ts");
    const { PID_FILE } = await import("../src/core/home.ts");
    mkdirSync(process.env.POTS_HOME!, { recursive: true });
    let pid: number | undefined = 123;
    writeFileSync(PID_FILE, String(pid));
    const result = await Effect.runPromiseExit(
      stopWindowsGateway(
        (command, args) => {
          if (command === "powershell.exe") {
            if (outcome === "launcher") return Effect.succeed("Running");
            if (outcome !== "stopped") return Effect.fail(userError("could not stop the task"));
            pid = undefined;
            return Effect.succeed(args.at(-1)!.startsWith("Stop-") ? "Running" : "Ready");
          }
          expect(outcome).not.toBe("stopped");
          expect([command, ...args]).toEqual(["taskkill", "/PID", "123", "/T", "/F"]);
          if (outcome === "restarted") {
            pid = 456;
            writeFileSync(PID_FILE, String(pid));
          } else if (outcome !== "stuck") pid = undefined;
          return outcome === "stuck" || outcome === "exited" ? Effect.fail(userError("taskkill failed")) : Effect.succeed("");
        },
        () => pid,
        async () => false,
      ),
    );
    if (outcome === "launcher") {
      expect(Exit.isFailure(result) && String(Cause.squash(result.cause))).toContain("task is still running");
    } else if (pid === undefined) {
      expect(Exit.isSuccess(result)).toBe(true);
      expect(existsSync(PID_FILE)).toBe(false);
    } else {
      expect(Exit.isFailure(result) && String(Cause.squash(result.cause))).toContain("still running as process " + pid);
      expect(readFileSync(PID_FILE, "utf8")).toBe(String(pid));
    }
    rmSync(PID_FILE, { force: true });
  });
});

describe("after a restart", () => {
  it.runIf(process.platform === "linux")("says that a gateway runs only while it runs, and waits for the next one when it ended", { timeout: 60_000 }, async () => {
    const { restarted } = await import("../src/cli/service.ts");
    const { BOTS_DIR, PID_FILE } = await import("../src/core/home.ts");
    // Processes whose command line is a gateway's, as runningGateway reads it.
    const gateway = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "pots.js", "start"], { stdio: "ignore" });
    const bot = join(BOTS_DIR, "b");
    mkdirSync(bot, { recursive: true });
    writeFileSync(join(bot, "bot.json"), "{}");
    const errorFile = join(bot, "bot.json.error");
    const started: ReturnType<typeof gateway>[] = [];
    try {
      // It ends after it wrote why it could not start the bot, and the service starts the next one.
      const first = gateway();
      started.push(first);
      writeFileSync(PID_FILE, String(first.pid));
      const result = Effect.runPromise(restarted({ pid: undefined, errors: new Map() }, "Restarted", 20_000));
      await sleep(1_500);
      first.kill();
      await once(first, "exit");
      writeFileSync(errorFile, "boom.\n");
      await sleep(1_500);
      const second = gateway();
      started.push(second);
      writeFileSync(PID_FILE, String(second.pid));
      expect(await result).toBe(`Restarted: the gateway runs as process ${second.pid} with 0 of 1 bot.\nb is not running: boom (${errorFile}).\nSee pots service logs.`);

      // It ends, and none comes after it.
      second.kill();
      await once(second, "exit");
      const third = gateway();
      started.push(third);
      writeFileSync(PID_FILE, String(third.pid));
      rmSync(errorFile);
      const none = Effect.runPromise(Effect.flip(restarted({ pid: undefined, errors: new Map() }, "Restarted", 4_000)));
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
  // Not where this user has a system service: the command would take that one, and its unit is not the test's.
  it.runIf(process.platform === "linux" && !existsSync("/etc/systemd/system/pots.service"))("waits for the new gateway, then says which Pots runs, with which bots, and why a bot does not", { timeout: 120_000 }, async () => {
    const { TestGateway } = await import("./support/gateway.ts");
    const { startFakeModel } = await import("./support/fake-model.ts");
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    // systemd played by scripts: a restart stops the gateway as systemd does, with SIGTERM, and waits until it ended;
    // the test starts the new one. HOME of its own, so no unit of this computer is read or brought up to date.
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
    // systemd played by scripts, as for pots service restart; the install's other steps only answer.
    const bin = mkdtempSync(join(home, "bin-"));
    writeFileSync(
      join(bin, "systemctl"),
      '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\n[ "$*" = "--user restart pots.service" ] || exit 0\npid=$(cat "$POTS_HOME/gateway.pid")\nkill -TERM "$pid"\nwhile kill -0 "$pid" 2>/dev/null; do sleep 0.1; done\n',
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "loginctl"), '#!/bin/sh\necho "loginctl $*" >> "$(dirname "$0")/calls"\n', { mode: 0o755 });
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
        ["--user show-environment", "--user daemon-reload", "--user enable pots.service", "--user restart pots.service", `loginctl enable-linger ${userInfo().username}`, ""].join("\n"),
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
