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
const { words } = await import("../src/cli/words.ts");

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

  it.each(["7", 0, 5])("is neither made nor changed with the taskPriority %j, which Pots does not have, and still starts", async (taskPriority) => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ taskPriority }));
    const problem = `${SETTINGS_FILE}: "taskPriority" must be 4 (normal) or 7 (behind other programs)`;
    expect((await Effect.runPromise(Effect.flip(install()))).message).toBe(problem);
    expect(scripts).toEqual([]);
    await Effect.runPromise(recorded.restart());
    expect(said()).toEqual([`${problem}. Windows' task "Pots" keeps the priority it has.`]);
    expect(scripts.some((script) => script.includes("Set-ScheduledTask"))).toBe(false);
    expect(scripts.at(-1)).toContain("Start-ScheduledTask -TaskName 'Pots'");
  });

  const DENIED = "Write-Error -Category PermissionDenied -Message 'Access is denied.'";
  interface Given {
    readonly has: number;
    readonly taskPriority?: number;
    readonly refused?: readonly ("user" | "pots admin")[];
    readonly off?: true;
    readonly from?: "Normal" | "BelowNormal";
  }
  // A process raises itself to normal only on Windows: https://man7.org/linux/man-pages/man2/setpriority.2.html
  const raised: [string, Given, string, "runsOnlyNow"][] = process.platform === "win32" ? [["is left alone when it is off, and Pots gives its launcher 4", { has: 7, off: true, refused: ["user", "pots admin"], from: "BelowNormal" }, "launcher Normal", "runsOnlyNow"]] : [];
  it.runIf(hasPowerShell).each<[string, Given, string, ("priorityRefused" | "runsOnlyNow")?]>([
    ["gets 4 when an older Pots made it", { has: 7 }, "set 4, start"],
    ["stays as it is with 4", { has: 4 }, "start"],
    ["gets taskPriority of settings.json", { has: 4, taskPriority: 7 }, "set 7, start"],
    ["stays as it is with that taskPriority", { has: 7, taskPriority: 7 }, "start"],
    ["gets it through pots admin when an administrator made it", { has: 7, refused: ["user"] }, "set 4, start"],
    ["starts also when nobody may change it, and Pots says so", { has: 7, refused: ["user", "pots admin"] }, "start", "priorityRefused"],
    ["is left alone when it is off, and Pots gives its launcher the taskPriority", { has: 7, off: true, taskPriority: 7, from: "Normal" }, "launcher BelowNormal", "runsOnlyNow"],
    ...raised,
  ])("at a restart %s", async (_, { has, taskPriority, refused = [], off = false, from }, does, says) => {
    if (taskPriority !== undefined) writeFileSync(SETTINGS_FILE, JSON.stringify({ taskPriority }));
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "gateway.vbs"), "");
    const log = join(home, "task.log");
    const add = (text: string) => `Add-Content -LiteralPath '${log}' -Value ${text}`;
    const standIns = (who: "user" | "pots admin") => [
      "$ProgressPreference = 'SilentlyContinue'",
      ...(from ? [`[Diagnostics.Process]::GetCurrentProcess().PriorityClass = '${from}'`] : []),
      `function Get-ScheduledTask { [CmdletBinding()] param([string] $TaskName) [pscustomobject]@{ State = '${off ? "Disabled" : "Ready"}'; Settings = [pscustomobject]@{ Priority = ${has} } } }`,
      "function Stop-ScheduledTask { [CmdletBinding()] param([string] $TaskName) }",
      `function Set-ScheduledTask { [CmdletBinding()] param($InputObject) ${refused.includes(who) ? DENIED : `${add('"set $($InputObject.Settings.Priority)"')}; $InputObject`} }`,
      `function Start-ScheduledTask { [CmdletBinding()] param([string] $TaskName) ${off ? DENIED : add("'start'")} }`,
      `function Start-Process { [CmdletBinding()] param([string] $FilePath, [string] $ArgumentList) ${add('"launcher $([Diagnostics.Process]::GetCurrentProcess().PriorityClass)"')} }`,
    ].join("; ");
    const through = manager((command, args, options) => {
      const who = command === process.execPath && args[1] === "admin" ? "pots admin" : "user";
      const script = process.platform === "win32" ? args.at(-1)! : args.at(-1)!.replace(/\[Security\.Principal\.WindowsPrincipal\].*?IsInRole\(544\)/, "$false");
      return run(POWERSHELL, [...args.slice(who === "user" ? 0 : 3, -1), `${standIns(who)}; ${script}`], options);
    });
    await Effect.runPromise(through.restart());
    expect(readFileSync(log, "utf8").trim().split(/\r?\n/).join(", ")).toBe(does);
    expect([...said(), ...[through.runsOnlyNow!()].filter(Boolean)]).toEqual(
      says === "priorityRefused" ? [words().priorityRefused(4)] : says === "runsOnlyNow" ? [expect.stringContaining("it does not start by itself when you sign in")] : [],
    );
  });
});
