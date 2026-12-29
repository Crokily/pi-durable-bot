import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "pots-task-priority-"));
process.env.POTS_HOME = home;
const { run, windowsManager } = await import("../src/cli/service.ts");
const { SETTINGS_FILE } = await import("../src/pages/settings.ts");

const POWERSHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const hasPowerShell = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;

describe("Windows' task for Pots", () => {
  const say = vi.spyOn(console, "log").mockImplementation(() => {});
  const said = () => say.mock.calls.map(([line]) => line as string);
  let scripts: string[];
  const manager = (exec: typeof run) => windowsManager({ exec, ask: async () => false, hasVbscript: () => true, removeVncService: async () => true, removeAdmin: async () => true });
  const recorded = manager((_, args) => Effect.sync(() => (scripts.push(args.at(-1)!), args.at(-1)!.includes("Stop-ScheduledTask") ? "Ready" : "")));
  const install = () => recorded.install({ system: false, admin: false });
  beforeEach(() => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home);
    scripts = [];
    say.mockClear();
  });
  afterAll(() => {
    say.mockRestore();
    rmSync(home, { recursive: true, force: true });
  });

  it("is made with priority 4, which is normal, or with taskPriority of settings.json", async () => {
    const made = () => scripts.map((script) => /New-ScheduledTaskSettingsSet [^;]* -Priority (\d+);/.exec(script)?.[1]).find(Boolean);
    await Effect.runPromise(install());
    expect(made()).toBe("4");
    writeFileSync(SETTINGS_FILE, JSON.stringify({ taskPriority: 7 }));
    scripts = [];
    await Effect.runPromise(install());
    expect(made()).toBe("7");
  });

  it.each(["7", 11, 4.5])("is neither made nor changed with the taskPriority %j, which Task Scheduler does not have, and still starts", async (taskPriority) => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ taskPriority }));
    const problem = `${SETTINGS_FILE}: "taskPriority" must be a priority of Windows' Task Scheduler, from 0 to 10`;
    expect((await Effect.runPromise(Effect.flip(install()))).message).toBe(problem);
    expect(scripts).toEqual([]);
    await Effect.runPromise(recorded.restart());
    expect(said()).toEqual([`${problem}. Windows' task "Pots" keeps the priority it has.`]);
    expect(scripts.some((script) => script.includes("Set-ScheduledTask"))).toBe(false);
    expect(scripts.at(-1)).toContain("Start-ScheduledTask -TaskName 'Pots'");
  });

  it.runIf(hasPowerShell).each([
    ["gets 4 when an older Pots made it", 7, undefined, [], "set 4, start"],
    ["stays as it is with 4", 4, undefined, [], "start"],
    ["gets taskPriority of settings.json", 4, 7, [], "set 7, start"],
    ["stays as it is with that taskPriority", 7, 7, [], "start"],
    ["gets it through pots admin when an administrator made it", 7, undefined, ["user"], "set 4, start"],
    ["starts also when nobody may change it", 7, undefined, ["user", "pots admin"], "start"],
  ] as const)("at a restart %s", async (_, has, taskPriority, refused, does) => {
    if (taskPriority !== undefined) writeFileSync(SETTINGS_FILE, JSON.stringify({ taskPriority }));
    const log = join(home, "task.log");
    const add = (text: string) => `Add-Content -LiteralPath '${log}' -Value ${text}`;
    const standIns = (who: "user" | "pots admin") => [
      "$ProgressPreference = 'SilentlyContinue'",
      `function Get-ScheduledTask { [CmdletBinding()] param([string] $TaskName) [pscustomobject]@{ State = 'Ready'; Settings = [pscustomobject]@{ Priority = ${has} } } }`,
      "function Stop-ScheduledTask { [CmdletBinding()] param([string] $TaskName) }",
      `function Set-ScheduledTask { [CmdletBinding()] param($InputObject) ${(refused as readonly string[]).includes(who) ? "Write-Error -Category PermissionDenied -Message 'Access is denied.'" : `${add('"set $($InputObject.Settings.Priority)"')}; $InputObject`} }`,
      `function Start-ScheduledTask { [CmdletBinding()] param([string] $TaskName) ${add("'start'")} }`,
    ].join("; ");
    const through = manager((command, args, options) => {
      const who = command === process.execPath && args[1] === "admin" ? "pots admin" : "user";
      return run(POWERSHELL, [...args.slice(who === "user" ? 0 : 3, -1), `${standIns(who)}; ${args.at(-1)}`], options);
    });
    await Effect.runPromise(through.restart());
    expect(readFileSync(log, "utf8").trim().split(/\r?\n/).join(", ")).toBe(does);
    expect(said()).toEqual(refused.length === 2 ? [expect.stringContaining('its task "Pots" priority 4, so it keeps the one it has')] : []);
  });
});
