/**
 * Pots on a Windows without VBScript, on a disposable Windows computer (GitHub's runners). The runner's account is the
 * built-in Administrator, which gets its full token everywhere, so pots admin would run a command itself. What must go
 * through Windows' task "Pots admin" runs with the token of an administrator's normal window: scripts/filtered.ps1.
 *
 *   node scripts/no-vbscript-test.ts <scenario> <package of main .tgz> <package of the fix .tgz> <folder for the files>
 *
 * missing   VBScript is removed first. main's Pots does not start (the control); the fix installs, starts again after a
 *           kill, restarts, runs pots admin, and uninstalls.
 * chinese   The same with the fix only, in a POTS_HOME whose name is Chinese.
 * healthy   VBScript stays. main's and the fix's launchers and tasks are the same, byte for byte, and the fix works.
 * lost      The fix installed with VBScript, VBScript removed, then pots service restart and pots admin --setup.
 * upgrade   main's Pots installed with VBScript, VBScript removed, then the installer with the fix.
 * medium    As missing, without the control, and with everything a person types run without administrator rights.
 * denied    main's Pots installed with administrator rights, VBScript removed, then pots service restart of the fix
 *           without administrator rights: Windows may refuse to change the task.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coworker, startFakeModel } from "../test/support/fake-model.ts";

const [scenario, basePackage, fixPackage, keepFolder] = [process.argv[2]!, ...process.argv.slice(3, 6).map((path) => resolve(path))] as [string, string, string, string];
if (process.platform !== "win32" || !process.env.GITHUB_ACTIONS) throw new Error("this removes a feature of Windows and installs Pots, so it runs only on GitHub's Windows runners");

const repo = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(homedir(), "no-vbscript-"));
const potsHome = scenario === "chinese" ? join(homedir(), "张三 的 Pots") : join(homedir(), ".pots");
const bin = join(potsHome, "bin");
const dll = join(process.env.SystemRoot!, "System32", "vbscript.dll");
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
mkdirSync(keepFolder, { recursive: true });

let step = "start";
const passed: string[] = [];
function ok(what: string): void {
  passed.push(what);
  console.log(`  PASS  ${what}`);
}
function say(what: string): void {
  step = what;
  console.log(`\n=== ${what}`);
}
function check(value: unknown, what: string): asserts value {
  if (!value) throw new Error(`${step}: not so: ${what}`);
  ok(what);
}

/** Windows PowerShell with this process's administrator rights, only for the test's own looks and set-up. */
function powershell(script: string): string {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (["PSMODULEPATH", "PSEXECUTIONPOLICYPREFERENCE"].includes(key.toUpperCase())) delete env[key];
  const text = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; ${script}; exit 0`;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")], { env, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`${step}: PowerShell failed: ${script}\n${run.stdout}${run.stderr}`);
  return run.stdout.trim();
}

const withoutNode = process.env
  .PATH!.split(delimiter)
  .filter((dir) => dir && !existsSync(join(dir, "node.exe")))
  .join(delimiter);
const personEnv: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env))
  if (value !== undefined && !["PATH", "PSMODULEPATH", "PSEXECUTIONPOLICYPREFERENCE", "POTS_HOME", "POTS_NO_INIT", "PI_CODING_AGENT_DIR"].includes(key.toUpperCase())) personEnv[key] = value;
Object.assign(personEnv, { PATH: `${bin}${delimiter}${withoutNode}`, NO_COLOR: "1", ...(scenario === "chinese" ? { POTS_HOME: potsHome } : {}) });

const RUNNER = join(work, "person.mjs");
writeFileSync(
  RUNNER,
  `import { spawnSync } from "node:child_process";
import { openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const base = process.argv[2];
const { command, args, env, cwd } = JSON.parse(readFileSync(base + ".json", "utf8"));
const out = openSync(base + ".out", "a");
const run = spawnSync(command, args, { env, cwd, stdio: ["ignore", out, out], windowsHide: true });
writeFileSync(base + ".part", String(run.status ?? run.error ?? run.signal));
renameSync(base + ".part", base + ".exit");
`,
);
let runs = 0;

/** One command, from a task as the gateway is, or with a normal window's token. */
async function person(command: string, args: readonly string[], env: Record<string, string> = {}, seconds = 600, level: "Limited" | "Filtered" = "Limited"): Promise<{ code: string; out: string }> {
  const base = join(work, `run-${++runs}`);
  const task = `person-${runs}`;
  console.log(`\n${level === "Filtered" ? "(without administrator rights) " : ""}$ ${command} ${args.join(" ")}`);
  writeFileSync(`${base}.json`, JSON.stringify({ command, args, env: { ...personEnv, ...env }, cwd: homedir() }));
  const line = `"${process.execPath}" "${RUNNER}" "${base}"`;
  if (level === "Filtered") spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& '${join(repo, "scripts", "filtered.ps1")}' '${line}'`], { stdio: ["ignore", "inherit", "inherit"] });
  else powershell(
    `$a = New-ScheduledTaskAction -Execute '${process.execPath}' -Argument '"${RUNNER}" "${base}"'; $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited; Register-ScheduledTask -TaskName '${task}' -Action $a -Principal $p -Force | Out-Null; Start-ScheduledTask -TaskName '${task}'`,
  );
  const deadline = Date.now() + seconds * 1_000;
  while (!existsSync(`${base}.exit`)) {
    if (Date.now() > deadline) throw new Error(`${step}: ${command} ${args.join(" ")} did not end within ${seconds} s:\n${existsSync(`${base}.out`) ? readFileSync(`${base}.out`, "utf8") : "(no output)"}`);
    await pause(200);
  }
  if (level === "Limited") powershell(`Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false`);
  const result = { code: readFileSync(`${base}.exit`, "utf8"), out: readFileSync(`${base}.out`, "utf8") };
  console.log(`${result.out.trimEnd()}\n(exit code ${result.code})`);
  return result;
}

/** pots.cmd as a person runs it; cmd cannot read a pots.cmd with a Chinese path, which is another fault than this one. */
const potsAs = (as: typeof person, ...args: string[]) =>
  scenario === "chinese"
    ? as(join(potsHome, "node", "node.exe"), [join(potsHome, "node", "node_modules", "pi-durable-bot", "dist", "cli", "pots.js"), ...args])
    : as("cmd.exe", ["/d", "/c", join(bin, "pots.cmd"), ...args]);
const pots = (...args: string[]) => potsAs(scenario === "medium" ? normal : person, ...args);
const potsNormal = (...args: string[]) => potsAs(normal, ...args);
const normal: typeof person = (command, args, env, seconds) => person(command, args, env, seconds, "Filtered");
async function must(run: Promise<{ code: string; out: string }>): Promise<string> {
  const { code, out } = await run;
  if (code !== "0") throw new Error(`${step}: exit code ${code}`);
  return out;
}

function gatewayPid(): number | undefined {
  try {
    const pid = Number(readFileSync(join(potsHome, "gateway.pid"), "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}
async function botAnswers(): Promise<number> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const pid = gatewayPid();
    if (pid !== undefined && /^ci: .*(idle|working)/m.test((await pots("status")).out)) {
      const answer = await must(pots("chat", "--bot", "ci", "-m", "hello", "--timeout", "120"));
      check(answer.includes("CI: ack: [wake] DM"), `the bot answers in pots chat (gateway process ${pid})`);
      return pid;
    }
    if (Date.now() > deadline) throw new Error(`${step}: the bot did not run within 2 minutes`);
    await pause(1_000);
  }
}

const processes = () => powershell(`Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'wscript.exe','cmd.exe','node.exe' -and $_.CommandLine -match 'gateway\\.(vbs|js)|admin\\.(vbs|js)|pots\\.js"? start' } | ForEach-Object { $w = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; "$($_.ProcessId) parent $($_.ParentProcessId) session $($_.SessionId) window '$($w.MainWindowTitle)' $($_.CommandLine)" }`);
const taskXml = (name: string) => powershell(`if (Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue) { Export-ScheduledTask -TaskName '${name}' } else { 'absent' }`);
const launchers = () => (existsSync(bin) ? readdirSync(bin).filter((file) => /^(gateway|admin)\./.test(file)).sort() : []);

function keep(label: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  for (const file of launchers()) files[file] = readFileSync(join(bin, file));
  for (const [task, file] of [["Pots", "task-Pots.xml"], ["Pots admin", "task-Pots-admin.xml"]] as const) files[file] = Buffer.from(taskXml(task));
  const dir = join(keepFolder, label);
  mkdirSync(dir, { recursive: true });
  for (const [file, bytes] of Object.entries(files)) writeFileSync(join(dir, file), bytes);
  return files;
}

function launcherIs(kind: "js" | "vbs", admin: "js" | "vbs" = kind): void {
  const args = (name: string, ending: string) => (ending === "js" ? `//Nologo //E:JScript "${join(bin, `${name}.js`)}"` : `"${join(bin, `${name}.vbs`)}"`);
  const action = (task: string) => powershell(`(Get-ScheduledTask -TaskName '${task}').Actions | ForEach-Object { $_.Execute + ' ' + $_.Arguments }`);
  check(existsSync(join(bin, `gateway.${kind}`)) && !existsSync(join(bin, `gateway.${kind === "js" ? "vbs" : "js"}`)), `the launchers are ${launchers().join(", ")}`);
  const gateway = action("Pots");
  check(gateway === `wscript.exe ${args("gateway", kind)}`, `the task Pots runs ${gateway}`);
  const own = action("Pots admin");
  check(own === `wscript.exe ${args("admin", admin)}`, `the task Pots admin runs ${own}`);
}

const server = createServer((_, response) => response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(readFileSync(join(repo, "scripts", "install.ps1"))));
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const install = async (pkg: string, as = scenario === "medium" ? normal : person) => {
  const out = await must(as("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm http://127.0.0.1:${(server.address() as AddressInfo).port}/install.ps1 | iex`], { POTS_PACKAGE: pkg }));
  return out;
};
const init = () => pots("init", "--yes", "--name", "CI", "--model", "fake/coworker", "--judge", "off", "--no-chat");

const model = await startFakeModel((request) => {
  const last = request.messages.at(-1);
  const command = last?.role === "user" ? /please run: (.+)$/m.exec(last.content)?.[1] : undefined;
  return command ? { call: { name: "bash", arguments: { command } } } : coworker(request);
});
const piDir = join(homedir(), ".pi", "agent");
mkdirSync(piDir, { recursive: true });
const fake = { baseUrl: model.url, api: "openai-completions", apiKey: "fake", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "coworker", contextWindow: 128_000 }] };
writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake } }, null, 2));

function removeVbscript(): void {
  say("Remove VBScript from Windows");
  console.log(powershell("Get-WindowsCapability -Online -Name 'VBSCRIPT*' | Where-Object State -eq Installed | Remove-WindowsCapability -Online | Format-List Online, RestartNeeded; Get-WindowsCapability -Online -Name 'VBSCRIPT*' | Format-List Name, State"));
  check(!existsSync(dll), `${dll} is not there`);
  const file = join(work, "probe.vbs");
  writeFileSync(file, "WScript.Quit 0");
  check(spawnSync("cscript.exe", ["//Nologo", file]).status !== 0, "Windows runs no .vbs file");
}

/** What a restart of Windows leaves: no process of the service. The hosted runner cannot restart. */
async function stopAll(): Promise<void> {
  powershell(`Stop-ScheduledTask -TaskName Pots -ErrorAction SilentlyContinue; Get-Process wscript -ErrorAction SilentlyContinue | Stop-Process -Force`);
  const pid = gatewayPid();
  if (pid !== undefined) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]);
  await pause(2_000);
  check(gatewayPid() === undefined && processes() === "", "no process of the service is left");
}

async function showsError(): Promise<void> {
  const windows = powershell("Get-Process wscript -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.Id) window '$($_.MainWindowTitle)'\" }");
  check(windows.includes("Windows Script Host"), `Windows shows the error window: ${windows}`);
  check(gatewayPid() === undefined, "no gateway runs");
}

async function wipe(): Promise<void> {
  powershell(`foreach ($t in 'Pots', 'Pots admin') { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction SilentlyContinue }; Get-Process wscript -ErrorAction SilentlyContinue | Stop-Process -Force`);
  for (let left = 20; existsSync(potsHome); left--) {
    try {
      rmSync(potsHome, { recursive: true, force: true });
    } catch (error) {
      if (left === 0) throw error;
      await pause(1_000);
    }
  }
}

async function comesBackAfterKill(): Promise<void> {
  say("Kill the gateway");
  const before = await botAnswers();
  console.log(processes());
  check(!/window '[^']+'/.test(processes()), "no process of the service has a window");
  const killed = spawnSync("taskkill", ["/PID", String(before), "/F"], { encoding: "utf8" });
  console.log(killed.stdout.trim());
  check(killed.status === 0, `process ${before} is killed`);
  const since = Date.now();
  while ([undefined, before].includes(gatewayPid()) && Date.now() - since < 60_000) await pause(200);
  check(![undefined, before].includes(gatewayPid()), `the launcher started the gateway again after ${((Date.now() - since) / 1000).toFixed(1)} s, as process ${gatewayPid()}`);
  await botAnswers();
}

async function restarts(): Promise<void> {
  say("pots service restart");
  const before = await botAnswers();
  const said = await must(pots("service", "restart"));
  const after = await botAnswers();
  check(after !== before && said.includes(`runs as process ${after}`), `pots service restart changed process ${before} for ${after}`);
}

const HIGH = "S-1-16-12288";
const WHOAMI = [join(process.env.SystemRoot!, "System32", "whoami.exe"), "/groups", "/fo", "csv", "/nh"];
async function adminWorks(): Promise<void> {
  say("pots admin");
  const own = await must(normal(WHOAMI[0]!, WHOAMI.slice(1)));
  check(own.includes("S-1-16-8192") && !own.includes(HIGH) && /S-1-5-32-544.*deny only/.test(own), "this window has medium integrity and no administrator rights, so pots admin must use Windows' task");
  const lastRun = () => powershell(`(Get-ScheduledTaskInfo -TaskName 'Pots admin').LastRunTime.ToString('o')`);
  const before = lastRun();
  check((await must(potsNormal("admin", "--check"))).includes(`Windows' task "Pots admin" runs commands as administrator`), "pots admin --check says that the task works");
  check((await must(potsNormal("admin", ...WHOAMI))).includes(HIGH), "pots admin whoami runs at high integrity");
  const after = lastRun();
  check(after !== before, `Windows ran the task: its last run was ${before}, now ${after}`);
  const mark = join(process.env.SystemRoot!, "pots-admin-was-here.txt");
  const write = [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(mark).replaceAll('"', "'")},'made')`] as const;
  check((await normal(write[0], write.slice(1))).code !== "0" && !existsSync(mark), `without pots admin, this window cannot write ${mark}`);
  await must(potsNormal("admin", ...write));
  check(existsSync(mark), `pots admin wrote ${mark}`);
  rmSync(mark);
  check((await potsNormal("admin", process.execPath, "-e", "process.exit(7)")).code === "7", "pots admin gives the command's exit code");
}

async function uninstalls(): Promise<void> {
  say("pots service uninstall");
  const said = await must(pots("service", "uninstall"));
  check(!said.includes("still there"), "it says of nothing that it is still there");
  await pause(6_000);
  check(taskXml("Pots") === "absent" && taskXml("Pots admin") === "absent", "both tasks are gone");
  check(launchers().length === 0, "all launchers are gone");
  check(gatewayPid() === undefined && processes() === "", "no process of the service is left");
  check(/^service: not installed$/m.test((await pots("status")).out), "pots status says: not installed");
}

/** What Pots gets from schtasks through a pipe, as adminTaskNeedsVbscript reads it, as the person. */
async function schtasksGives(label: string): Promise<void> {
  const script = `const { spawnSync } = require("node:child_process");
for (const args of [["/query", "/tn", "Pots admin"], ["/query", "/tn", "Pots admin", "/xml"]]) {
  const run = spawnSync("schtasks", args, { windowsHide: true });
  const text = run.stdout.toString("latin1");
  console.log(JSON.stringify({ args: args.join(" "), status: run.status, stderr: run.stderr.toString("latin1"), bytes: run.stdout.length, first: run.stdout.subarray(0, 48).toString("hex"), zeros: run.stdout.filter((byte) => byte === 0).length, namesVbs: text.includes("admin.vbs"), namesJs: text.includes("admin.js"), arguments: /<Arguments>.*<.Arguments>/.exec(text)?.[0] }));
}`;
  const file = join(work, "schtasks.cjs");
  writeFileSync(file, script);
  const out = await must(normal(process.execPath, [file]));
  mkdirSync(join(keepFolder, label), { recursive: true });
  writeFileSync(join(keepFolder, label, "schtasks.jsonl"), out);
}

async function freshInstall(pkg: string, kind: "js" | "vbs", label: string): Promise<Record<string, Buffer>> {
  say(`Install ${label}, then pots init`);
  check(!existsSync(potsHome), "this computer has no Pots");
  check(/ Pots v\d/.test(await install(pkg)), "the installer installed Pots");
  const said = await must(init());
  check(said.includes("pots admin is set up"), "pots init set up pots admin");
  await botAnswers();
  launcherIs(kind);
  return keep(label);
}

const scenarios: Record<string, () => Promise<void>> = {
  async missing() {
    removeVbscript();
    say("The control: main's Pots");
    await install(basePackage);
    const { code } = await init();
    keep("main");
    check(code !== "0", "pots init of main fails");
    await showsError();
    await wipe();
    await freshInstall(fixPackage, "js", "fix");
    await comesBackAfterKill();
    await restarts();
    launcherIs("js");
    await adminWorks();
    await uninstalls();
  },
  async chinese() {
    removeVbscript();
    await freshInstall(fixPackage, "js", "fix");
    await comesBackAfterKill();
    await restarts();
    await adminWorks();
    await uninstalls();
  },
  async medium() {
    removeVbscript();
    await freshInstall(fixPackage, "js", "fix");
    await comesBackAfterKill();
    await restarts();
    await adminWorks();
    await uninstalls();
  },
  async healthy() {
    check(existsSync(dll), `${dll} is there`);
    const main = await freshInstall(basePackage, "vbs", "main");
    await uninstalls();
    await wipe();
    const fix = await freshInstall(fixPackage, "vbs", "fix");
    say("Compare main's files with the fix's");
    check(Object.keys(main).length === 4 && Object.keys(main).join() === Object.keys(fix).join(), `both made ${Object.keys(fix).join(", ")}`);
    for (const [file, bytes] of Object.entries(main)) check(bytes.equals(fix[file]!), `${file} is the same, all ${bytes.length} bytes`);
    await comesBackAfterKill();
    await restarts();
    const after = keep("fix-after-restart");
    for (const [file, bytes] of Object.entries(main)) check(bytes.equals(after[file]!), `${file} is the same after pots service restart`);
    await adminWorks();
    await uninstalls();
  },
  async lost() {
    await freshInstall(fixPackage, "vbs", "fix-with-vbscript");
    await stopAll();
    removeVbscript();
    say("The task starts at logon, before anything changed it");
    powershell("Start-ScheduledTask -TaskName Pots");
    await pause(10_000);
    await showsError();
    say("pots service restart changes the launcher");
    await must(pots("service", "restart"));
    await botAnswers();
    launcherIs("js", "vbs");
    await adminSetUpAgain();
  },
  async upgrade() {
    await freshInstall(basePackage, "vbs", "main-with-vbscript");
    await stopAll();
    removeVbscript();
    say("The installer, run again with the fix");
    check((await install(fixPackage)).includes("runs as process"), "the installer started the service");
    await botAnswers();
    launcherIs("js", "vbs");
    await adminSetUpAgain();
  },
};

scenarios.denied = async () => {
  say("Install main's Pots from an administrator's window");
  await install(basePackage);
  await must(init());
  await botAnswers();
  launcherIs("vbs");
  keep("main-by-administrator");
  await stopAll();
  removeVbscript();
  say("The fix takes the place of main's Pots, without its service");
  const node = join(potsHome, "node");
  await must(person("cmd.exe", ["/d", "/c", join(node, "npm.cmd"), "install", "--global", "--prefix", node, "--no-audit", "--no-fund", "--loglevel=error", fixPackage], { PATH: `${node}${delimiter}${personEnv.PATH}` }));
  say("pots service restart without administrator rights");
  const { code, out } = await potsNormal("service", "restart");
  keep("after-the-restart");
  console.log(`exit code ${code}; launchers: ${launchers().join(", ")}; gateway: ${gatewayPid()}`);
  const action = taskXml("Pots");
  const named = /gateway\.(js|vbs)/.exec(action)?.[0];
  check(named !== undefined && existsSync(join(bin, named)), `the launcher that the task names, ${named}, is there`);
  if (code === "0") {
    await botAnswers();
    launcherIs("js", "vbs");
  } else {
    check(/denied|0x80070005/i.test(out), "pots service restart says that Windows refused to change the task");
    say("pots service restart with administrator rights");
    await must(pots("service", "restart"));
    await botAnswers();
    launcherIs("js", "vbs");
  }
};

async function adminSetUpAgain(): Promise<void> {
  say("pots admin --setup after VBScript is lost");
  await schtasksGives("stale-admin-task");
  const checked = await potsNormal("admin", "--check");
  check(checked.code !== "0" && checked.out.includes("needs VBScript"), "pots admin --check says that the task needs VBScript");
  const since = Date.now();
  const refused = await potsNormal("admin", ...WHOAMI);
  check(refused.code !== "0" && refused.out.includes("needs VBScript") && Date.now() - since < 20_000, "pots admin says at once that its task needs VBScript");
  await must(pots("admin", "--setup"));
  launcherIs("js");
  await schtasksGives("fix-without-vbscript");
  keep("fix-without-vbscript");
  await comesBackAfterKill();
  await adminWorks();
  await uninstalls();
}

let failed: unknown;
try {
  console.log(powershell("Get-CimInstance Win32_OperatingSystem | Format-List Caption, Version, OSArchitecture; Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System | Format-List EnableLUA, ConsentPromptBehaviorAdmin; whoami.exe; (Get-Process -Id $PID).SessionId"));
  await scenarios[scenario]!();
} catch (error) {
  failed = error;
  console.error(`\nFAILED ${error instanceof Error ? error.stack : String(error)}`);
  for (const look of [processes, () => powershell("Get-Process wscript, powershell -ErrorAction SilentlyContinue | Format-Table Id, SessionId, MainWindowTitle -AutoSize | Out-String"), () => taskXml("Pots"), () => taskXml("Pots admin"), () => powershell("Get-ScheduledTask -TaskName 'Pots*' | Get-ScheduledTaskInfo | Format-List | Out-String")])
    try {
      console.error(look());
    } catch (reason) {
      console.error(String(reason));
    }
}
for (const file of ["gateway.log", "service.log"]) if (existsSync(join(potsHome, "logs", file))) copyFileSync(join(potsHome, "logs", file), join(keepFolder, file));
const summary = `## ${scenario} on ${process.env.IMAGE ?? "Windows"}: ${failed === undefined ? "OK" : `FAILED: ${failed instanceof Error ? failed.message.split("\n")[0] : String(failed)}`}\n\n${passed.map((what) => `- ${what}`).join("\n")}\n`;
writeFileSync(join(keepFolder, "summary.md"), summary);
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary, { flag: "a" });
await model.close();
server.closeAllConnections();
server.close();
console.log(`\n${failed === undefined ? "OK" : "FAILED"}: ${scenario}, ${passed.length} checks passed`);
process.exit(failed === undefined ? 0 : 1);
