import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { asAdministrator, powershellArguments, powershellFile, psLiteral } from "../src/windows/powershell.ts";

const POWERSHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const run = (args: readonly string[]) => spawnSync(POWERSHELL, args, { encoding: "utf8" });
const dir = mkdtempSync(join(tmpdir(), "pots-powershell-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(run(["-NoProfile", "-Command", "exit 0"]).status !== 0)("PowerShell as Pots starts it", { timeout: 60_000 }, () => {
  it("says only why a script failed, in UTF-8, and stops there", () => {
    const { status, stdout, stderr } = run(powershellArguments("Write-Output 'one'; Write-Error -Category PermissionDenied -ErrorId Refused -Message '拒绝访问。'; Write-Output 'two'"));
    expect([status, stdout.trim(), stderr]).toEqual([1, "one", "拒绝访问 (Refused)"]);
  });

  it("gives what a script that works says", () => {
    const { status, stdout, stderr } = run(powershellArguments("Write-Output 'fine'"));
    expect([status, stdout.trim(), stderr]).toEqual([0, "fine", ""]);
  });

  it.runIf(process.platform === "win32")("passes a script to the process that Windows starts as administrator, and gives its exit code", () => {
    const file = join(dir, "it's 张三.txt");
    const words = `"C:\\Users\\张三\\.pots\\bin\\admin.vbs" and 'one' \\"two\\\\"`;
    const { status, stderr } = run(powershellArguments(asAdministrator(`Set-Content -Encoding UTF8 -LiteralPath ${psLiteral(file)} -Value ${psLiteral(words)}; exit 5`)));
    expect([status, stderr]).toEqual([5, ""]);
    expect(readFileSync(file, "utf8").replace("\ufeff", "").trim()).toBe(words);
  });

  it("runs a file with its parameters, and gives its exit code", () => {
    const file = join(dir, "it's a script.ps1");
    writeFileSync(file, "param([string]$Source, [string]$Hashes)\nWrite-Output \"$Source|$Hashes\"\nexit 7\n");
    const { status, stdout } = run(powershellFile(file, { Source: "C:\\Users\\O'Brien\\files", Hashes: "a.exe=1,b.dll=2" }));
    expect([status, stdout.trim()]).toEqual([7, "C:\\Users\\O'Brien\\files|a.exe=1,b.dll=2"]);
  });
});
