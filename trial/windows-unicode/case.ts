/**
 * One case of the pots.cmd trial on a clean Windows runner: a packed Pots through the real install.ps1, then a real
 * gateway start, and pots typed in a cmd whose console is in code page 936.
 *   node case.ts <user|service|ascii> <own|path|drive|node> <folder with base/ and fix/> <base|fix> <result.json>
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { startFakeModel } from "../../test/support/fake-model.ts";

if (!process.env.CI || process.platform !== "win32") throw new Error("only on a Windows CI runner: this installs Pots and a scheduled task");
const [mode, layout, packs, version, resultFile] = process.argv.slice(2) as ["user" | "service" | "ascii", "own" | "path" | "drive" | "node", string, "base" | "fix", string];

interface Row { readonly step: string; readonly ok: boolean | "info"; readonly detail: string }
const rows: Row[] = [];
const note = (step: string, ok: Row["ok"], detail = "") => {
  rows.push({ step, ok, detail });
  writeFileSync(resultFile, JSON.stringify({ mode, layout, version: mode === "ascii" ? "base+fix" : version, rows }, null, 2));
  console.log(`\n### ${ok === "info" ? "INFO" : ok ? "PASS" : "FAIL"} ${step}${detail ? `: ${detail}` : ""}`);
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const { username, homedir: profile } = userInfo();
const wanted = "张三";
const userProfile = mode === "user" ? profile : `C:\\Users\\${wanted}`;
const drive = "D:";

// The environment of a new program of this user: without the runner's own variables and without its Node.js.
const env: NodeJS.ProcessEnv = {};
for (const [name, value] of Object.entries(process.env)) if (!/^(GITHUB_|RUNNER_|ACTIONS_|INPUT_|npm_|node_|PATH$|PSModulePath|PSExecutionPolicy|POTS_|CI$)/i.test(name)) env[name] = value;
if (mode === "user") {
  const local = join(profile, "AppData", "Local");
  Object.assign(env, { USERNAME: username, USERPROFILE: profile, HOMEDRIVE: profile.slice(0, 2), HOMEPATH: profile.slice(2), APPDATA: join(profile, "AppData", "Roaming"), LOCALAPPDATA: local, TEMP: join(local, "Temp"), TMP: join(local, "Temp") });
  mkdirSync(env.TEMP!, { recursive: true });
}
Object.assign(env, { NO_COLOR: "1", POTS_NO_INIT: "1", npm_config_cache: "D:\\npm-cache" });
const potsHome = join(mode === "service" ? userProfile : profile, ".pots");
if (mode === "service") env.POTS_HOME = potsHome;
const bin = join(potsHome, "bin");
const potsCmd = join(bin, "pots.cmd");

const gbk = new TextDecoder("gbk");
const utf8 = new TextDecoder("utf-8", { fatal: true });
/** Node writes UTF-8 to a pipe, and cmd and PowerShell the console's code page. */
function decode(bytes: Buffer): string {
  return bytes.toString("latin1").split("\n").map((line) => {
    const raw = Buffer.from(line, "latin1");
    try { return utf8.decode(raw); } catch { return gbk.decode(raw); }
  }).join("\n");
}

function run(program: string, options: { page?: number; quiet?: boolean; extra?: NodeJS.ProcessEnv; ms?: number } = {}): Promise<{ code: number | null; out: string }> {
  const page = options.page ?? 936;
  if (!options.quiet) console.log(`\n[cmd, chcp ${page}] ${program}`);
  return new Promise((resolve, reject) => {
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `"chcp ${page} >nul && ${program}"`], { env: { ...env, ...options.extra }, cwd: "C:\\", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: true });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    const timer = setTimeout(() => {
      console.log(`(killed after ${options.ms ?? 900_000} ms)`);
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    }, options.ms ?? 900_000);
    child.on("error", reject);
    // exit, not close: a service or a gateway that stays may hold the pipe.
    child.on("exit", (code) => setTimeout(() => {
      clearTimeout(timer);
      const out = decode(Buffer.concat(chunks));
      if (!options.quiet) console.log(`${out.trimEnd()}\n(exit ${code})`);
      resolve({ code, out });
    }, 300));
  });
}
/** A new cmd reads pots.cmd, as when a person types it. */
const typed = (line: string, options: Parameters<typeof run>[1] = {}) => run(`cmd /d /s /c "${line}"`, options);

const registryPath = (scope: "User" | "Machine") => spawnSync("powershell.exe", ["-NoProfile", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','${scope}')`], { encoding: "utf8", env }).stdout.trim();
const withoutNode = (path: string) => path.split(";").filter((dir) => dir && !existsSync(join(dir, "node.exe")) && !existsSync(join(dir, "pots.cmd"))).join(";");

// Where Node.js and npm's global folder are.
let nodeDir: string | undefined;
let prefix: string | undefined;
if (layout !== "own") {
  nodeDir = layout === "node" ? `${drive}\\软件\\nodejs` : "C:\\nodejs24";
  prefix = mode === "ascii" ? "C:\\npm-global" : layout === "path" ? join(userProfile, "AppData", "Roaming", "npm") : layout === "drive" ? `${drive}\\软件\\npm` : `${drive}\\程序\\npm`;
  if (!existsSync(join(nodeDir, "node.exe"))) cpSync(dirname(process.execPath), nodeDir, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  if (mode === "service") env.NPM_CONFIG_PREFIX = prefix;
  // As npm config set prefix writes it.
  else writeFileSync(join(profile, ".npmrc"), `prefix=${prefix}\n`);
}
const machine = withoutNode(registryPath("Machine"));
/** Before the install, and in a new window after it. */
const path = (user: string) => [machine, user, nodeDir, prefix].filter(Boolean).join(";");
env.PATH = path("");
console.log(JSON.stringify({ mode, layout, version, username, profile, potsHome, nodeDir, prefix, TEMP: env.TEMP, PATH: env.PATH }, null, 2));
if (mode === "user") note("the test runs as a Windows user whose name and profile are not ASCII", username === wanted && profile.toLowerCase() === `c:\\users\\${wanted}`, `${username}, ${profile}`);

const site = createServer((req, res) => {
  const file = /^\/(base|fix)\/install\.ps1$/.exec(req.url ?? "");
  if (!file) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(readFileSync(join(packs, file[1]!, "install.ps1")));
});
await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
const tarball = (which: string) => join(packs, which, readdirSync(join(packs, which)).find((name) => name.endsWith(".tgz"))!);

const model = await startFakeModel();
const piDir = join(profile, ".pi", "agent");
mkdirSync(piDir, { recursive: true });
const fake = { baseUrl: model.url, api: "openai-completions", apiKey: "fake", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "coworker", contextWindow: 128_000 }] };
writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { fake } }));

async function install(which: string, options: { extra?: NodeJS.ProcessEnv; fails?: string } = {}): Promise<boolean> {
  const { out } = await run(`powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm ${origin}/${which}/install.ps1 | iex"`, { extra: { POTS_PACKAGE: tarball(which), ...options.extra } });
  env.PATH = path(registryPath("User"));
  const chosen = /Node\.js v\S+ \((?:installed )?in/.test(out) ? "own" : /\(already installed\)/.test(out) ? "path" : "none";
  const good = !out.includes("Pots install:") && /[+✔] Pots v\d/.test(out);
  if (options.fails !== undefined) {
    note(`control, install.ps1 of ${which} fails with "${options.fails}"`, !good && out.includes(options.fails), /Pots install:.*/.exec(out)?.[0] ?? "it did not fail");
    return good;
  }
  note(`install.ps1 of ${which}`, good, good ? "" : /Pots install:.*/.exec(out)?.[0] ?? out.slice(-300));
  note(`install.ps1 of ${which} uses ${layout === "own" ? "a Node.js of its own" : "the Node.js on PATH"}`, chosen === (layout === "own" ? "own" : "path"), chosen);
  return good;
}

interface Snapshot { readonly sha256: string; readonly bytes: string; readonly files: string; readonly mtime: number }
function snapshot(when: string): Snapshot {
  const bytes = readFileSync(potsCmd);
  const files = readdirSync(bin).map((name) => (lstatSync(join(bin, name)).isSymbolicLink() ? `${name} -> ${readlinkSync(join(bin, name))}` : name)).join(", ");
  const taken = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.toString("utf8"), files, mtime: statSync(potsCmd).mtimeMs };
  note(`pots.cmd ${when}`, "info", `sha256 ${taken.sha256}, ${bytes.length} bytes, ${JSON.stringify(taken.bytes)}; bin: ${files}`);
  return taken;
}
const makeOld = () => utimesSync(potsCmd, new Date("2001-01-01"), new Date("2001-01-01"));
const ascii = (text: string) => /^[\x00-\x7f]*$/.test(text);

async function works(when: string, expected = true): Promise<void> {
  const place = await typed("where pots.cmd", { quiet: true });
  if (expected) note(`${when}: a new cmd finds ~/.pots/bin/pots.cmd first`, place.out.trim().split(/\r?\n/)[0]?.toLowerCase() === potsCmd.toLowerCase(), place.out.trim().split(/\r?\n/).join(" | "));
  for (const page of [936, 437, 65001]) {
    const { code, out } = await typed("pots --version", { page });
    const ran = code === 0 && /pots v\d/.test(out);
    if (expected) note(`${when}: pots --version, code page ${page}`, ran, `exit ${code}, ${out.trim()}`);
    else if (page === 936) note(`${when}: control, pots --version fails in code page 936 without the fix`, !ran, `exit ${code}, ${out.trim()}`);
    else note(`${when}: control, pots --version in code page ${page}`, "info", `exit ${code}, ${out.trim()}`);
  }
}

const gatewayPid = () => (existsSync(join(potsHome, "gateway.pid")) ? Number(readFileSync(join(potsHome, "gateway.pid"), "utf8")) : undefined);
async function botRuns(pots: string): Promise<boolean> {
  const deadline = Date.now() + 120_000;
  let out = "";
  while (Date.now() < deadline) {
    ({ out } = await typed(`${pots} status`, { quiet: true }));
    if (/^ci: .*(idle|working)/m.test(out)) return true;
    await pause(1_000);
  }
  console.log(out);
  const log = join(potsHome, "logs", "gateway.log");
  if (existsSync(log)) console.log(readFileSync(log, "utf8").slice(-4_000));
  return false;
}

let foreground: ReturnType<typeof run> | undefined;
const launcher = () => ["gateway.vbs", "gateway.js"].some((name) => existsSync(join(bin, name)));
async function start(pots: string): Promise<void> {
  if (mode !== "user") return void (await typed(`${pots} service ${launcher() ? "restart" : "install"}`));
  foreground = typed(`${pots} start`, { ms: 2_400_000 });
}
async function stop(): Promise<void> {
  if (mode !== "user") return;
  const pid = gatewayPid();
  await new Promise<void>((resolve) => {
    const req = request({ socketPath: `\\\\.\\pipe\\pots-gateway-${pid}`, method: "POST", path: "/stop" }, (res) => res.resume().on("end", resolve));
    req.on("error", () => resolve());
    req.end();
  });
  await foreground;
}

/** pots is what starts the gateway: the pots command, or node itself where that command does not run. */
async function gateway(when: string, pots: string): Promise<Snapshot> {
  makeOld();
  await start(pots);
  const up = await botRuns(pots);
  note(`${when}: the gateway starts and runs the bot`, up, `process ${gatewayPid()}`);
  const after = snapshot(`after ${when}`);
  note(`${when}: the gateway wrote pots.cmd again`, after.mtime > Date.parse("2020-01-01"));
  return after;
}

async function talk(when: string): Promise<void> {
  const { code, out } = await typed('pots chat --bot ci -m "hello" --timeout 120');
  note(`${when}: pots chat in code page 936 gets the bot's answer`, code === 0 && out.includes("CI: ack: [wake] DM"), `exit ${code}`);
}

const makeBot = (pots: string) => typed(`${pots} init --yes --name CI --model fake/coworker --judge off --no-service --no-chat`);

if (mode === "ascii") {
  const taken: [string, Snapshot][] = [];
  const take = (when: string, shot: Snapshot) => void taken.push([when, shot]);
  await install("base");
  take("base installer", snapshot("after base installer"));
  await makeBot("pots");
  take("base gateway", await gateway("base service install", "pots"));
  await install("fix");
  await botRuns("pots");
  take("update to fix", snapshot("after the update to fix"));
  take("fix gateway after the update", await gateway("fix service restart", "pots"));
  await works("fix after the update");
  await talk("fix after the update");
  await typed("pots service uninstall");
  rmSync(potsHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  if (prefix) rmSync(prefix, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  if (prefix) mkdirSync(prefix);
  await install("fix");
  take("fix installer, new", snapshot("after fix installer, new"));
  await makeBot("pots");
  take("fix gateway, new", await gateway("fix service install, new", "pots"));
  await works("fix, new");
  const first = taken[0]![1];
  for (const [when, shot] of taken.slice(1)) note(`ASCII pots.cmd, ${when}: the same bytes as from the base installer`, shot.sha256 === first.sha256 && shot.bytes === first.bytes, shot.sha256);
  note("ASCII: no junction in bin", !taken.some(([, shot]) => shot.files.includes("->")));
  await typed("pots service uninstall");
} else {
  const expected = version === "fix";
  let installed: boolean;
  if (expected) installed = await install(version);
  else if (layout === "own") {
    // tar.exe reads its arguments in the ANSI code page, 1252 here. In 936, that of a Chinese Windows, it can read 张三: a TEMP in ASCII stands in for it.
    await install(version, { fails: "could not unpack" });
    mkdirSync("C:\\Temp-ascii", { recursive: true });
    installed = await install(version, { extra: { TEMP: "C:\\Temp-ascii", TMP: "C:\\Temp-ascii" } });
  } else installed = await install(version, { fails: "but not in" });
  let pots = "pots";
  if (installed) {
    const shot = snapshot("after the installer");
    if (expected) note("the installer's pots.cmd is ASCII", ascii(shot.bytes));
    await works("after the installer", expected);
  } else if (prefix) {
    await run(`npm install --global --no-audit --no-fund --loglevel=error "${tarball(version)}"`);
    pots = `"${join(prefix, "pots.cmd")}"`;
    note("the installer did not finish, so npm install --global and the gateway go on without it", "info", pots);
    mkdirSync(bin, { recursive: true });
    if (!existsSync(potsCmd)) writeFileSync(potsCmd, "not written yet\r\n");
    env.PATH = `${bin};${env.PATH}`;
  }
  const root = layout === "own" ? join(potsHome, "node") : prefix!;
  const node = join(layout === "own" ? root : nodeDir!, "node.exe");
  if (!expected && installed) pots = `"${node}" "${join(root, "node_modules", "pi-durable-bot", "dist", "cli", "pots.js")}"`;
  await makeBot(pots);
  const shot = await gateway("gateway start", pots);
  if (expected) note("the gateway's pots.cmd is ASCII", ascii(shot.bytes));
  await works("after gateway start", expected);
  if (expected) {
    await talk("after gateway start");
    await stop();
    await gateway("gateway start through pots.cmd", "pots");
    await works("after gateway start through pots.cmd");
    if (installed) {
      await stop();
      await install(version);
      if (mode === "user") await start("pots");
      note("update with the installer: the bot runs", await botRuns("pots"));
      snapshot("after the update with the installer");
      await works("after the update with the installer");
    }
  }
  await stop();
  if (mode === "service") await typed(`${pots} service uninstall`);
}

await model.close();
site.close();
const failed = rows.filter((row) => row.ok === false);
console.log(`\n${basename(resultFile)}: ${rows.filter((row) => row.ok === true).length} passed, ${failed.length} failed`);
process.exit(failed.length > 0 ? 1 : 0);
