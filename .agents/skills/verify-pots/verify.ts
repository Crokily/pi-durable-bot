#!/usr/bin/env node
// verify-pots: start a real, isolated Pots from any checkout, use it as a person would, keep the evidence.
// Usage: node .agents/skills/verify-pots/verify.ts help
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MASK, secretsOfText } from "../../../src/core/secrets.ts";
import { botDir, drive, environment, EVIDENCE, Failure, fail, Flags, gatewayLog, home, isolating, keep, leaseFile, load, LOCK, marker, REPO, ROOT, type Run, runFile, runId, save } from "./lib.ts";

const SELF = fileURLToPath(import.meta.url);
const PROC = existsSync("/proc/self/environ");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when pid runs and is a process of this run: it started with the run's marker in its environment. */
function ours(pid: number | undefined, run: Run): pid is number {
  if (!pid || !alive(pid)) return false;
  // No /proc (macOS): trust the pid we recorded.
  if (!PROC) return true;
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker(run));
  } catch {
    return false;
  }
}

/** pid and the processes it runs under. */
function lineage(pid: number): number[] {
  const pids: number[] = [];
  for (let at = pid; at > 1 && !pids.includes(at); ) {
    pids.push(at);
    try {
      at = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${at}/status`, "utf8"))?.[1] ?? 0);
    } catch {
      break;
    }
  }
  return pids;
}

/**
 * Every process of the run, however it was started: the gateway, the model, the lease, and what the bot's commands
 * left running. Not this process or those it runs under, nor the spared ones and theirs. Without /proc, the recorded ones.
 */
function processes(run: Run, spare: number[] = []): number[] {
  if (!PROC) return [run.gateway?.pid, run.model?.pid, run.lock].filter((pid) => ours(pid, run));
  const spared = new Set([process.pid, ...spare].flatMap(lineage));
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => !spared.has(pid) && ours(pid, run));
}

const commandLine = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim().slice(0, 160);
  } catch {
    return `process ${pid}`;
  }
};

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {
    // it ended
  }
};

/** Stop these processes: SIGTERM, then SIGKILL what is left after `seconds`. */
async function stop(pids: number[], run: Run, seconds = 30): Promise<void> {
  for (const pid of pids) if (ours(pid, run)) signal(pid, "SIGTERM");
  const end = Date.now() + seconds * 1000;
  while (pids.some((pid) => ours(pid, run)) && Date.now() < end) await new Promise((done) => setTimeout(done, 200));
  for (const pid of pids) if (ours(pid, run)) signal(pid, "SIGKILL");
}

/**
 * Stop every process of the run but the spared ones, and what they start while they stop, until a look finds none:
 * SIGTERM to each once, SIGKILL to what is left after `seconds`. The command line of each, by pid.
 */
async function sweep(run: Run, spare: number[] = [], seconds = 10): Promise<Map<number, string>> {
  const stopped = new Map<number, string>();
  const end = Date.now() + seconds * 1000;
  for (let left = processes(run, spare); left.length; left = processes(run, spare)) {
    const hard = Date.now() > end;
    if (Date.now() > end + 10_000) fail(`these processes of the run did not stop:\n${left.map(commandLine).join("\n")}`);
    for (const pid of left) {
      if (stopped.has(pid) && !hard) continue;
      if (!stopped.has(pid)) stopped.set(pid, commandLine(pid));
      signal(pid, hard ? "SIGKILL" : "SIGTERM");
    }
    await new Promise((done) => setTimeout(done, hard ? 100 : 200));
  }
  return stopped;
}

async function waitUntil(what: string, check: () => boolean, seconds: number): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > end) fail(`timed out after ${seconds}s waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

/** The gateway's log lines from a byte offset. */
function logLines(run: Run, from = 0): Record<string, unknown>[] {
  if (!existsSync(gatewayLog(run))) return [];
  return readFileSync(gatewayLog(run))
    .subarray(from)
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { message: line };
      }
    });
}

async function startGateway(run: Run): Promise<void> {
  if (ours(run.gateway?.pid, run)) fail(`the gateway of ${run.id} runs already (pid ${run.gateway!.pid})`);
  const from = existsSync(gatewayLog(run)) ? readFileSync(gatewayLog(run)).length : 0;
  const out = openSync(gatewayLog(run), "a");
  const child = spawn(process.execPath, [join(run.repo, "src/cli/pots.ts"), "start"], { cwd: run.repo, env: environment(run), detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  child.unref();
  run.gateway = { pid: child.pid!, from };
  save(run);
  await waitUntil(
    "the gateway to start",
    () => {
      const lines = logLines(run, from);
      const failed = lines.find((line) => line.message === "bot start failed");
      if (failed) fail(`the bot did not start: ${String(failed.error)} (see ${gatewayLog(run)})`);
      if (!ours(child.pid, run)) fail(holds(run) ? `the gateway exited while starting (see ${gatewayLog(run)})` : `the lease let the lock go and stopped the run: see the last line of ${gatewayLog(run)}`);
      return lines.some((line) => line.message === "started") && (!run.bot || lines.some((line) => line.message === "bot started"));
    },
    60,
  );
}

// ---------------------------------------------------------------- commands

async function checkout(commit: string | undefined, depsFrom: string | undefined): Promise<void> {
  if (!commit) fail("checkout <commit> [--deps-from <checkout>]");
  const sha = git(REPO, "rev-parse", `${commit}^{commit}`);
  const dir = join(ROOT, "src", sha.slice(0, 12));
  if (!existsSync(dir)) {
    mkdirSync(dirname(dir), { recursive: true });
    git(REPO, "worktree", "add", "--detach", dir, sha);
  }
  if (!existsSync(join(dir, "node_modules"))) {
    // A checkout with nearly the same lock file gives most of the packages; npm install then changes only the rest.
    if (depsFrom) cpSync(join(resolve(depsFrom), "node_modules"), join(dir, "node_modules"), { recursive: true, verbatimSymlinks: true });
    heavy(dir, "npm", [depsFrom ? "install" : "ci", "--ignore-scripts", "--no-audit", "--no-fund", ...(depsFrom ? ["--no-save", "--prefer-offline"] : [])]);
  }
  console.log(dir);
}

async function up(id: string | undefined, flags: Flags): Promise<void> {
  if (existsSync(runFile(runId(id)))) fail(`run ${id} exists: doctor it, or down it first`);
  const env = Object.fromEntries(flags.all("env").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  const kept = Object.keys(env).filter(isolating);
  if (kept.length) fail(`--env ${kept.join(", ")}: the run sets these itself, to keep it apart from this computer's Pots, pi, desktop and service manager`);
  const repo = resolve(flags.one("repo") ?? REPO);
  const dir = join(ROOT, "runs", id!);
  const evidence = join(EVIDENCE, id!);
  for (const sub of ["home", "pi", "user", "platform", "bin", "runtime"]) mkdirSync(join(dir, sub), { recursive: true });
  mkdirSync(evidence, { recursive: true });
  for (const name of ["xdg-open", "open"]) writeFileSync(join(dir, "bin", name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // A run reaches no service manager and no root: pots service, the bot's commands and a shell of the run get these first.
  for (const name of ["systemctl", "journalctl", "loginctl", "systemd-run", "launchctl", "sudo"]) {
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\necho "verify-pots: ${name} is not for a run: it would reach this computer's own service manager (use verify.ts gateway <id> stop|start)" >&2\nexit 1\n`, { mode: 0o755 });
  }
  const run: Run = { id: id!, repo, commit: git(repo, "rev-parse", "HEAD"), dir, evidence, bot: !flags.has("no-bot"), env, idle: Number(flags.one("idle") ?? 300), windows: [] };
  save(run);
  drive(run);
  // --env values stay in the run's state, which down deletes: they may be secrets.
  const shown = flags.raw.map((arg, i, all) => (all[i - 1] === "--env" ? `${arg.split("=")[0]}=[hidden]` : arg.startsWith("--env=") ? `--env=${arg.slice(6).split("=")[0]}=[hidden]` : arg));
  writeFileSync(join(evidence, "run.json"), JSON.stringify({ id, repo, commit: run.commit, started: new Date().toISOString(), flags: shown }, null, 2));

  await acquire(run, flags);
  await startModel(run, flags.one("script"));

  if (run.bot) {
    mkdirSync(botDir(run), { recursive: true });
    const extra = flags.one("bot-json") ? (JSON.parse(flags.one("bot-json")!) as Record<string, unknown>) : {};
    const channels = [{ id: "test", type: "test", dir: join(dir, "platform"), me: "bot" }, ...((extra.channels as unknown[]) ?? [])];
    writeFileSync(join(botDir(run), "bot.json"), JSON.stringify({ name: "Coworker", model: "fake/coworker", thinking: "off", judge: "off", ...extra, channels }, null, 2));
    if (!flags.has("look")) {
      // Pots adds its look routine at a bot's first start; without --look the bot starts as one that has it already.
      const db = new DatabaseSync(join(botDir(run), "bot.sqlite"));
      db.exec("CREATE TABLE bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO bot_state VALUES ('look_added', 'verify')");
      db.close();
    }
  }
  await startGateway(run);
  console.log(JSON.stringify({ id, repo, commit: run.commit, home: home(run), evidence, model: run.model!.url, gateway: run.gateway!.pid }, null, 2));
}

const locked = (run: Run) => join(run.dir, "locked");
const holds = (run: Run) => !LOCK || (ours(run.lock, run) && existsSync(locked(run)));

/**
 * Take the shared lock for this run, if the computer has one and the run does not hold it now. The lease process that
 * holds it belongs to this command: it lets go, and stops the run's processes, as soon as the run is not driven: no
 * verify.ts command on it for run.idle seconds, or the driver (--driver, $POTS_VERIFY_DRIVER) ended, or this command
 * ended before the lock came. A driver named while the run holds the lock takes over from the one before.
 */
async function acquire(run: Run, flags: Flags): Promise<void> {
  const named = flags.one("driver") ?? process.env.POTS_VERIFY_DRIVER;
  const driver = named === undefined || named === "" ? undefined : Number(named);
  if (driver !== undefined && !(Number.isInteger(driver) && driver > 0 && alive(driver))) fail(`--driver ${named}: no process ${named} runs`);
  if (holds(run)) {
    // The lease reads the driver at each look.
    if (named !== undefined) {
      run.driver = driver;
      save(run);
    }
    return;
  }
  rmSync(locked(run), { force: true });
  run.driver = driver;
  const wait = Number(flags.one("lock-timeout") ?? 3600);
  const holder = spawn("flock", ["-o", "-w", String(wait), LOCK!, process.execPath, SELF, "lease", run.id, "--waiter", String(process.pid)], { env: { ...process.env, POTS_VERIFY_ROOT: ROOT, POTS_VERIFY_RUN: run.dir }, detached: true, stdio: "ignore" });
  let ended = false;
  holder.on("exit", () => (ended = true));
  holder.unref();
  run.lock = holder.pid!;
  save(run);
  console.error(`waiting for ${LOCK} ...`);
  await waitUntil(
    `the lock ${LOCK}`,
    () => {
      if (ended && !existsSync(locked(run))) fail(`the lease ended before the run had the lock: see the last line of ${gatewayLog(run)}`);
      return existsSync(locked(run));
    },
    wait + 5,
  );
}

/**
 * The lease: runs while flock holds the lock for it, and ends (so flock lets go) when the run is no longer driven.
 * waiter: the command that waited for the lock; when it ended before the lock came, no one drives the run.
 */
async function lease(id: string, waiter: number): Promise<void> {
  let run = load(id);
  const release = async (why: string) => {
    if (existsSync(run.evidence)) appendFileSync(gatewayLog(run), `${JSON.stringify({ time: new Date().toISOString(), message: `verify: lock released, the run's processes stopped: ${why}` })}\n`);
    rmSync(locked(run), { force: true });
    await sweep(run, run.driver ? [run.driver] : [], 30);
    process.exit(0);
  };
  process.on("SIGTERM", () => process.exit(0));
  if (waiter && !alive(waiter)) await release(`the command that waited for the lock, process ${waiter}, ended before it came`);
  for (let first = true; ; first = false) {
    if (!existsSync(runFile(id))) process.exit(0);
    try {
      // The driver may change: gateway start --driver.
      run = load(id);
    } catch {
      process.exit(0);
    }
    if (run.driver && !alive(run.driver)) await release(`its driver, process ${run.driver}, ended`);
    const idle = (Date.now() - statSync(leaseFile(run)).mtimeMs) / 1000;
    if (idle > run.idle) await release(`no verify.ts command for ${Math.round(idle)} s`);
    if (first) writeFileSync(locked(run), String(process.pid));
    await new Promise((done) => setTimeout(done, 2_000));
  }
}

async function startModel(run: Run, script: string | undefined = run.model?.script): Promise<void> {
  rmSync(join(run.dir, "model.url"), { force: true });
  const out = openSync(join(run.evidence, "model.log"), "a");
  const model = spawn(process.execPath, [SELF, "serve-model", run.id, ...(script ? ["--script", resolve(script)] : [])], { env: { ...environment(run), POTS_VERIFY_ROOT: ROOT }, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  model.unref();
  await waitUntil("the fake model", () => existsSync(join(run.dir, "model.url")), 30);
  run.model = { pid: model.pid!, url: readFileSync(join(run.dir, "model.url"), "utf8"), ...(script ? { script: resolve(script) } : {}) };
  save(run);
  writeFileSync(
    join(run.dir, "pi", "models.json"),
    JSON.stringify({ providers: { fake: { baseUrl: run.model.url, api: "openai-completions", apiKey: "fake", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "coworker", contextWindow: 128_000, input: ["text", "image"] }] } } }, null, 2),
  );
}

async function serveModel(run: Run, custom: string | undefined): Promise<void> {
  const support = (await import(pathToFileURL(join(REPO, "test/support/fake-model.ts")).href)) as typeof import("../../../test/support/fake-model.ts");
  type Answer = NonNullable<Parameters<typeof support.startFakeModel>[0]>;
  const script = custom ? ((await import(pathToFileURL(resolve(custom)).href)) as { default: Answer }).default : support.coworker;
  const log = join(run.evidence, "model.jsonl");
  // Memory passes and tidies go to a script of yours too; without one they get the fake model's own answers.
  const memory: Answer = custom ? script : (req) => ({ text: support.isTidy(req) ? "Nothing changed." : "Nothing to save." });
  const logged =
    (answer: Answer): Answer =>
    async (req) => {
      const reply = await answer(req);
      const kind = support.isMemoryPass(req) || support.isTidy(req) ? "memory" : support.isChild(req) ? "child" : support.isPing(req) ? "ping" : "agent";
      appendFileSync(log, `${JSON.stringify({ at: new Date(req.at).toISOString(), kind, last: support.lastUser(req).slice(0, 4000), reply })}\n`);
      return reply;
    };
  const model = await support.startFakeModel(logged(script), { memory: logged(memory) });
  writeFileSync(join(run.dir, "model.url"), model.url);
}

async function doctor(run: Run): Promise<void> {
  const checks: [string, boolean, string][] = [];
  const head = git(run.repo, "rev-parse", "HEAD");
  checks.push(["checkout", head === run.commit, `${run.repo} at ${head.slice(0, 12)}${head === run.commit ? "" : ` (the run started at ${run.commit.slice(0, 12)})`}`]);
  checks.push(["isolated home", home(run) !== join(process.env.HOME ?? "", ".pots"), home(run)]);
  const held = holds(run);
  checks.push(["lock", held, !LOCK ? "none (POTS_HEAVY_LOCK unset)" : held ? `${LOCK}, lease ${run.lock}, lets go after ${run.idle} s without a command${run.driver ? ` or when process ${run.driver} ends` : ""}` : `not held: the run was not driven and let it go, see gateway.log (gateway <id> start takes it again)`]);
  checks.push(["fake model", ours(run.model?.pid, run) && (await answers(run.model!.url)), run.model?.url ?? "not started"]);
  checks.push(["gateway", ours(run.gateway?.pid, run), `pid ${run.gateway?.pid ?? "-"}, log ${gatewayLog(run)}`]);
  if (ours(run.gateway?.pid, run)) {
    const status = potsCommand(run, ["status"], false);
    checks.push(["pots status", status.ok, status.out.trim().split("\n").slice(0, 8).join(" | ")]);
  }
  for (const [name, ok, detail] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
  if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
}

function answers(url: string): Promise<boolean> {
  return new Promise((done) => {
    const req = request(`${url.replace(/\/v1$/, "")}/`, { method: "GET", timeout: 3000 }, (res) => {
      res.resume();
      done(true);
    });
    req.on("error", () => done(false));
    req.end();
  });
}

/** The command of a pots command line: its first word after the options that pots takes before it. */
function potsVerb(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--log-level" || args[i] === "--completions") i++;
    else if (!args[i]!.startsWith("-")) return args[i];
  }
  return undefined;
}

/**
 * The checkout's pots on the run's home. pots service manages this computer's own service, so it is refused here; any
 * other way to a service manager fails too (bin/).
 */
function potsCommand(run: Run, args: string[], inherit = true): { ok: boolean; out: string } {
  if (potsVerb(args) === "service") fail("pots service is not for a run: it manages this computer's own service. Use verify.ts gateway <id> stop|start, and read <evidence>/gateway.log");
  try {
    const out = execFileSync(process.execPath, [join(run.repo, "src/cli/pots.ts"), ...args], { cwd: run.repo, env: environment(run), encoding: "utf8", timeout: 120_000, stdio: inherit ? ["inherit", "pipe", "inherit"] : "pipe" });
    if (inherit) process.stdout.write(out);
    return { ok: true, out };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; status?: number };
    if (inherit) {
      process.stdout.write(e.stdout ?? "");
      process.exitCode = e.status ?? 1;
    }
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

/** A person on the test channel: append a record to its platform file, as scripts/test-platform.ts does. */
function say(run: Run, args: string[], flags: Flags): void {
  const [place, person, text] = args;
  if (!place || !person || text === undefined) fail("say <id> <place> <person> <text> [--thread <message id>] [--file <path>]");
  const message = `m-${randomUUID()}`;
  // Each file in a folder of its own, as a platform keeps each upload apart: two files may have one name.
  const files = flags.all("file").map((file, i) => {
    const url = join("files", message, String(i), basename(file));
    mkdirSync(dirname(join(run.dir, "platform", url)), { recursive: true });
    copyFileSync(file, join(run.dir, "platform", url));
    const type = execFileSync("file", ["--brief", "--mime-type", file], { encoding: "utf8", timeout: 10_000 }).trim();
    return { name: basename(file), type, size: statSync(file).size, url };
  });
  const record = { id: message, at: Date.now(), place, person, type: "message", text, ...(flags.one("thread") ? { thread: flags.one("thread") } : {}), ...(files.length ? { files } : {}) };
  appendFileSync(join(run.dir, "platform", "platform.jsonl"), `${JSON.stringify(record)}\n`);
  console.log(record.id);
}

function platform(run: Run, count: string | undefined, flags: Flags): void {
  const file = join(run.dir, "platform", "platform.jsonl");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const shown = lines.slice(-Number(count ?? 30));
  console.log(shown.join("\n"));
  keep(run, flags, shown.join("\n"));
}

function query(run: Run, sql: string | undefined, flags: Flags): void {
  if (!sql) fail('db <id> "<SELECT ...>" [--save <name>]');
  const db = new DatabaseSync(join(botDir(run), "bot.sqlite"), { readOnly: true });
  try {
    const text = db.prepare(sql).all().map((row) => JSON.stringify(row)).join("\n");
    console.log(text);
    keep(run, flags, text);
  } finally {
    db.close();
  }
}

/** Wait until a query has rows, or the gateway prints a line with this message, since the last start. */
async function wait(run: Run, flags: Flags): Promise<void> {
  const sql = flags.one("sql");
  const message = flags.one("log");
  const count = Number(flags.one("count") ?? 1);
  if (!sql && !message) fail('wait <id> --sql "<SELECT ...>" [--count n] | --log "<message>" [--timeout s]');
  await waitUntil(sql ?? message!, () => {
    if (message) return logLines(run, run.gateway?.from ?? 0).filter((line) => line.message === message).length >= count;
    const db = new DatabaseSync(join(botDir(run), "bot.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql!).all().length >= count;
    } catch {
      return false;
    } finally {
      db.close();
    }
  }, Number(flags.one("timeout") ?? 60));
}

function setupLink(run: Run): Promise<string> {
  const body = JSON.stringify({ local: true, language: "en" });
  return new Promise((done, reject) => {
    const req = request({ socketPath: join(home(run), "gateway.sock"), path: "/setup/link", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, async (res) => {
      let text = "";
      for await (const chunk of res) text += String(chunk);
      if (res.statusCode !== 200) reject(new Error(`setup link: ${res.statusCode} ${text}`));
      else done((JSON.parse(text) as { result: { url: string } }).result.url);
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** A shell of the run's own: the environment goes into a file of the run, and stdout names only the file. */
function shellEnv(run: Run): void {
  const env = environment(run);
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const unset = Object.keys(process.env).filter((key) => !(key in env) && /^[A-Za-z_]\w*$/.test(key));
  const lines = [...unset.map((key) => `unset ${key}`), ...Object.entries(env).filter(([key]) => process.env[key] !== env[key]).map(([key, value]) => `export ${key}=${quote(value ?? "")}`)];
  const file = join(run.dir, "env.sh");
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  console.log(`. ${quote(file)}`);
}

/** The run's secrets: the values Pots itself counts as secrets in its home's secrets folder, and the --env values. */
function secretValues(run: Run): string[] {
  const dir = join(home(run), "secrets");
  const files = (existsSync(dir) ? readdirSync(dir) : []).map((name) => join(dir, name)).filter((file) => statSync(file).isFile());
  const texts = [...files.map((file) => readFileSync(file, "utf8")), Object.entries(run.env).map(([key, value]) => `${key}=${value}`).join("\n")];
  return texts.flatMap(secretsOfText);
}

/**
 * Each way a value may be written in a file: as it is, in a JSON string (also with \u escapes, or in a JSON string in
 * another), URL-encoded.
 */
function written(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = json.replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return [value, json, ascii, JSON.stringify(json).slice(1, -1), encodeURIComponent(value)];
}

function replaceBytes(data: Buffer, form: Buffer, mask: Buffer): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  for (let found = data.indexOf(form); found >= 0; found = data.indexOf(form, at)) {
    parts.push(data.subarray(at, found), mask);
    at = found + form.length;
  }
  return parts.length ? Buffer.concat([...parts, data.subarray(at)]) : data;
}

function redactDatabase(file: string, forms: string[]): void {
  const db = new DatabaseSync(file);
  const name = (text: string) => `"${text.replaceAll('"', '""')}"`;
  try {
    // A secret inside a JSON string becomes [secret] and the JSON stays JSON; one that is not must go all the same.
    db.exec("PRAGMA ignore_check_constraints = ON");
    for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as { name: string }[]) {
      for (const { name: column } of db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]) {
        for (const form of forms) {
          try {
            db.prepare(`UPDATE ${name(table)} SET ${name(column)} = replace(${name(column)}, ?, ?) WHERE instr(${name(column)}, ?) > 0`).run(form, MASK, form);
          } catch {
            // A column that cannot hold the text (STRICT): the look at the end says what is left.
          }
        }
      }
    }
    // Without it, the old values stay in the file's free pages.
    db.exec("VACUUM");
  } finally {
    db.close();
  }
}

/** Every form of the run's secrets out of every evidence file, so the folder can be shared; fails when one is left. */
function redact(run: Run): void {
  const forms = [...new Set(secretValues(run).flatMap(written))].sort((a, b) => b.length - a.length);
  const bytes = forms.map((form) => Buffer.from(form));
  const has = (file: string) => {
    const data = readFileSync(file);
    return bytes.some((form) => data.includes(form));
  };
  const left: string[] = [];
  for (const name of readdirSync(run.evidence, { recursive: true, encoding: "utf8" })) {
    const file = join(run.evidence, name);
    // Not through a link: it may point out of the evidence.
    if (!lstatSync(file).isFile() || !has(file)) continue;
    if (readFileSync(file).subarray(0, 16).toString("latin1") === "SQLite format 3\0") redactDatabase(file, forms);
    else writeFileSync(file, bytes.reduce<Buffer>((data, form) => replaceBytes(data, form, Buffer.from(MASK)), readFileSync(file)));
    if (has(file)) left.push(file);
    else console.log(`took the run's secrets out of ${name}`);
  }
  if (left.length) fail(`a secret of the run is still in ${left.join(", ")}: delete it before you share the evidence`);
}

/**
 * Every step runs, also after one fails: the run's processes stop first (nothing posts, writes evidence or holds the
 * lock after that), then what it made on platforms and the desktop goes, the evidence is copied and its secrets taken
 * out, and the run folder goes. A failed step is said at the end, kept in cleanup-failed.txt, and down exits 1.
 */
async function down(run: Run, flags: Flags): Promise<void> {
  const failed: string[] = [];
  const step = async (what: string, action: () => unknown): Promise<void> => {
    try {
      await action();
    } catch (error) {
      failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const lease = existsSync(locked(run)) ? Number(readFileSync(locked(run), "utf8")) : undefined;
  const own = [run.gateway?.pid, run.model?.pid, run.lock, lease];
  await step("stop the gateway", () => stop([run.gateway?.pid].filter((pid) => ours(pid, run)), run));
  await step("stop the run's processes", async () => {
    // The model, the lease and flock (so the lock is free), what the bot's commands left running, and all they start.
    const left = new Map<string, number>();
    for (const [pid, line] of await sweep(run)) if (!own.includes(pid)) left.set(line, (left.get(line) ?? 0) + 1);
    const shown = [...left].map(([line, times]) => (times > 1 ? `${line} (${times} times: it came back as it was stopped)` : line));
    if (shown.length) console.log(`stopped what the run left running:\n${shown.join("\n")}`);
  });
  if (run.slack && !flags.has("keep-slack")) await step("delete the Slack app", async () => (await import("./slack.ts")).deleteApp(run));
  if (run.telegram) await step("delete the bot's Telegram posts", async () => (await import("./telegram.ts")).cleanup(run));
  if (run.windows.length) await step("close the desktop windows", async () => (await import("./screen.ts")).closeWindows(run));
  await step("copy bot.sqlite", () => {
    const db = join(botDir(run), "bot.sqlite");
    if (!existsSync(db)) return;
    const copy = new DatabaseSync(db, { readOnly: true });
    rmSync(join(run.evidence, "bot.sqlite"), { force: true });
    copy.exec(`VACUUM INTO '${join(run.evidence, "bot.sqlite").replace(/'/g, "''")}'`);
    copy.close();
  });
  await step("copy the platform file", () => {
    const platformFile = join(run.dir, "platform", "platform.jsonl");
    if (existsSync(platformFile)) copyFileSync(platformFile, join(run.evidence, "platform.jsonl"));
  });
  await step("take the secrets out of the evidence", () => redact(run));
  await step("stop the run's processes", () => sweep(run));
  await step("delete the run folder", () => rmSync(run.dir, { recursive: true, force: true }));
  const report = join(run.evidence, "cleanup-failed.txt");
  rmSync(report, { force: true });
  if (failed.length) writeFileSync(report, `${failed.join("\n")}\n`);
  console.log(`down. evidence kept in ${run.evidence}:\n${readdirSync(run.evidence, { recursive: true }).join("\n")}`);
  if (failed.length) {
    console.error(`verify: down did all it could, but these steps failed (also in ${report}):\n${failed.join("\n")}`);
    process.exitCode = 1;
  }
}

function list(): void {
  const runs = join(ROOT, "runs");
  for (const id of existsSync(runs) ? readdirSync(runs) : []) {
    if (!existsSync(join(runs, id, "state.json"))) continue;
    const run = load(id);
    console.log(`${id}\t${run.commit.slice(0, 12)}\tgateway ${ours(run.gateway?.pid, run) ? "up" : "down"}\t${run.evidence}`);
  }
}

// ---------------------------------------------------------------- helpers

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 120_000 }).trim();
}

function heavy(cwd: string, command: string, args: string[]): void {
  const [file, all] = LOCK ? ["flock", [LOCK, command, ...args]] : [command, args];
  execFileSync(file, all, { cwd, stdio: "inherit", timeout: 3_600_000 });
}

const HELP = `verify-pots: a real, isolated Pots, used as a person would. Evidence goes to ${EVIDENCE}/<id>/.

  checkout <commit> [--deps-from <checkout>]   a worktree of <commit> with its packages; prints its path
  up <id> [--repo <checkout>] [--script <model.ts>] [--no-bot] [--look] [--idle <s>] [--driver <pid>]
          [--bot-json '<json merged into bot.json>'] [--env KEY=VALUE]...
                                              start a fake model and a gateway (one bot, "coworker", on the test channel)
  doctor <id>                                 is this run worth driving? exit 1 if not
  gateway <id> stop|start [--driver <pid>]|kill [--at <unix ms>]
                                              stop (SIGTERM), start again on the same home, or kill (SIGKILL, a crash),
                                              with --at at that millisecond
  env <id>                                    a shell of the run: eval "$(node verify.ts env <id>)", then
                                              node <checkout>/src/cli/pots.ts ... (pots chat, init in tmux)
  say <id> <place> <person> <text> [--thread <id>] [--file <path>]...
                                              a person writes on the test channel
  platform <id> [count] [--save <name>]       the test platform: what people and the bot posted
  pots <id> <args...>                         the checkout's own pots command on this run's home
  db <id> "<SELECT ...>" [--save <name>]      read the bot's bot.sqlite
  wait <id> --sql "<SELECT ...>" [--count n] | --log <message> [--count n] [--timeout s]
  setup-link <id>                             a setup page link (the web installer's page), local scope
  browser <id> <journey.ts> [--engines chrome,firefox,webkit] [--width px] [--height px]
                                              run a Playwright journey in each engine, with video, screenshots, POSTs
  slack <id> app-create|dm <text>|history [--save <name>]|cleanup|app-delete
                                              a throwaway Slack app for this run's bot, and a person in its DM
  telegram <id> connect [--chat <chat ID>]|cleanup
                                              the Telegram test bot for this run's bot, in its test group only; cleanup
                                              (and down) deletes what it posted
  screen <id> open <http(s) url>|shot <name> [--window <id>]|close
                                              the shared desktop's signed-in Chrome (DISPLAY=:0): own windows only
  down <id> [--keep-slack]                    stop all the run's processes, delete the platform objects and the home,
                                              keep the evidence
  list                                        runs on this computer
`;

// ---------------------------------------------------------------- main

const [command, ...rest] = process.argv.slice(2);
const flags = new Flags(rest);
const [id, ...args] = flags.positional;
/** The run a command works on; the command drives it until it ends. */
const driven = () => {
  const run = load(id);
  drive(run);
  return run;
};
try {
  switch (command) {
    case "lease":
      await lease(id!, Number(flags.one("waiter") ?? 0));
      break;
    case "serve-model":
      await serveModel(load(id), flags.one("script"));
      break;
    case "checkout":
      await checkout(id, flags.one("deps-from"));
      break;
    case "up":
      await up(id, flags);
      break;
    case "doctor":
      await doctor(driven());
      break;
    case "gateway": {
      const run = driven();
      if (args[0] === "start") {
        await acquire(run, flags);
        if (!ours(run.model?.pid, run)) await startModel(run);
        await startGateway(run);
      } else if (args[0] === "stop") await stop([run.gateway?.pid].filter((pid) => ours(pid, run)), run);
      else if (args[0] === "kill") {
        // --at: at that moment (Unix ms), to the millisecond, as a power cut at the worst time.
        const at = Number(flags.one("at") ?? 0);
        if (at - Date.now() > 50) await new Promise((done) => setTimeout(done, at - Date.now() - 50));
        while (Date.now() < at);
        if (ours(run.gateway?.pid, run)) process.kill(run.gateway!.pid, "SIGKILL");
        await waitUntil("the gateway to die", () => !ours(run.gateway?.pid, run), 30);
      } else fail("gateway <id> stop|start|kill");
      appendFileSync(gatewayLog(run), `${JSON.stringify({ time: new Date().toISOString(), message: `verify: gateway ${args[0]}` })}\n`);
      break;
    }
    case "env":
      shellEnv(driven());
      break;
    case "say":
      say(driven(), args, flags);
      break;
    case "platform":
      platform(driven(), args[0], flags);
      break;
    case "pots":
      // Everything after the run ID, as it is (the ID may be "pots" too).
      potsCommand(driven(), process.argv.slice(process.argv.indexOf(id!, 3) + 1));
      break;
    case "db":
      query(driven(), args[0], flags);
      break;
    case "wait":
      await wait(driven(), flags);
      break;
    case "setup-link":
      console.log(await setupLink(driven()));
      break;
    case "browser": {
      const run = driven();
      await (await import("./browser.ts")).browse(run, args[0], flags, () => setupLink(run));
      break;
    }
    case "slack":
      await (await import("./slack.ts")).slack(driven(), args, flags);
      break;
    case "telegram":
      await (await import("./telegram.ts")).telegram(driven(), args, flags);
      break;
    case "screen":
      await (await import("./screen.ts")).screen(driven(), args, flags);
      break;
    case "down":
      await down(driven(), flags);
      break;
    case "list":
      list();
      break;
    default:
      console.log(HELP);
      if (command && command !== "help") process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  console.error(`verify: ${error.message}`);
  process.exit(2);
}
