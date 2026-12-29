import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type RequestListener } from "node:http";
import { connect, type AddressInfo } from "node:net";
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

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, options: { input?: string; quiet?: boolean; cwd?: string } = {}): Promise<{ code: number | null; out: string }> {
  if (!options.quiet) console.log(`\n$ ${command} ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    // npm.cmd is a batch file, which only a shell runs: https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows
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

const PTY_DRIVER = `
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

async function inTerminal(command: string[], steps: [string, string][], env: NodeJS.ProcessEnv): Promise<string> {
  console.log(`\n$ ${command.join(" ")}   (in a terminal)`);
  const { out } = await run("python3", ["-c", PTY_DRIVER, JSON.stringify(steps), ...command], env, { quiet: true });
  const screen = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  console.log(screen);
  return screen;
}

function withoutNode(path: string): string {
  return path
    .split(delimiter)
    .filter((dir) => dir && !existsSync(join(dir, windows ? "node.exe" : "node")))
    .join(delimiter);
}

/** Windows names it Path, and process.env ignores case there, but a copy of it does not: https://nodejs.org/api/process.html#processenv */
function withPath(env: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of Object.keys(result)) if (key.toUpperCase() === "PATH") delete result[key];
  result.PATH = path;
  return result;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "pots-install-script-"));
const npm = windows ? "npm.cmd" : "npm";
await must(npm, ["pack", "--pack-destination", work], process.env, { cwd: repo });
const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
if (!tarball) fail(`npm pack wrote no tarball to ${work}`);
const pkg = join(work, tarball);
const upgrading = process.env.POTS_SMOKE_UPGRADE === "1";
const version = upgrading ? "0.9.16" : "0.9.17";
const candidate = readFileSync(pkg);
let initial = pkg;
const oldScripts = new Map<string, string>();
if (upgrading) {
  await must(npm, ["pack", "pi-durable-bot@0.9.16", "--registry=https://registry.npmjs.org/", "--pack-destination", work]);
  initial = join(work, "pi-durable-bot-0.9.16.tgz");
  const name = windows ? "install.ps1" : "install.sh";
  const upstream = await fetch(`https://github.com/Crokily/pi-durable-bot/releases/download/v0.9.16/${name}`);
  check(upstream.ok, `cannot get the exact 0.9.16 ${name}: HTTP ${upstream.status}`);
  oldScripts.set(name, await upstream.text());
}

const serveScripts: RequestListener = (request, response) => {
  const path = new URL(request.url ?? "/", "http://pots.test").pathname;
  if (path === "/candidate.tgz") return void response.end(candidate);
  if (path === "/pi-durable-bot") {
    const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    check(manifest.version === "0.9.17", "the candidate manifest is not 0.9.17");
    const dist = { tarball: `http://${request.headers.host}/candidate.tgz`, integrity: `sha512-${createHash("sha512").update(candidate).digest("base64")}` };
    return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist } },
    }));
  }
  const file = { "/install.sh": "install.sh", "/install.ps1": "install.ps1" }[path];
  if (!file) return void response.writeHead(302, { location: `https://registry.npmjs.org${path}` }).end();
  response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(oldScripts.get(file) ?? readFileSync(join(repo, "scripts", file)));
};
const server = createServer(serveScripts);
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
const clean = withPath({ ...process.env, POTS_PACKAGE: initial, NO_COLOR: "1", npm_config_audit: "false", npm_config_fund: "false" }, withoutNode(process.env.PATH ?? ""));
for (const key of ["POTS_HOME", "PI_CODING_AGENT_DIR", "POTS_NO_INIT"]) delete clean[key];
check(spawnSync(windows ? "where" : "sh", windows ? ["node"] : ["-c", "command -v node"], { env: clean }).status !== 0, "a node is still on the PATH without Node.js");

async function builtBeside(run: () => Promise<string>): Promise<string> {
  const folder = join(potsDir, "node", ...(windows ? [] : ["lib"]), "node_modules");
  let seen = false;
  const timer = setInterval(() => (seen ||= readdirSync(folder).some((name) => name.startsWith(".pots-update-"))), 100);
  const said = await run();
  clearInterval(timer);
  check(seen, "the script did not build the new Pots beside the old one");
  check(!readdirSync(folder).some((name) => name.startsWith(".pots-update-")), "the script left the place where it built the new Pots");
  return said;
}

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

async function startProxy(user: string, password: string): Promise<{ address: string; tunnels: Set<string>; close: () => void }> {
  const login = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  const tunnels = new Set<string>();
  const proxy = createServer((request, response) => {
    if (request.headers["proxy-authorization"] === login) serveScripts(request, response);
    else response.writeHead(407, { "proxy-authenticate": 'Basic realm="test"' }).end();
  });
  proxy.on("connect", (request, socket, head) => {
    socket.on("error", () => {});
    if (request.headers["proxy-authorization"] !== login) return void socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n');
    const target = request.url ?? "";
    if (target !== "nodejs.org:443" && target !== "registry.npmjs.org:443") {
      return void socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    }
    tunnels.add(target);
    const out = connect(443, target.slice(0, -4), () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      out.write(head);
      out.pipe(socket).pipe(out);
    });
    out.on("error", () => socket.destroy());
    socket.on("close", () => out.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  return {
    address: `http://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    tunnels,
    close: () => {
      proxy.close();
      proxy.closeAllConnections();
    },
  };
}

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

async function verifiedVersion(pots: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const said = await must(pots[0]!, [...pots.slice(1), "--version"], env);
  check(said.trim() === `pots v${version}`, `initial command is not ${version}: ${said}`);
}

async function upgrade(pots: string[], env: NodeJS.ProcessEnv, bot: string): Promise<void> {
  const config = join(potsDir, "bots", bot, "bot.json");
  const before = readFileSync(config);
  const reg: NodeJS.ProcessEnv = { ...env, npm_config_registry: `${site}/` };
  delete reg.POTS_PACKAGE;
  const updated = await must(pots[0]!, [...pots.slice(1), "update", "0.9.17"], reg);
  check(updated.includes("The gateway runs Pots 0.9.17."), "the gateway did not switch versions");
  check((await must(pots[0]!, [...pots.slice(1), "--version"], env)).trim() === "pots v0.9.17", "the CLI did not switch versions");
  await waitForBot(pots, env, bot);
  const old = await must(pots[0]!, [...pots.slice(1), "chat", "--bot", bot, "--timeout", "10"], env);
  check(old.includes("hello") && old.includes("ack:"), "the chat made before the update was not there afterwards");
  const beforeRequests = model.requests.length;
  const answer = await must(pots[0]!, [...pots.slice(1), "chat", "--bot", bot, "-m", "after-0917-update", "--timeout", "120"], env);
  const heard = model.requests.slice(beforeRequests).some((request) => request.messages.some((message) =>
    message.role === "user" && message.content.includes("after-0917-update")));
  check(answer.includes("ack:") && heard, "the previous bot did not hear and answer the new message after the update");
  check(readFileSync(config).equals(before), "the update changed the bot config");
  check(readdirSync(join(potsDir, "bots")).length === 1, "the update made another bot");
}

if (!windows) {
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
  await verifiedVersion(pots, clean);
  await waitForBot(pots, clean, "pots");
  check(JSON.parse(readFileSync(join(potsDir, "bots", "pots", "bot.json"), "utf8")).judge === "off", "pots init set a judge");
  const answer = await must(pots[0]!, ["chat", "--bot", "pots", "-m", "hello", "--timeout", "120"], clean);
  check(/Pots: ack: /.test(answer), "the bot's answer did not come back in pots chat");

  if (upgrading) {
    await upgrade(pots, clean, "pots");
    await must(pots[0]!, ["service", "uninstall"], clean);
  } else {
  const again = await builtBeside(() => must("/bin/sh", ["-c", `curl -fsSL ${site}/install.sh | sh`], chinese, { input: "" }));
  check(again.includes("✔ Node.js v24") && again.includes(`(in ${join(potsDir, "node")})`), "the script did not use the Node.js it installed before");
  check(/Installed and started \(.*\): Pots/.test(again) && again.split(" runs as process ").length === 2, "the script did not restart the service once");
  check(again.includes("Pots 已更新到"), "the script did not say that it updated Pots");
  check(readdirSync(join(potsDir, "bots")).length === 1, "the script made another bot");
  await waitForBot(pots, clean, "pots");
  await must(pots[0]!, ["service", "uninstall"], clean);

  const home = join(work, "home");
  const runner = { ...process.env, POTS_HOME: home, POTS_PACKAGE: pkg, NO_COLOR: "1" };
  const own = await must("/bin/sh", ["-c", `curl -fsSL ${site}/install.sh | sh -s -- --no-init`], runner);
  check(own.includes("(already installed)"), "the script did not use the Node.js on PATH");
  check(!existsSync(join(home, "node")), "the script installed a Node.js where one was on PATH");
  check(own.includes("To make your bot, run pots init."), "the script did not say how to go on with --no-init");
  await must(npm, ["uninstall", "--global", "pi-durable-bot"], process.env);
  }
} else {
  // PowerShell 7 drops its module paths only when it starts Windows PowerShell itself: https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_psmodulepath#starting-windows-powershell-from-powershell-7
  // A process-scope execution policy lives in PSExecutionPolicyPreference: https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies#execution-policy-scope-and-precedence
  const powershell = (command: string, env: NodeJS.ProcessEnv, options: readonly string[] = []) => {
    const own = { ...env };
    for (const key of Object.keys(own)) if (["PSMODULEPATH", "PSEXECUTIONPOLICYPREFERENCE"].includes(key.toUpperCase())) delete own[key];
    return must("powershell.exe", ["-NoProfile", ...options, "-Command", command], own);
  };
  await powershell("Set-ExecutionPolicy -Scope LocalMachine Restricted -Force; Set-ExecutionPolicy -Scope CurrentUser Undefined -Force", process.env);
  const installed = await powershell(`irm ${site}/install.ps1 | iex`, clean, ["-ExecutionPolicy", "Bypass"]);
  check(/Node\.js v24\.\d+\.\d+ \(installed in .*\.pots\\node\)/.test(installed), "the script did not install Node.js into ~\\.pots\\node");
  check(installed.includes("There is no terminal here, so pots init did not run."), "the script did not say that pots init did not run");
  check(!installed.includes("Pots install:"), "the script failed");
  check((await powershell("Get-ExecutionPolicy -Scope CurrentUser; Get-ExecutionPolicy", process.env)).trim().split(/\s+/).join(" ") === "RemoteSigned RemoteSigned", "a new PowerShell does not have this user's policy RemoteSigned");
  const userPath = (await powershell("[Environment]::GetEnvironmentVariable('Path', 'User')", process.env)).trim();
  check(userPath.split(";")[0]?.toLowerCase() === join(potsDir, "bin").toLowerCase(), "~\\.pots\\bin is not first on the user's PATH");
  const newProgramEnv = withPath(clean, `${withoutNode((await powershell("[Environment]::GetEnvironmentVariable('Path', 'Machine')", process.env)).trim())};${userPath}`);
  check((await powershell("pots --version", newProgramEnv)).includes("pots v"), "a new PowerShell does not find pots");
  check((await powershell("(Get-Command pots).Source", newProgramEnv)).trim().toLowerCase() === join(potsDir, "bin", "pots.ps1").toLowerCase(), "a new PowerShell does not run pots.ps1");
  check((await must("cmd.exe", ["/d", "/c", "pots --version"], newProgramEnv)).includes("pots v"), "a new cmd does not find pots");

  const home = join(work, "张三");
  const temp = join(home, "Temp");
  mkdirSync(temp, { recursive: true });
  const installsIn = async (env: NodeJS.ProcessEnv, node: string) => {
    const said = await powershell(`irm ${site}/install.ps1 | iex`, env, ["-ExecutionPolicy", "Bypass"]);
    check(!said.includes("Pots install:") && said.includes(node), `the script failed, or did not use a Node.js "${node}", with paths that are not ASCII`);
    const chinese = spawnSync("cmd.exe", ["/d", "/s", "/c", `"chcp 936 >nul && cmd /d /s /c ""${join(env.POTS_HOME!, "bin", "pots.cmd")}" --version""`], { env, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true });
    check(chinese.status === 0 && chinese.stdout.includes("pots v"), `pots does not run in a Chinese cmd and a home whose path is not ASCII: ${chinese.stdout}${chinese.stderr}`);
  };
  const named = { POTS_NO_INIT: "1", TEMP: temp, TMP: temp };
  await installsIn({ ...newProgramEnv, ...named, POTS_HOME: join(home, ".pots") }, "(installed in ");
  const prefix = join(work, "软件", "npm");
  const nodeOnPath = { ...process.env, ...named, POTS_PACKAGE: pkg, NO_COLOR: "1", POTS_HOME: join(homedir(), "张三", ".pots"), NPM_CONFIG_PREFIX: prefix };
  await installsIn(nodeOnPath, "(already installed)");
  check(existsSync(join(prefix, "node_modules", "pi-durable-bot")), "the script did not install Pots into npm's global folder whose path is not ASCII");
  await installsIn(nodeOnPath, "(already installed)");

  const oldNode = `node-v24.13.0-win-${process.arch}`;
  await must("curl.exe", ["-fsSL", "-o", join(work, "old.zip"), `https://nodejs.org/dist/v24.13.0/${oldNode}.zip`], process.env);
  await must(join(process.env.SystemRoot!, "System32", "tar.exe"), ["-xf", join(work, "old.zip")], process.env, { cwd: join(work, "软件") });
  const oldOnPath = withPath({ ...nodeOnPath, NPM_CONFIG_PREFIX: join(work, "old-npm") }, `${join(work, "软件", oldNode)}${delimiter}${process.env.PATH}`);
  for (const _ of ["new", "again"]) await installsIn({ ...oldOnPath, POTS_HOME: join(work, "old-home") }, "Node.js v24.13.0 (already installed)");
  await installsIn({ ...oldOnPath, POTS_HOME: join(home, "old", ".pots") }, "(installed in ");

  const pots = ["cmd.exe", "/d", "/c", join(potsDir, "bin", "pots.cmd")];
  await must(pots[0]!, [...pots.slice(1), "init", "--yes", "--name", "CI", "--model", "fake/coworker", "--no-chat"], newProgramEnv);
  await verifiedVersion(pots, newProgramEnv);
  await waitForBot(pots, newProgramEnv, "ci");
  const answer = await must(pots[0]!, [...pots.slice(1), "chat", "--bot", "ci", "-m", "hello", "--timeout", "120"], newProgramEnv);
  check(answer.includes("CI: ack: [wake] DM"), "the bot's answer did not come back in pots chat");
  const service = readFileSync(join(potsDir, "bin", "pots.cmd"), "utf8");
  check(service.includes(join(potsDir, "node", "node.exe")), "the gateway does not run with the Node.js the script installed");

  if (upgrading) {
    await upgrade(pots, newProgramEnv, "ci");
  } else {
  const again = await builtBeside(() => powershell(`irm ${site}/install.ps1 | iex`, clean));
  check(again.includes(`(in ${join(potsDir, "node")})`), "the script did not use the Node.js it installed before");
  check(/Installed and started \(.*\): Pots/.test(again) && again.split(" runs as process ").length === 2 && again.includes("Pots is now"), "the script did not update Pots and restart the service once");
  check(readdirSync(join(potsDir, "bots")).length === 1, "the script made another bot");
  }
  await must(pots[0]!, [...pots.slice(1), "service", "uninstall"], newProgramEnv);

  const proxy = await startProxy("user", "p%w:@");
  const behindProxy = { ...clean, http_proxy: proxy.address, https_proxy: proxy.address, POTS_HOME: join(work, "behind-proxy") };
  const throughProxy = await powershell(`$installer = curl.exe -fsSL --ssl-revoke-best-effort http://pots.test/install.ps1; if ($LASTEXITCODE -eq 0) { iex ($installer -join "\`n") }`, behindProxy, ["-ExecutionPolicy", "Bypass"]);
  check(throughProxy.includes("There is no terminal here, so pots init did not run."), "with a proxy in https_proxy, the script did not get to pots init");
  for (const host of ["nodejs.org:443", "registry.npmjs.org:443"]) check(proxy.tunnels.has(host), `the script did not reach ${host} through the proxy in https_proxy`);
  proxy.close();
}

await model.close();
server.close();
rmSync(models);
console.log(upgrading ? "\nOK: public 0.9.16 installed and answered; pots update switched to exact 0.9.17 candidate with chat and bot intact." : "\nOK: exact 0.9.17 candidate installed from the one-line script and answered.");
