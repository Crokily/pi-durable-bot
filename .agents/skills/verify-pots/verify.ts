#!/usr/bin/env node
// verify-pots: start a real, isolated Pots from any checkout, use it as a person would, keep the evidence.
// Usage: node .agents/skills/verify-pots/verify.ts help
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { botDir, environment, leaseFile, touchLease, EVIDENCE, fail, Flags, gatewayLog, home, keep, load, LOCK, REPO, ROOT, type Run, runFile, save } from "./lib.ts";

/** True when pid runs and is a process of this run (its POTS_HOME, or for the lock holder its marker). */
function ours(pid: number | undefined, run: Run, marker = `POTS_HOME=${home(run)}`): pid is number {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return environ.includes(marker) || cmdline.includes(marker);
  } catch {
    // No /proc (macOS): trust the pid we recorded.
    return true;
  }
}

/** The run this command drives, if any. */
let driving: Run | undefined;

async function waitUntil(what: string, check: () => boolean, seconds: number): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > end) fail(`timed out after ${seconds}s waiting for ${what}`);
    // A command that waits is driving its run.
    if (driving) touchLease(driving);
    await new Promise((done) => setTimeout(done, 200));
  }
}

function logLines(run: Run, from = 0): Record<string, unknown>[] {
  if (!existsSync(gatewayLog(run))) return [];
  return readFileSync(gatewayLog(run), "utf8")
    .slice(from)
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
      if (!ours(child.pid, run)) fail(`the gateway exited while starting (see ${gatewayLog(run)})`);
      return lines.some((line) => line.message === "started") && (!run.bot || lines.some((line) => line.message === "bot started"));
    },
    60,
  );
}

/** group: the whole process group the pid leads, as the lock holder and its sleep. */
async function stopProcess(pid: number | undefined, run: Run, signal: NodeJS.Signals, marker?: string, group = false): Promise<void> {
  if (!ours(pid, run, marker)) return;
  process.kill(group ? -pid : pid, signal);
  await waitUntil(`pid ${pid} to exit`, () => !ours(pid, run, marker), 30);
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
  if (!id || !/^[\w.-]+$/.test(id)) fail("up <id>: letters, digits, '.', '_' and '-'");
  if (existsSync(runFile(id))) fail(`run ${id} exists: doctor it, or down it first`);
  const repo = resolve(flags.one("repo") ?? REPO);
  const dir = join(ROOT, "runs", id);
  const evidence = join(EVIDENCE, id);
  for (const sub of ["home", "pi", "user", "platform", "bin", "runtime"]) mkdirSync(join(dir, sub), { recursive: true });
  mkdirSync(evidence, { recursive: true });
  for (const name of ["xdg-open", "open"]) writeFileSync(join(dir, "bin", name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = Object.fromEntries(flags.all("env").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  const driver = Number(flags.one("driver") ?? process.env.POTS_VERIFY_DRIVER ?? 0) || undefined;
  const idle = Number(flags.one("idle") ?? 300);
  const run: Run = { id, repo, commit: git(repo, "rev-parse", "HEAD"), dir, evidence, bot: !flags.has("no-bot"), env, idle, ...(driver ? { driver } : {}), windows: [] };
  save(run);
  writeFileSync(join(evidence, "run.json"), JSON.stringify({ id, repo, commit: run.commit, started: new Date().toISOString(), flags: flags.raw }, null, 2));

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

const lockMarker = (run: Run) => `pots-verify-lock=${run.id}`;

/**
 * Take the shared lock for this run, if the computer has one and the run does not hold it now. The lease process that
 * holds it lets go, and stops the gateway and the model, as soon as the run is not driven: no verify.ts command on it
 * for run.idle seconds, or its driver process (--driver) ended. gateway start takes it again.
 */
async function acquire(run: Run, flags: Flags): Promise<void> {
  if (!LOCK || (ours(run.lock, run, lockMarker(run)) && existsSync(join(run.dir, "locked")))) return;
  rmSync(join(run.dir, "locked"), { force: true });
  const wait = flags.one("lock-timeout") ?? "3600";
  const holder = spawn("flock", ["-o", "-w", wait, LOCK, process.execPath, fileURLToPath(import.meta.url), "lease", run.id, lockMarker(run)], { detached: true, stdio: "ignore" });
  holder.unref();
  run.lock = holder.pid!;
  save(run);
  console.error(`waiting for ${LOCK} ...`);
  await waitUntil(`the lock ${LOCK}`, () => existsSync(join(run.dir, "locked")), Number(wait));
}

/** The lease: runs while flock holds the lock for it, and ends (so flock lets go) when the run is no longer driven. */
async function lease(run: Run): Promise<void> {
  touchLease(run);
  writeFileSync(join(run.dir, "locked"), String(process.pid));
  const stop = (why: string) => {
    for (const pid of [run.gateway?.pid, run.model?.pid]) if (ours(pid, run)) process.kill(pid, "SIGTERM");
    rmSync(join(run.dir, "locked"), { force: true });
    if (existsSync(run.evidence)) appendFileSync(gatewayLog(run), `${JSON.stringify({ time: new Date().toISOString(), message: `verify: lock released, gateway and model stopped: ${why}` })}\n`);
    process.exit(0);
  };
  process.on("SIGTERM", () => process.exit(0));
  for (;;) {
    await new Promise((done) => setTimeout(done, 2_000));
    if (!existsSync(runFile(run.id))) process.exit(0);
    const fresh = load(run.id);
    Object.assign(run, { gateway: fresh.gateway, model: fresh.model });
    const idle = (Date.now() - statSync(leaseFile(run)).mtimeMs) / 1000;
    if (idle > run.idle) stop(`no verify.ts command for ${Math.round(idle)} s`);
    if (run.driver && !alive(run.driver)) stop(`its driver, process ${run.driver}, ended`);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startModel(run: Run, script: string | undefined = run.model?.script): Promise<void> {
  rmSync(join(run.dir, "model.url"), { force: true });
  const out = openSync(join(run.evidence, "model.log"), "a");
  const model = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve-model", run.id, ...(script ? ["--script", resolve(script)] : [])], { env: environment(run), detached: true, stdio: ["ignore", out, out] });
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

async function serveModel(id: string | undefined): Promise<void> {
  const run = load(id);
  const support = (await import(pathToFileURL(join(REPO, "test/support/fake-model.ts")).href)) as typeof import("../../../test/support/fake-model.ts");
  const custom = process.argv.includes("--script") ? process.argv[process.argv.indexOf("--script") + 1] : undefined;
  const script = custom ? ((await import(pathToFileURL(resolve(custom)).href)) as { default: Parameters<typeof support.startFakeModel>[0] }).default : support.coworker;
  const log = join(run.evidence, "model.jsonl");
  const model = await support.startFakeModel(async (req) => {
    const reply = await script!(req);
    const kind = support.isChild(req) ? "child" : support.isPing(req) ? "ping" : "agent";
    appendFileSync(log, `${JSON.stringify({ at: new Date(req.at).toISOString(), kind, last: support.lastUser(req).slice(0, 4000), reply })}\n`);
    return reply;
  });
  writeFileSync(join(run.dir, "model.url"), model.url);
}

async function doctor(run: Run): Promise<void> {
  const checks: [string, boolean, string][] = [];
  const head = git(run.repo, "rev-parse", "HEAD");
  checks.push(["checkout", head === run.commit, `${run.repo} at ${head.slice(0, 12)}${head === run.commit ? "" : ` (the run started at ${run.commit.slice(0, 12)})`}`]);
  checks.push(["isolated home", home(run) !== join(process.env.HOME ?? "", ".pots"), home(run)]);
  const held = !LOCK || (ours(run.lock, run, lockMarker(run)) && existsSync(join(run.dir, "locked")));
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

function potsCommand(run: Run, args: string[], inherit = true): { ok: boolean; out: string } {
  // launchd, systemd and Task Scheduler know one Pots service per user: the person's own.
  if (args[0] === "service") fail("pots service acts on the person's own service, not on this run's gateway: use gateway <id> stop|start");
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
  const files = flags.all("file").map((file) => {
    const name = file.split("/").pop()!;
    copyFileSync(file, join(run.dir, "platform", name));
    return { name, url: name };
  });
  const record = { id: `m-${randomUUID()}`, at: Date.now(), place, person, type: "message", text, ...(flags.one("thread") ? { thread: flags.one("thread") } : {}), ...(files.length ? { files } : {}) };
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

async function down(run: Run, flags: Flags): Promise<void> {
  if (run.slack && !flags.has("keep-slack")) await (await import("./slack.ts")).deleteApp(run);
  if (run.windows.length) (await import("./screen.ts")).closeWindows(run);
  await stopProcess(run.gateway?.pid, run, "SIGTERM").catch(() => stopProcess(run.gateway?.pid, run, "SIGKILL"));
  await stopProcess(run.model?.pid, run, "SIGTERM");
  // What the bot's commands still run (src/agent/scopes.ts).
  if (process.platform === "linux") {
    const hash = (await import("node:crypto")).createHash("sha256").update(resolve(home(run))).digest("hex").slice(0, 8);
    try {
      execFileSync("systemctl", ["--user", "stop", `app-pots-${hash}.slice`], { stdio: "ignore", timeout: 10_000 });
    } catch {
      // no user manager, or nothing ran
    }
  }
  const db = join(botDir(run), "bot.sqlite");
  if (existsSync(db)) {
    const copy = new DatabaseSync(db, { readOnly: true });
    rmSync(join(run.evidence, "bot.sqlite"), { force: true });
    copy.exec(`VACUUM INTO '${join(run.evidence, "bot.sqlite").replace(/'/g, "''")}'`);
    copy.close();
  }
  const platformFile = join(run.dir, "platform", "platform.jsonl");
  if (existsSync(platformFile)) copyFileSync(platformFile, join(run.evidence, "platform.jsonl"));
  await stopProcess(run.lock, run, "SIGTERM", lockMarker(run), true);
  rmSync(run.dir, { recursive: true, force: true });
  console.log(`down. evidence kept in ${run.evidence}:\n${readdirSync(run.evidence, { recursive: true }).join("\n")}`);
}

function list(): void {
  const runs = join(ROOT, "runs");
  for (const id of existsSync(runs) ? readdirSync(runs) : []) {
    if (!existsSync(runFile(id))) continue;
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
  gateway <id> stop|start|kill [--at <unix ms>]
                                              stop (SIGTERM), start again on the same home, or kill (SIGKILL, a crash),
                                              with --at at that millisecond
  env <id>                                    the run's environment for a shell: eval "$(node verify.ts env <id>)", then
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
  screen <id> open <url>|shot <name>|close    the shared desktop's signed-in Chrome (DISPLAY=:0): own windows only
  down <id> [--keep-slack]                    stop all, delete the platform objects and the home, keep the evidence
  list                                        runs on this computer
`;

// ---------------------------------------------------------------- main

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const flags = new Flags(rest);
  const [id, ...args] = flags.positional;
  if (id && command !== "up" && command !== "lease" && existsSync(runFile(id))) {
    driving = load(id);
    touchLease(driving);
  }
  switch (command) {
    case "lease":
      await lease(load(id));
      break;
    case "checkout":
      await checkout(id, flags.one("deps-from"));
      break;
    case "up":
      await up(id, flags);
      break;
    case "serve-model":
      await serveModel(id);
      break;
    case "doctor":
      await doctor(load(id));
      break;
    case "gateway": {
      const run = load(id);
      if (args[0] === "start") {
        await acquire(run, flags);
        if (!ours(run.model?.pid, run)) await startModel(run);
        await startGateway(run);
      }
      else if (args[0] === "stop") await stopProcess(run.gateway?.pid, run, "SIGTERM");
      else if (args[0] === "kill") {
        // --at: at that moment (Unix ms), to the millisecond, as a power cut at the worst time.
        const at = Number(flags.one("at") ?? 0);
        if (at - Date.now() > 50) await new Promise((done) => setTimeout(done, at - Date.now() - 50));
        while (Date.now() < at);
        await stopProcess(run.gateway?.pid, run, "SIGKILL");
      }
      else fail("gateway <id> stop|start|kill");
      appendFileSync(gatewayLog(run), `${JSON.stringify({ time: new Date().toISOString(), message: `verify: gateway ${args[0]}` })}\n`);
      break;
    }
    case "env": {
      // For a terminal of the run's own: eval "$(node verify.ts env <id>)". Unsets what this shell has that the run must not.
      const env = environment(load(id));
      const unset = Object.keys(process.env).filter((key) => !(key in env));
      console.log([...unset.map((key) => `unset ${key}`), ...Object.entries(env).filter(([key]) => process.env[key] !== env[key]).map(([key, value]) => `export ${key}=${JSON.stringify(value)}`)].join("\n"));
      break;
    }
    case "say":
      say(load(id), args, flags);
      break;
    case "platform":
      platform(load(id), args[0], flags);
      break;
    case "pots":
      potsCommand(load(id), process.argv.slice(process.argv.indexOf(id!) + 1));
      break;
    case "db":
      query(load(id), args[0], flags);
      break;
    case "wait":
      await wait(load(id), flags);
      break;
    case "setup-link":
      console.log(await setupLink(load(id)));
      break;
    case "browser":
      await (await import("./browser.ts")).browse(load(id), args[0], flags, () => setupLink(load(id)));
      break;
    case "slack":
      await (await import("./slack.ts")).slack(load(id), args, flags);
      break;
    case "screen":
      await (await import("./screen.ts")).screen(load(id), args, flags);
      break;
    case "down":
      await down(load(id), flags);
      break;
    case "list":
      list();
      break;
    default:
      console.log(HELP);
      if (command && command !== "help") process.exitCode = 2;
  }
}

