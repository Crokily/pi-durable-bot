import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vitest";

// The systemd service on Linux, with unit files in a folder of the test's own and the commands recorded, not run. These
// tests run on every system: the decisions are in the code, not in systemd.

const home = mkdtempSync(join(tmpdir(), "pots-service-"));
// Before service.ts reads it, so an install makes its folder here and never in ~/.pots.
process.env.POTS_HOME = join(home, "pots");
const { systemdManager } = await import("../src/cli/service.ts");
const { userError } = await import("../src/cli/control.ts");

afterAll(() => rmSync(home, { recursive: true, force: true }));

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
    const noSystem = setUp(undefined, ["systemctl show-environment"]);
    expect((await Effect.runPromise(Effect.flip(noSystem.manager.install({ system: true })))).message).toMatch(/^systemctl show-environment failed: .*\. Without systemd, Pots cannot be a service here; run the gateway without one: pots start$/);
    expect(noSystem.commands).toEqual(["systemctl show-environment"]);
    const system = setUp(undefined, ["sudo systemctl restart pots.service"]);
    await Effect.runPromise(Effect.flip(system.manager.install({ system: true })));
    expect(system.commands).toEqual([
      "systemctl show-environment",
      `sudo tee ${system.files.system}`,
      "sudo systemctl daemon-reload",
      "sudo systemctl enable pots.service",
      "sudo systemctl restart pots.service",
      "sudo systemctl disable pots.service",
      `sudo rm -f ${system.files.system}`,
      "sudo systemctl daemon-reload",
    ]);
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
      const restart = gateway.run(["service", "restart"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: mkdtempSync(join(home, "home-")) } });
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
      const userHome = mkdtempSync(join(home, "home-"));
      const install = gateway.run(["service", "install"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: userHome } });
      expect(await gateway.exited()).toBe(0);
      await gateway.start();
      const result = await install;
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readFileSync(join(bin, "calls"), "utf8")).toBe(
        ["--user show-environment", "--user daemon-reload", "--user enable pots.service", "--user restart pots.service", `loginctl enable-linger ${userInfo().username}`, ""].join("\n"),
      );
      expect(existsSync(join(userHome, ".config/systemd/user/pots.service"))).toBe(true);
      const pid = readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim();
      expect(result.stdout).toBe(`Installed and started (systemd --user): Pots ${version} runs as process ${pid} with 1 bot: coworker.\n`);
    } finally {
      await gateway.dispose();
      await model.close();
    }
  });
});
