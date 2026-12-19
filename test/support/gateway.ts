import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { platformFile, readPlatform } from "../../src/channels/test/index.ts";
import { askGatewayToStop } from "../../src/cli/service.ts";
import type { FakeModel } from "./fake-model.ts";

// A real gateway process (`pots start`) in a home folder of its own, with one bot on a test channel and a fake model.
// Tests act as people on the test platform and look only at what can be seen from outside: the platform file, the
// bot's SQLite log and the requests to the model.

const POTS = fileURLToPath(new URL("../../src/cli/pots.ts", import.meta.url));
export const BOT = "coworker";
export const CHANNEL = "test";
/** The bot's own name on the test platform. */
export const ME = "bot";

export interface BotOptions {
  readonly model: FakeModel;
  /** bot.json "judge". */
  readonly judge?: string;
  readonly settings?: Record<string, unknown>;
  /** More models for children: fake/helper, which thinks, and fake/other, and locked/model, whose provider has no key. */
  readonly moreModels?: boolean;
  /** Also a terminal channel, for `pots chat`. */
  readonly terminal?: boolean;
  /** The test channel's slowPosts: the platform takes this many ms to post a message with this text. */
  readonly slowPosts?: Record<string, number>;
  /**
   * The fake model takes system messages after the start of the conversation, as many providers' models do: a section
   * that changes is then sent at the end, and the leading system message stays as it was.
   */
  readonly laterSystemMessages?: boolean;
  /**
   * The fake models keep a provider's prompt cache entry this many seconds, and are priced so that pi finds a warm of
   * it worth its cost. Without it they have no prompt cache, and nothing is warmed.
   */
  readonly promptCacheSeconds?: number;
  /**
   * pi's model data gives the fake models a long prompt cache entry (5 minutes short, 1 hour long), as Anthropic's have,
   * so the main agent asks for it. Unpriced: nothing is warmed. promptCacheSeconds goes first.
   */
  readonly longPromptCache?: boolean;
  /**
   * pi's model data gives the fake models a price, as a paid provider's have: a failed request may cost money. Without
   * it or promptCacheSeconds they cost nothing, as a local model.
   */
  readonly priced?: boolean;
  /** Changes to the gateway's environment; undefined takes a variable out. */
  readonly env?: Record<string, string | undefined>;
  /**
   * Pots adds the look routine at the bot's first start. Without this, the bot starts as one that had it added
   * already, so no look starts a child in the middle of a test.
   */
  readonly look?: boolean;
}

export interface PlatformRecord {
  readonly id: string;
  readonly type: string;
  readonly at: number;
  readonly place: string;
  readonly person: string;
  readonly text?: string;
  readonly thread?: string;
  /** For an event about a message, such as a pin: that message's ID. */
  readonly message?: string;
  readonly send_id?: string;
  /** url: a path relative to the platform directory. */
  readonly files?: readonly { name?: string; type?: string; url?: string }[];
}

export class TestGateway {
  readonly home: string;
  readonly botDir: string;
  readonly platformDir: string;
  /** Every line the gateway printed, parsed. */
  readonly output: Record<string, unknown>[] = [];
  #process: ChildProcess | undefined;
  #exited: Promise<number | null> = Promise.resolve(null);
  readonly #env: Record<string, string | undefined>;

  constructor(options: BotOptions) {
    this.home = mkdtempSync(join(tmpdir(), "pots-test-"));
    this.#env = options.env ?? {};
    this.botDir = join(this.home, "bots", BOT);
    this.platformDir = join(this.home, "platform");
    mkdirSync(this.botDir, { recursive: true });
    mkdirSync(join(this.home, "pi"), { recursive: true });
    const definition = {
      name: "Coworker",
      model: "fake/coworker",
      thinking: "off",
      judge: options.judge ?? "off",
      channels: [
        { id: CHANNEL, type: "test", dir: this.platformDir, me: ME, ...(options.slowPosts ? { slowPosts: options.slowPosts } : {}) },
        ...(options.terminal ? [{ id: "terminal", type: "terminal" }] : []),
      ],
      settings: { debounceMs: 300, debounceMaxMs: 2_000, ...options.settings },
    };
    writeFileSync(join(this.botDir, "bot.json"), JSON.stringify(definition, null, 2));
    if (!options.look) {
      const db = new DatabaseSync(join(this.botDir, "bot.sqlite"));
      db.exec("CREATE TABLE bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO bot_state VALUES ('look_added', 'test')");
      db.close();
    }
    // Dollars per million tokens: a missed cache entry of the fake model's 100 input tokens costs $100. The short entry
    // (the children's) and the long one (the main agent's) last as long here.
    const cache = options.promptCacheSeconds
      ? { promptCache: { short: options.promptCacheSeconds, long: options.promptCacheSeconds }, cost: { input: 1_000_000, output: 0, cacheRead: 1_000, cacheWrite: 0 } }
      : {
          ...(options.longPromptCache ? { promptCache: { short: 300, long: 3_600 } } : {}),
          ...(options.priced ? { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } : {}),
        };
    // pi's model layer reads its endpoints from here instead of ~/.pi/agent.
    const models = {
      providers: {
        fake: {
          baseUrl: options.model.url,
          api: "openai-completions",
          apiKey: "fake",
          // The session header shows which provider session a request names, as a provider's cache sees it.
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: false,
            sendSessionAffinityHeaders: true,
            sessionAffinityFormat: "openai",
            ...(options.laterSystemMessages ? { supportsMidConvoSystemMessages: true } : {}),
          },
          models: ["coworker", ...(options.moreModels ? ["helper", "other"] : [])].map((id) => ({
            id,
            contextWindow: 128_000,
            input: ["text", "image"],
            ...cache,
            // fake/helper thinks: its requests say the thinking level (reasoning_effort).
            ...(id === "helper" ? { reasoning: true, compat: { supportsReasoningEffort: true } } : {}),
          })),
        },
        // No key: pi knows its model, but it is not signed in.
        ...(options.moreModels ? { locked: { baseUrl: options.model.url, api: "openai-completions", models: [{ id: "model", contextWindow: 128_000 }] } } : {}),
      },
    };
    writeFileSync(join(this.home, "pi", "models.json"), JSON.stringify(models, null, 2));
  }

  /**
   * Start the gateway and wait until the bot runs, or with `until`, until the gateway prints that line. Args: the words
   * after pots, which may put options before start.
   */
  async start(args: readonly string[] = ["start"], options: { until?: string } = {}): Promise<void> {
    if (this.#process) throw new Error("already running");
    const from = this.output.length;
    const env: Record<string, string | undefined> = { ...process.env, POTS_HOME: this.home, PI_CODING_AGENT_DIR: join(this.home, "pi"), NO_COLOR: "1", POTS_TEST_CRASH_FILES: "1", ...this.#env };
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
    const child = spawn(process.execPath, [POTS, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#process = child;
    this.#exited = new Promise((resolve) => child.once("exit", (code) => {
      this.#process = undefined;
      resolve(code);
    }));
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          this.output.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          this.output.push({ message: line });
        }
      }
    });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    await waitFor(
      () => {
        if (!this.#process) throw new Error(`the gateway exited while starting: ${stderr}`);
        const failed = this.output.slice(from).find((line) => line.message === "bot start failed");
        if (failed) throw new Error(`the bot did not start: ${String(failed.error)}`);
        if (options.until !== undefined) return this.output.slice(from).some((line) => line.message === options.until);
        // "started" comes after the bot's start, once the gateway has started all it starts.
        return this.output.slice(from).some((line) => line.message === "bot started") && this.output.slice(from).some((line) => line.message === "started");
      },
      { timeout: 20_000, what: "the bot to start" },
    );
  }

  /** Stop the gateway the normal way: SIGTERM, or on Windows, which has no SIGTERM, the stop request of pots service. */
  async stop(): Promise<void> {
    const child = this.#process;
    if (!child) return;
    if (process.platform !== "win32") child.kill("SIGTERM");
    else if (!(await askGatewayToStop(child.pid!))) throw new Error("the gateway did not take the stop request");
    await this.#exited;
  }

  /** Kill the gateway with no chance to clean up, like a crash or a power cut. */
  async kill(): Promise<void> {
    if (!this.#process) return;
    this.#process.kill("SIGKILL");
    await this.#exited;
  }

  /** Resolves when the gateway process ends by itself. */
  exited(): Promise<number | null> {
    return this.#exited;
  }

  get running(): boolean {
    return this.#process !== undefined;
  }

  /**
   * The slice of this home's systemd scopes, in which each command of the bot runs on Linux with a systemd user manager
   * (src/agent/scopes.ts).
   */
  get slice(): string {
    return `app-pots-${createHash("sha256").update(resolve(this.home)).digest("hex").slice(0, 8)}.slice`;
  }

  async dispose(): Promise<void> {
    // What the bot's commands still run. On Windows they outlive the gateway, as children of Git Bash's launcher, and one
    // in the home can keep it from being removed: taskkill /T ends the gateway with them.
    if (process.platform === "win32" && this.#process?.pid !== undefined) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(this.#process.pid)], { stdio: "ignore", timeout: 10_000 });
      } catch {
        // it had ended
      }
    }
    await this.kill();
    // What the bot's commands still run, as a crash leaves it.
    if (process.platform === "linux") {
      try {
        execFileSync("systemctl", ["--user", "stop", this.slice], { stdio: "ignore", timeout: 10_000 });
      } catch {
        // no user manager, or nothing ran
      }
    }
    rmSync(this.home, { recursive: true, force: true });
  }

  /** Run a pots command against this home, and return what it printed. */
  pots(...args: string[]): string {
    return execFileSync(process.execPath, [POTS, ...args], { env: { ...process.env, POTS_HOME: this.home, NO_COLOR: "1" }, encoding: "utf8" });
  }

  /**
   * Run a pots command against this home, and return what it printed, as pots() does. It does not block, so the fake model
   * in this process keeps answering meanwhile: use it for a check that is polled while the bot works.
   */
  async command(...args: string[]): Promise<string> {
    const result = await this.run(args);
    if (result.status !== 0) throw new Error(`pots ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
    // What it wrote to stderr still shows, as with pots().
    if (result.stderr) process.stderr.write(result.stderr);
    return result.stdout;
  }

  /**
   * Run a pots command, also one that fails, with this standard input, environment and folder. It does not block, so the fake
   * model in this process keeps answering while the command waits for the bot. In a check of waitFor, the command is
   * killed when the wait ends first, and this rejects once it is gone. It rejects too when the command cannot start.
   */
  run(args: readonly string[], options: { input?: string; env?: Record<string, string>; cwd?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const signal = waiting.getStore();
    const child = spawn(process.execPath, [POTS, ...args], {
      env: { ...process.env, POTS_HOME: this.home, NO_COLOR: "1", ...options.env },
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(signal ? { signal } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdin.on("error", () => {}); // a command that ended before it read its input
    child.stdin.end(options.input ?? "");
    return new Promise((resolve, reject) => {
      let failed: Error | undefined;
      child.once("error", (error) => {
        failed = error;
        // A process that never started has nothing to wait for; one that was killed is waited for until it is gone.
        if (child.pid === undefined) reject(error);
      });
      child.once("close", (status) => (failed ? reject(failed) : resolve({ status, stdout, stderr })));
    });
  }

  /** Make the gateway die right after the bot takes its next wake, before the gateway records that. */
  crashAfterNextWake(): void {
    writeFileSync(join(this.botDir, "crash-after-wake"), "");
  }

  /** Make the gateway die right after the platform accepts its next send, before it records the send. */
  crashAfterNextSend(): void {
    writeFileSync(join(this.botDir, "crash-after-send"), "");
  }

  /** Make the gateway die right before the next memory pass forks the main conversation. */
  crashBeforeNextMemoryPass(): void {
    writeFileSync(join(this.botDir, "crash-before-memory-pass"), "");
  }

  /** Make the gateway die right after the note that the model answers again is kept, before the answer is. */
  crashAfterNextModelBack(): void {
    writeFileSync(join(this.botDir, "crash-after-model-back"), "");
  }

  /** Make the gateway die right after the next stop marks a child stopped, before the child's work ends. */
  crashAfterNextChildStop(): void {
    writeFileSync(join(this.botDir, "crash-after-child-stop"), "");
  }

  /** Make the gateway die right before or right after the next child's failure is handed to the main agent. */
  crashAroundNextChildFailure(when: "before" | "after"): void {
    writeFileSync(join(this.botDir, `crash-${when}-child-failure`), "");
  }

  /** Hold each child's reporter after the child answered, before it keeps the answer, until releaseChildKeep. */
  holdChildKeep(): void {
    writeFileSync(join(this.botDir, "hold-child-keep"), "");
  }

  releaseChildKeep(): void {
    rmSync(join(this.botDir, "hold-child-keep"), { force: true });
  }

  // ---- The test platform ----

  /** A person says something. Returns the new message's ID on the platform. */
  say(place: string, person: string, text: string, thread?: string): string {
    return this.#append({ type: "message", place, person, text, ...(thread ? { thread } : {}) });
  }

  /** A person sends a message with files. Returns the new message's ID on the platform. */
  share(place: string, person: string, text: string, files: NonNullable<PlatformRecord["files"]>, thread?: string): string {
    return this.#append({ type: "message", place, person, text, files, ...(thread ? { thread } : {}) });
  }

  /** The platform posts a system message, such as a pin, about a message. Returns the event's ID on the platform. */
  notice(place: string, person: string, text: string, message: string): string {
    return this.#append({ type: "system", place, person, text, message });
  }

  #append(record: Omit<PlatformRecord, "id" | "at">): string {
    const id = `${record.type === "message" ? "m" : "e"}-${randomUUID()}`;
    mkdirSync(this.platformDir, { recursive: true });
    appendFileSync(platformFile(this.platformDir), `${JSON.stringify({ id, at: Date.now(), ...record })}\n`);
    return id;
  }

  records(): PlatformRecord[] {
    return readPlatform(this.platformDir) as PlatformRecord[];
  }

  /** The messages the bot sent on the platform. */
  sent(): PlatformRecord[] {
    return this.records().filter((record) => record.type === "message" && record.person === ME);
  }

  // ---- The bot's log ----

  /** Read-only SQL on the bot's database. */
  query<T>(sql: string, ...params: (string | number)[]): T[] {
    const db = new DatabaseSync(join(this.botDir, "bot.sqlite"), { readOnly: true, timeout: 5_000 });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  }
}

/** The signal of the waitFor whose check runs: run() kills its command when that wait ends. */
const waiting = new AsyncLocalStorage<AbortSignal>();

/**
 * Poll until the check returns true; an async check is awaited before the next poll. A check that throws ends the wait
 * with its error. The time limit holds also while an async check runs: then the pots commands it started are killed, and
 * the wait ends once they are gone.
 */
export async function waitFor(check: () => boolean | Promise<boolean>, options: { timeout?: number; what?: string } = {}): Promise<void> {
  const deadline = Date.now() + (options.timeout ?? 15_000);
  const timedOut = () => new Error(`timed out waiting for ${options.what ?? "a condition"}`);
  for (;;) {
    const controller = new AbortController();
    const checked = Promise.resolve().then(() => waiting.run(controller.signal, check));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), Math.max(0, deadline - Date.now()))));
    let result: boolean | "late";
    try {
      result = await Promise.race([checked, late]);
    } finally {
      clearTimeout(timer);
    }
    if (result === "late") {
      controller.abort();
      await checked.catch(() => {});
      throw timedOut();
    }
    if (result) return;
    if (Date.now() > deadline) throw timedOut();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Wait a fixed time, to show that something does not happen. */
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
