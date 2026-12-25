import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { askGatewayToStop } from "../src/cli/service.ts";
import { BUILDS } from "../src/core/builds.ts";
import { coworker, startFakeModel } from "../test/support/fake-model.ts";

const mode = process.argv[2] === "--system" ? "system" : process.argv[2] === "--foreground" ? "foreground" : "service";
const windows = process.platform === "win32";
const repo = fileURLToPath(new URL("..", import.meta.url));

function fail(message: string): never {
  console.error(`\nFAILED: ${message}`);
  process.exit(1);
}

if (mode !== "foreground" && !process.env.CI) fail("this installs a service and writes ~/.pi/agent/models.json, so it runs only where CI is set; use --foreground");
if (mode === "system" && process.platform !== "linux") fail("--system is for Linux");

const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "pots-install-"));
const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
delete env.POTS_HOME;
delete env.PI_CODING_AGENT_DIR;
if (mode === "foreground") {
  env.POTS_HOME = join(work, "home");
  env.PI_CODING_AGENT_DIR = join(work, "pi");
}
const potsHome = env.POTS_HOME ?? join(homedir(), ".pots");
const piDir = env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const prefix = join(work, "global");
const pots = windows ? join(prefix, "pots.cmd") : join(prefix, "bin", "pots");
let foregroundGateway: ChildProcess | undefined;
let gatewayOutput = "";

function run(command: string, args: readonly string[], options: { cwd?: string; quiet?: boolean } = {}): Promise<{ code: number | null; out: string }> {
  if (!options.quiet) console.log(`\n$ ${command} ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    // npm and the pots command are .cmd files on Windows, which only a shell runs: https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows
    const shell = windows && !command.endsWith(".exe");
    const quoted = shell && /[\\/]/.test(command) ? `"${command}"` : command;
    if (shell && args.some((arg) => arg.includes('"'))) return reject(new Error(`cmd.exe would split an argument with a double quote: ${args.join(" ")}`));
    const words = shell ? args.map((arg) => (/[\s&|<>^]/.test(arg) ? `"${arg}"` : arg)) : args;
    const child = spawn(quoted, words, { env, cwd: options.cwd ?? work, shell });
    let out = "";
    const show = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (!options.quiet) process.stdout.write(chunk);
    };
    child.stdout.on("data", show);
    child.stderr.on("data", show);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

async function must(command: string, args: readonly string[], options: { cwd?: string } = {}): Promise<string> {
  const { code, out } = await run(command, args, options);
  if (code !== 0) await failWithLogs(`${basename(command)} ${args.join(" ")} exited with ${code}`);
  return out;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

await must("npm", ["pack", "--pack-destination", work], { cwd: repo });
const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
if (!tarball) fail(`npm pack wrote no tarball to ${work}`);
await must("npm", ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", join(work, tarball)]);
await must(pots, ["--version"]);

const model = await startFakeModel((request) => {
  const last = request.messages.at(-1);
  const command = last?.role === "user" ? /please run: (.+)$/m.exec(last.content)?.[1] : undefined;
  return command ? { call: { name: "bash", arguments: { command } } } : coworker(request);
});
const models = join(piDir, "models.json");
if (existsSync(models)) fail(`${models} is there already; this needs a computer without pi's settings`);
mkdirSync(piDir, { recursive: true });
const fake = { baseUrl: model.url, api: "openai-completions", apiKey: "fake", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "coworker", contextWindow: 128_000 }] };
writeFileSync(models, JSON.stringify({ providers: { fake } }, null, 2));

const created = await must(pots, ["init", "--yes", "--name", "CI", "--model", "fake/coworker", "--judge", "off", "--no-service", "--no-chat"]);
const dir = /^Created (.+)$/m.exec(created)?.[1]?.trim();
if (!dir) fail("pots init did not say which folder it made");
const bot = basename(dir);

if (mode === "foreground") {
  console.log(`\n$ ${pots} start (in the background)`);
  foregroundGateway = spawn(windows ? `"${pots}"` : pots, ["start"], { env, cwd: work, shell: windows });
  foregroundGateway.stdout!.on("data", (chunk: Buffer) => (gatewayOutput += chunk.toString("utf8")));
  foregroundGateway.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));
} else {
  await must(pots, ["service", "install", ...(mode === "system" ? ["--system"] : [])]);
}

async function gatewayLog(): Promise<string> {
  if (mode === "foreground") return gatewayOutput;
  if (process.platform !== "linux") {
    const file = join(potsHome, "logs", "gateway.log");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  // --user-unit adds a _UID match of its own: https://www.freedesktop.org/software/systemd/man/latest/journalctl.html#--user-unit=
  const unit = mode === "system" ? ["--unit", "pots.service"] : [`_SYSTEMD_USER_UNIT=pots.service`, `_UID=${process.getuid!()}`];
  return (await run("sudo", ["journalctl", "--no-pager", "-o", "cat", ...unit], { quiet: true })).out;
}

async function failWithLogs(message: string): Promise<never> {
  console.error("\n---- pots status ----");
  if (existsSync(pots)) console.error((await run(pots, ["status"], { quiet: true })).out);
  console.error("---- the gateway's output, last lines ----");
  console.error((await gatewayLog()).split("\n").slice(-60).join("\n"));
  if (windows) console.error((await run("powershell.exe", ["-NoProfile", "-Command", "Get-ScheduledTask -TaskName Pots | Get-ScheduledTaskInfo | Format-List"], { quiet: true })).out);
  fail(message);
}

async function waitForBot(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let status = "";
  while (Date.now() < deadline) {
    status = (await run(pots, ["status"], { quiet: true })).out;
    if (new RegExp(`^${bot}: CI, fake/coworker, (idle|working)`, "m").test(status)) {
      console.log(`\n$ ${pots} status\n${status}`);
      return;
    }
    if (foregroundGateway && foregroundGateway.exitCode !== null) break;
    await pause(1_000);
  }
  await failWithLogs(`the bot did not start within 2 minutes:\n${status}`);
}

await waitForBot();

const answer = await must(pots, ["chat", "--bot", bot, "-m", "hello", "--timeout", "120"]);
if (!answer.includes("CI: ack: [wake] DM")) await failWithLogs("the bot's answer did not come back in pots chat");

async function startedVersions(): Promise<string[]> {
  return (await gatewayLog()).split("\n").flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as { message?: string; version?: string };
      return parsed.message === "started" && parsed.version ? [parsed.version] : [];
    } catch {
      return [];
    }
  });
}

async function repack(version: string): Promise<string> {
  const dir = join(work, `v${version}`);
  mkdirSync(dir, { recursive: true });
  const systemTar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  await must(systemTar, ["-xzf", join(work, tarball!), "-C", dir]);
  const manifest = join(dir, "package", "package.json");
  writeFileSync(manifest, JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), version }, null, 2));
  await must("npm", ["pack", "--ignore-scripts", "--pack-destination", dir, join(dir, "package")]);
  return join(dir, `pi-durable-bot-${version}.tgz`);
}

const published = new Map<string, Buffer>();
const registry = createServer((request, response) => {
  const url = request.url ?? "/";
  const base = `http://${request.headers.host}`;
  const file = /^\/tarballs\/(.+)\.tgz$/.exec(url)?.[1];
  if (file) return void response.end(published.get(file));
  if (url !== "/pi-durable-bot") return void response.writeHead(302, { location: `https://registry.npmjs.org${url}` }).end();
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as object;
  const versions = Object.fromEntries(
    [...published].map(([version, tgz]) => [version, { ...manifest, version, dist: { tarball: `${base}/tarballs/${version}.tgz`, integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}` } }]),
  );
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "pi-durable-bot", "dist-tags": { latest: [...published.keys()].at(-1) }, versions }));
});

async function publish(version: string): Promise<{ npm_config_registry: string; npm_config_prefix: string }> {
  published.set(version, readFileSync(await repack(version)));
  if (!registry.listening) await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
  return { npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`, npm_config_prefix: prefix };
}

const inBash = (file: string) => (/\s/.test(file) ? `'${file.replaceAll("\\", "/")}'` : file.replaceAll("\\", "/"));

async function personUpdates(version: string): Promise<void> {
  Object.assign(env, await publish(version));
  const said = await must(pots, ["update", version]);
  delete env.npm_config_registry;
  delete env.npm_config_prefix;
  if (!said.includes(`The gateway runs Pots ${version}.`)) await failWithLogs(`pots update ${version} did not say that the gateway runs it`);
  await waitForBot();
}

const globalFolder = join(prefix, ...(windows ? [] : ["lib"]), "node_modules");
const builds = () => (existsSync(join(globalFolder, BUILDS)) ? readdirSync(join(globalFolder, BUILDS)) : []);

async function onlyBuildIs(version: string | undefined): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (builds().filter((name) => !name.startsWith("gateway-")).join() !== (version ?? "")) {
    if (Date.now() > deadline) await failWithLogs(`beside Pots should be ${version ?? "nothing"}, but there is: ${builds().join(", ")}`);
    await pause(1_000);
  }
  if (lstatSync(join(globalFolder, "pi-durable-bot")).isSymbolicLink() !== (version !== undefined)) await failWithLogs(`Pots ${version === undefined ? "is still" : "is not"} a link`);
}

async function updateBreaksOff(version: string, running: string): Promise<void> {
  const settings = await publish(version);
  console.log(`\n$ ${pots} update ${version}   (killed while npm unpacks)`);
  const child = spawn(windows ? `"${pots}"` : pots, ["update", version], { env: { ...env, ...settings }, cwd: work, shell: windows, detached: !windows, stdio: "inherit" });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const unpacking = () => builds().some((name) => name.startsWith("stage-") && existsSync(join(globalFolder, BUILDS, name, ...(windows ? [] : ["lib"]), "node_modules", "pi-durable-bot", "node_modules")));
  while (!unpacking()) {
    if (child.exitCode !== null) await failWithLogs(`pots update ${version} ended before npm unpacked anything`);
    await pause(50);
  }
  if (windows) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else process.kill(-child.pid!, "SIGKILL");
  await ended;
  const says = (await must(pots, ["--version"])).trim();
  if (says !== `pots v${running}`) await failWithLogs(`after an update broke off, pots says ${says}, not ${running}`);
  await must(pots, ["service", "restart"]);
  await waitForBot();
}

async function potsUpdate(version: string): Promise<string> {
  const settings = Object.entries(await publish(version)).map(([name, value]) => `${name}=${inBash(value)}`);
  return `${settings.join(" ")} pots update ${version}`;
}

async function npmAndServiceInstall(version: string): Promise<string> {
  return `npm install --global --prefix ${inBash(prefix)} --no-audit --no-fund ${inBash(await repack(version))} && pots service install${mode === "system" ? " --system" : ""}`;
}

async function updatesItself(version: string, command: string): Promise<void> {
  const asked = model.requests.length;
  const starts = (await startedVersions()).length;
  await run(pots, ["chat", "--bot", bot, "-m", `please run: ${command}`, "--timeout", "20"]);
  const deadline = Date.now() + 240_000;
  while (!(await startedVersions()).slice(starts).includes(version)) {
    if (Date.now() > deadline) await failWithLogs(`after the bot ran ${command}, no gateway of Pots ${version} started`);
    await pause(1_000);
  }
  await waitForBot();
  const status = await must(pots, ["status"]);
  if (!/^service: installed/m.test(status)) await failWithLogs(`the service is not installed after the bot ran ${command}`);
  const told = () => model.requests.slice(asked).some((request) => request.messages.some((message) => message.role === "tool" && message.content.includes("was interrupted")));
  const toldBy = Date.now() + 60_000;
  while (!told()) {
    if (Date.now() > toldBy) await failWithLogs(`the bot was not told that the restart cut its command ${command}`);
    await pause(500);
  }
  if (process.platform !== "linux" && !readFileSync(join(potsHome, "logs", "service.log"), "utf8").includes(`Pots ${version} runs as process`))
    await failWithLogs(`logs/service.log does not say that Pots ${version} runs`);
  const again = await must(pots, ["chat", "--bot", bot, "-m", "hello again", "--timeout", "120"]);
  if (!again.includes("CI: ack: [wake] DM")) await failWithLogs(`the bot did not answer after it ran ${command}`);
}

if (!foregroundGateway) {
  const [major, minor, patch] = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version.split(/[.-]/).map(Number);
  const next = (step: number) => `${major}.${minor}.${patch! + step}`;
  await personUpdates(next(1));
  await updatesItself(next(2), await potsUpdate(next(2)));
  await onlyBuildIs(next(2));
  await updatesItself(next(3), await npmAndServiceInstall(next(3)));
  await onlyBuildIs(undefined);
  await updateBreaksOff(next(4), next(3));
  await personUpdates(next(4));
  await onlyBuildIs(next(4));
  registry.close();
}

if (foregroundGateway) {
  // With shell, the child on Windows is cmd.exe, not the gateway: https://nodejs.org/api/child_process.html#default-windows-shell
  if (windows) {
    const pid = Number(readFileSync(join(potsHome, "gateway.pid"), "utf8"));
    if (!(await askGatewayToStop(pid))) await failWithLogs("the gateway did not take the stop request");
  } else foregroundGateway.kill("SIGTERM");
  await new Promise((resolve) => foregroundGateway!.once("exit", resolve));
} else {
  await must(pots, ["service", "uninstall"]);
}

async function stoppedCleanly(): Promise<boolean> {
  const lines = (await gatewayLog()).split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as { message?: string; bot?: string }];
    } catch {
      return [];
    }
  });
  const last = lines.findLastIndex((line) => line.message === "started");
  const after = lines.slice(last + 1);
  return last >= 0 && after.some((line) => line.message === "shutdown") && after.some((line) => line.message === "bot stopped" && line.bot === bot);
}

const deadline = Date.now() + 15_000;
while (!(await stoppedCleanly())) {
  if (Date.now() > deadline) await failWithLogs("the gateway did not stop cleanly: its output has no shutdown after its last start");
  await pause(500);
}
const status = await must(pots, ["status"]);
if (!/^gateway: not running$/m.test(status) || !/^service: not installed$/m.test(status)) await failWithLogs("the gateway or the service is still there");

await model.close();
rmSync(models);
console.log(`\nOK: installed, ran as ${mode === "foreground" ? "pots start" : mode === "system" ? "a system service" : "a service"}, answered, and stopped cleanly.`);
