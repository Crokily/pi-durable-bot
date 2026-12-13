// The one-line install as a person runs it (.github/workflows/ci.yml runs it on Linux, macOS and Windows): this
// computer serves scripts/install.sh and scripts/install.ps1 over HTTP, and they run as the README says, curl … | sh
// and irm … | iex, with no Node.js on PATH, as on a clean computer. They install the packed package (POTS_PACKAGE), not
// the one on npm.
//
// Linux and macOS, in a pseudo-terminal from Python's pty module, with the computer set to Chinese and a desktop: the
// script puts Node.js into ~/.pots/node and the pots command into ~/.pots/bin, which a new login shell finds; pots init
// runs in the terminal, starts the service, and opens the setup page in this computer's browser (a fake opener that
// writes down what it was given). This test is the person on the page, in Chinese: it agrees, finds the AI that is set
// up already (the fake model of the tests) first, tries it and makes the bot; pots init says so and ends, the bot runs
// and answers. The script again updates Pots and restarts the service, and makes no second bot. Then, with the runner's
// Node.js 24 on PATH and another POTS_HOME, it uses that Node.js, installs no other, and runs no pots init with
// --no-init.
//
// Windows, where CI has no console: the script installs Node.js and the pots command, puts ~\.pots\bin on the user's
// PATH, sets this user's PowerShell policy so that pots.ps1 runs, and says that pots init did not run. A new PowerShell
// and cmd find pots; pots init --yes makes a bot that runs as a service with that Node.js and answers. The script again
// updates and restarts the service.
//
// It writes ~/.pots, ~/.pi/agent/models.json, the shell's startup files, the user's PATH, PowerShell's policy and a
// service, so it runs only where the CI variable is set.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "../test/support/fake-model.ts";

const windows = process.platform === "win32";
const repo = fileURLToPath(new URL("..", import.meta.url));

function fail(message: string): never {
  console.error(`\nFAILED: ${message}`);
  process.exit(1);
}

function check(ok: unknown, message: string): void {
  if (!ok) fail(message);
}

if (!process.env.CI) fail("this installs Pots for the user who runs it, so it runs only where CI is set");

/** Run a command to its end, without blocking: the fake model answers from this process. Its exit code and output. */
function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, options: { input?: string; quiet?: boolean; cwd?: string } = {}): Promise<{ code: number | null; out: string }> {
  if (!options.quiet) console.log(`\n$ ${command} ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    // npm.cmd is a batch file, which only a shell runs; none of its arguments here needs quoting.
    const shell = windows && command.endsWith(".cmd");
    const child = spawn(command, args, { env, cwd: options.cwd ?? work, shell, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let out = "";
    const show = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (!options.quiet) process.stdout.write(chunk);
    };
    child.stdout!.on("data", show);
    child.stderr!.on("data", show);
    if (options.input !== undefined) child.stdin!.end(options.input);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

async function must(command: string, args: readonly string[], env: NodeJS.ProcessEnv, options: { input?: string; cwd?: string } = {}): Promise<string> {
  const { code, out } = await run(command, args, env, options);
  if (code !== 0) fail(`${command} ${args.join(" ")} exited with ${code}`);
  return out;
}

// Runs a command in a pseudo-terminal. Each step waits until the screen shows a text, then, a moment later like a
// person, types keys. Prints the screen, then how the command ended: <<exit 0>>.
const DRIVER = `
import json, os, pty, select, sys, time
steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
screen = b""
ended = False
def read_until(text, seconds):
    global screen, ended
    end = time.time() + seconds
    while not ended and text.encode() not in screen and time.time() < end:
        if select.select([fd], [], [], 0.1)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                chunk = b""
            if not chunk: ended = True
            screen += chunk
for wait, keys in steps:
    read_until(wait, 600)
    if ended: break
    time.sleep(0.5)
    os.write(fd, keys.encode())
read_until("<<never>>", 30)
if not ended: os.kill(pid, 9)
_, status = os.waitpid(pid, 0)
sys.stdout.write(screen.decode(errors="replace"))
sys.stdout.write("\\n<<exit %d>>" % os.waitstatus_to_exitcode(status))
`;

/** A command in a pseudo-terminal; the screen it showed, without colours. */
async function inTerminal(command: string[], steps: [string, string][], env: NodeJS.ProcessEnv): Promise<string> {
  console.log(`\n$ ${command.join(" ")}   (in a terminal)`);
  const { out } = await run("python3", ["-c", DRIVER, JSON.stringify(steps), ...command], env, { quiet: true });
  const screen = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  console.log(screen);
  return screen;
}

/** PATH without the folders that have a node, as on a computer without Node.js. */
function withoutNode(path: string): string {
  return path
    .split(delimiter)
    .filter((dir) => dir && !existsSync(join(dir, windows ? "node.exe" : "node")))
    .join(delimiter);
}

/** An environment with this PATH, under one name: Windows has Path, and a copy of the environment keeps its case. */
function withPath(env: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of Object.keys(result)) if (key.toUpperCase() === "PATH") delete result[key];
  result.PATH = path;
  return result;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- The package, the scripts served as from pots.sh, and the fake model as the AI that is set up already ----

const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "pots-install-script-"));
const npm = windows ? "npm.cmd" : "npm";
await must(npm, ["pack", "--pack-destination", work], process.env, { cwd: repo });
const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
if (!tarball) fail(`npm pack wrote no tarball to ${work}`);
const pkg = join(work, tarball);

const server = createServer((request, response) => {
  const file = { "/install.sh": "install.sh", "/install.ps1": "install.ps1" }[request.url ?? ""];
  if (!file) return void response.writeHead(404).end();
  response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(readFileSync(join(repo, "scripts", file)));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const model = await startFakeModel();
const piDir = join(homedir(), ".pi", "agent");
const models = join(piDir, "models.json");
if (existsSync(models)) fail(`${models} is there already; this needs a computer without pi's settings`);
mkdirSync(piDir, { recursive: true });
const fake = { baseUrl: model.url, api: "openai-completions", apiKey: "fake", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "coworker", contextWindow: 128_000 }] };
writeFileSync(models, JSON.stringify({ providers: { fake } }, null, 2));

const potsDir = join(homedir(), ".pots");
if (existsSync(potsDir)) fail(`${potsDir} is there already; this needs a computer without Pots`);
const clean = withPath({ ...process.env, POTS_PACKAGE: pkg, NO_COLOR: "1" }, withoutNode(process.env.PATH ?? ""));
for (const key of ["POTS_HOME", "PI_CODING_AGENT_DIR", "POTS_NO_INIT"]) delete clean[key];
check(spawnSync(windows ? "where" : "sh", windows ? ["node"] : ["-c", "command -v node"], { env: clean }).status !== 0, "a node is still on the PATH without Node.js");

/** Wait until pots status says the bot runs. */
async function waitForBot(pots: string[], env: NodeJS.ProcessEnv, bot: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  let status = "";
  while (Date.now() < deadline) {
    status = (await run(pots[0]!, [...pots.slice(1), "status"], env, { quiet: true })).out;
    if (new RegExp(`^${bot}: .*(idle|working)`, "m").test(status)) return;
    await pause(1_000);
  }
  fail(`${bot} did not start within 2 minutes:\n${status}`);
}

/** One request to the setup page, as its browser sends it: from the page's own origin, with its cookie. */
function page(url: URL, method: string, path: string, body?: unknown, cookie?: string): Promise<{ status: number; text: string; json: Record<string, unknown>; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: url.hostname, port: url.port, method, path, headers: { origin: url.origin, connection: "close", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // a page, not JSON
          }
          const set = res.headers["set-cookie"];
          resolve({ status: res.statusCode ?? 0, text, json, ...(set ? { cookie: set[0]!.split(";")[0]! } : {}) });
        });
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/**
 * The person at this computer's browser: the setup page pots init opened, through the redirect file it gave the opener.
 * It agrees, takes the AI that is set up already, which comes first, and makes the bot.
 */
async function onThePage(opened: string): Promise<void> {
  const setup = join(potsDir, "setup");
  const deadline = Date.now() + 300_000;
  let file: string | undefined;
  while (!file && Date.now() < deadline) {
    if (existsSync(opened)) file = readFileSync(opened, "utf8").trim().split("\n")[0];
    if (!file) await pause(500);
  }
  if (!file) fail("pots init did not open the setup page in the browser");
  const redirect = join(setup, file.split("/").pop()!);
  const url = new URL(/url=([^"]+)"/.exec(readFileSync(redirect, "utf8"))![1]!.replace(/&amp;/g, "&"));
  check(url.hostname === "127.0.0.1", `the setup page is not at this computer's address: ${url.origin}`);
  console.log(`\n(the browser) ${url.origin}/i/…/`);
  const html = await page(url, "GET", url.pathname);
  check(html.status === 200 && html.text.includes('<html lang="zh-CN">'), "the setup page is not in Chinese");
  const start = await page(url, "POST", `${url.pathname}start`, {});
  check(start.json.ok === true && start.cookie, `Start did not work: ${start.text}`);
  const ais = await page(url, "GET", `${url.pathname}ais`, undefined, start.cookie);
  const ready = (ais.json.ready ?? []) as { id: string }[];
  check(ready[0]?.id === "fake", `the setup page did not offer the AI that is set up already first: ${ais.text}`);
  const tried = await page(url, "POST", `${url.pathname}try`, { model: "fake/coworker" }, start.cookie);
  check(tried.json.ok === true, `the setup page could not try the model: ${tried.text}`);
  const made = await page(url, "POST", `${url.pathname}create`, { name: "Pots", model: "fake/coworker" }, start.cookie);
  check(made.json.ok === true, `the setup page did not make the bot: ${made.text}`);
}

if (!windows) {
  // ---- A computer without Node.js, set to Chinese, with a desktop: install, pots init opens the page, the bot ----

  // The browser opener of this computer: xdg-open on Linux, open on macOS. It writes down what it was given.
  const openers = join(work, "openers");
  const opened = join(work, "opened.txt");
  mkdirSync(openers, { recursive: true });
  for (const command of ["xdg-open", "open"]) {
    writeFileSync(join(openers, command), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${opened}"\n`);
    chmodSync(join(openers, command), 0o755);
  }
  const chinese = withPath({ ...clean, LC_ALL: "zh_CN.UTF-8", SHELL: "/bin/bash", DISPLAY: ":0", BROWSER: "" }, `${openers}${delimiter}${clean.PATH}`);
  for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) delete chinese[key];
  const [screen] = await Promise.all([
    inTerminal(["/bin/sh", "-c", `curl -fsSL ${site}/install.sh | sh`], [["pots chat 在这里显示同一个聊天", ""]], chinese),
    onThePage(opened),
  ]);
  check(screen.includes("<<exit 0>>"), "the script in the terminal did not end well");
  check(/✔ Node\.js v24\.\d+\.\d+ \(installed in .*\.pots\/node\)/.test(screen), "the script did not install Node.js into ~/.pots/node");
  check(/✔ Pots v\d+\.\d+\.\d+/.test(screen), "the script did not install Pots");
  check(screen.includes("Pots：一个住在你电脑上的 AI 同事。"), "pots init did not speak Chinese");
  check(screen.includes("正在浏览器里打开设置页面。"), "pots init did not open the setup page in this computer's browser");
  check(screen.includes("Pots 建好了，正在运行。"), "pots init did not say that the bot is made");
  check(screen.includes("要用 pots 命令，请打开一个新的终端窗口。"), "the script did not say that a new terminal finds pots");
  for (const file of [".profile", ".bashrc"]) check(readFileSync(join(homedir(), file), "utf8").includes('export PATH="$HOME/.pots/bin:$PATH"'), `~/${file} does not put ~/.pots/bin on PATH`);
  const login = spawnSync("bash", ["-lc", "command -v pots && pots --version"], { env: { ...clean, HOME: homedir() }, encoding: "utf8" });
  console.log(`\n$ bash -lc 'command -v pots && pots --version'\n${login.stdout}${login.stderr}`);
  check(login.status === 0 && login.stdout.includes(join(potsDir, "bin", "pots")) && /pots v\d/.test(login.stdout), "a new login shell does not find and run pots in ~/.pots/bin");
  const pots = [join(potsDir, "bin", "pots")];
  await waitForBot(pots, clean, "pots");
  check(JSON.parse(readFileSync(join(potsDir, "bots", "pots", "bot.json"), "utf8")).judge === "off", "pots init set a judge");
  const answer = await must(pots[0]!, ["chat", "--bot", "pots", "-m", "hello", "--timeout", "120"], clean);
  check(/Pots: ack: /.test(answer), "the bot's answer did not come back in pots chat");

  // ---- Again: it updates and restarts the service, and makes no second bot ----

  const again = await must("/bin/sh", ["-c", `curl -fsSL ${site}/install.sh | sh`], chinese, { input: "" });
  check(again.includes("✔ Node.js v24") && again.includes(`(in ${join(potsDir, "node")})`), "the script did not use the Node.js it installed before");
  // pots service install restarts it, once, and says what runs.
  check(/Installed and started \(.*\): Pots/.test(again) && again.split(" runs as process ").length === 2, "the script did not restart the service once");
  check(again.includes("Pots 已更新到"), "the script did not say that it updated Pots");
  check(readdirSync(join(potsDir, "bots")).length === 1, "the script made another bot");
  await waitForBot(pots, clean, "pots");
  await must(pots[0]!, ["service", "uninstall"], clean);

  // ---- The runner's Node.js 24 on PATH: the script uses it ----

  const home = join(work, "home");
  const runner = { ...process.env, POTS_HOME: home, POTS_PACKAGE: pkg, NO_COLOR: "1" };
  const own = await must("/bin/sh", ["-c", `curl -fsSL ${site}/install.sh | sh -s -- --no-init`], runner);
  check(own.includes("(already installed)"), "the script did not use the Node.js on PATH");
  check(!existsSync(join(home, "node")), "the script installed a Node.js where one was on PATH");
  check(own.includes("To make your bot, run pots init."), "the script did not say how to go on with --no-init");
  await must(npm, ["uninstall", "--global", "pi-durable-bot"], process.env);
} else {
  // ---- A computer without Node.js, and PowerShell that runs no scripts: install, no console for pots init ----

  // A new Windows PowerShell, as a person opens it: CI's steps run in PowerShell 7, whose PSModulePath would make Windows
  // PowerShell load PowerShell 7's modules, which fail there, and no policy of this process's goes to it.
  const powershell = (command: string, env: NodeJS.ProcessEnv, options: readonly string[] = []) => {
    const own = { ...env };
    for (const key of Object.keys(own)) if (["PSMODULEPATH", "PSEXECUTIONPOLICYPREFERENCE"].includes(key.toUpperCase())) delete own[key];
    return must("powershell.exe", ["-NoProfile", ...options, "-Command", command], own);
  };
  await powershell("Set-ExecutionPolicy -Scope LocalMachine Restricted -Force; Set-ExecutionPolicy -Scope CurrentUser Undefined -Force", process.env);
  // Run with -ExecutionPolicy Bypass, as the install command often is: what counts is the policy of the next PowerShell.
  const installed = await powershell(`irm ${site}/install.ps1 | iex`, clean, ["-ExecutionPolicy", "Bypass"]);
  check(/Node\.js v24\.\d+\.\d+ \(installed in .*\.pots\\node\)/.test(installed), "the script did not install Node.js into ~\\.pots\\node");
  check(installed.includes("There is no terminal here, so pots init did not run."), "the script did not say that pots init did not run");
  check(!installed.includes("Pots install:"), "the script failed");
  check((await powershell("Get-ExecutionPolicy -Scope CurrentUser; Get-ExecutionPolicy", process.env)).trim().split(/\s+/).join(" ") === "RemoteSigned RemoteSigned", "a new PowerShell does not have this user's policy RemoteSigned");
  const userPath = (await powershell("[Environment]::GetEnvironmentVariable('Path', 'User')", process.env)).trim();
  check(userPath.split(";")[0]?.toLowerCase() === join(potsDir, "bin").toLowerCase(), "~\\.pots\\bin is not first on the user's PATH");
  // A new PowerShell and a new cmd, with the PATH Windows gives new programs.
  const fresh = withPath(clean, `${withoutNode((await powershell("[Environment]::GetEnvironmentVariable('Path', 'Machine')", process.env)).trim())};${userPath}`);
  check((await powershell("pots --version", fresh)).includes("pots v"), "a new PowerShell does not find pots");
  check((await powershell("(Get-Command pots).Source", fresh)).trim().toLowerCase() === join(potsDir, "bin", "pots.ps1").toLowerCase(), "a new PowerShell does not run pots.ps1");
  check((await must("cmd.exe", ["/d", "/c", "pots --version"], fresh)).includes("pots v"), "a new cmd does not find pots");

  // ---- A bot with that Node.js, as a service ----

  const pots = ["cmd.exe", "/d", "/c", join(potsDir, "bin", "pots.cmd")];
  await must(pots[0]!, [...pots.slice(1), "init", "--yes", "--name", "CI", "--model", "fake/coworker", "--no-chat"], fresh);
  await waitForBot(pots, fresh, "ci");
  const answer = await must(pots[0]!, [...pots.slice(1), "chat", "--bot", "ci", "-m", "hello", "--timeout", "120"], fresh);
  check(answer.includes("CI: ack: [wake] DM"), "the bot's answer did not come back in pots chat");
  const service = readFileSync(join(potsDir, "bin", "pots.cmd"), "utf8");
  check(service.includes(join(potsDir, "node", "node.exe")), "the gateway does not run with the Node.js the script installed");

  // ---- Again: it updates and restarts the service, and makes no second bot ----

  const again = await powershell(`irm ${site}/install.ps1 | iex`, clean);
  check(again.includes(`(in ${join(potsDir, "node")})`), "the script did not use the Node.js it installed before");
  check(/Installed and started \(.*\): Pots/.test(again) && again.split(" runs as process ").length === 2 && again.includes("Pots is now"), "the script did not update Pots and restart the service once");
  check(readdirSync(join(potsDir, "bots")).length === 1, "the script made another bot");
  await must(pots[0]!, [...pots.slice(1), "service", "uninstall"], fresh);
}

await model.close();
server.close();
rmSync(models);
console.log("\nOK: the one-line install installed Pots on a computer without Node.js, and ran or updated it.");
