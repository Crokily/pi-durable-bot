/**
 * Pots on a Windows without VBScript, on a disposable Windows computer (GitHub's runners), as a person without
 * administrator rights in their window runs it: every pots command and the installer run through a task with RunLevel
 * Limited, so with UAC's filtered token.
 *
 *   node scripts/no-vbscript-test.ts <scenario> <package of main .tgz> <package of the fix .tgz> <folder for the files>
 *
 * missing   VBScript is removed first. main's Pots does not start (the control); the fix installs, starts again after a
 *           kill, restarts, runs pots admin, and uninstalls.
 * chinese   The same with the fix only, in a POTS_HOME whose name is Chinese.
 * healthy   VBScript stays. main's and the fix's launchers and tasks are the same, byte for byte, and the fix works.
 * lost      The fix installed with VBScript, VBScript removed, then pots service restart and pots admin --setup.
 * upgrade   main's Pots installed with VBScript, VBScript removed, then the installer with the fix.
 */
import { spawnSync } from "node:child_process";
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
const work = mkdtempSync(join(process.env.RUNNER_TEMP!, "no-vbscript-"));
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
  const text = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; ${script}`;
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

/** One command as the person: in this session, with UAC's filtered token. */
async function person(command: string, args: readonly string[], env: Record<string, string> = {}, seconds = 600): Promise<{ code: string; out: string }> {
  const base = join(work, `run-${++runs}`);
  const task = `person-${runs}`;
  console.log(`\n$ ${command} ${args.join(" ")}`);
  writeFileSync(`${base}.json`, JSON.stringify({ command, args, env: { ...personEnv, ...env }, cwd: homedir() }));
  powershell(
    `$a = New-ScheduledTaskAction -Execute '${process.execPath}' -Argument '"${RUNNER}" "${base}"'; $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited; Register-ScheduledTask -TaskName '${task}' -Action $a -Principal $p -Force | Out-Null; Start-ScheduledTask -TaskName '${task}'`,
  );
  const deadline = Date.now() + seconds * 1_000;
  while (!existsSync(`${base}.exit`)) {
    if (Date.now() > deadline) throw new Error(`${step}: ${command} ${args.join(" ")} did not end within ${seconds} s:\n${existsSync(`${base}.out`) ? readFileSync(`${base}.out`, "utf8") : "(no output)"}`);
    await pause(200);
  }
  powershell(`Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false`);
  const result = { code: readFileSync(`${base}.exit`, "utf8"), out: readFileSync(`${base}.out`, "utf8") };
  console.log(`${result.out.trimEnd()}\n(exit code ${result.code})`);
  return result;
}

/** pots.cmd as a person runs it; cmd cannot read a pots.cmd with a Chinese path, which is another fault than this one. */
const pots = (...args: string[]) =>
  scenario === "chinese"
    ? person(join(potsHome, "node", "node.exe"), [join(potsHome, "node", "node_modules", "pi-durable-bot", "dist", "cli", "pots.js"), ...args])
    : person("cmd.exe", ["/d", "/c", join(bin, "pots.cmd"), ...args]);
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
const install = async (pkg: string) => {
  const out = await must(person("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm http://127.0.0.1:${(server.address() as AddressInfo).port}/install.ps1 | iex`], { POTS_PACKAGE: pkg }));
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
async function adminWorks(): Promise<void> {
  say("pots admin");
  const own = await must(person("whoami.exe", ["/groups", "/fo", "csv", "/nh"]));
  check(own.includes("S-1-16-8192") && !own.includes(HIGH), "the person's own commands run at medium integrity, so pots admin must use Windows' task");
  check((await must(pots("admin", "--check"))).includes(`Windows' task "Pots admin" runs commands as administrator`), "pots admin --check says that the task works");
  check((await must(pots("admin", "whoami.exe", "/groups", "/fo", "csv", "/nh"))).includes(HIGH), "pots admin whoami runs at high integrity");
  const mark = join(process.env.SystemRoot!, "pots-admin-was-here.txt");
  const write = [join(process.env.SystemRoot!, "System32", "cmd.exe"), "/d", "/c", `echo made> ${mark}`];
  await person(write[0]!, write.slice(1));
  check(!existsSync(mark), `without pots admin, the person cannot write ${mark}`);
  await must(pots("admin", process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(mark).replaceAll('"', "'")}, 'made')`));
  check(existsSync(mark), `pots admin wrote ${mark}`);
  check((await pots("admin", process.execPath, "-e", "process.exit(7)")).code === "7", "pots admin gives the command's exit code");
  const asked = model.requests.length;
  await pots("chat", "--bot", "ci", "-m", "please run: MSYS_NO_PATHCONV=1 pots admin whoami.exe /groups /fo csv /nh; echo done=$?", "--timeout", "120");
  const result = model.requests.slice(asked).flatMap((request) => request.messages).filter((message) => message.role === "tool").at(-1)?.content ?? "";
  check(result.includes(HIGH) && result.includes("done=0"), "the bot's own pots admin, from the gateway, runs at high integrity");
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

async function adminSetUpAgain(): Promise<void> {
  say("pots admin --setup after VBScript is lost");
  const since = Date.now();
  const refused = await pots("admin", "whoami.exe");
  check(refused.code !== "0" && refused.out.includes("needs VBScript") && Date.now() - since < 20_000, "pots admin says at once that its task needs VBScript");
  await must(pots("admin", "--setup"));
  launcherIs("js");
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
