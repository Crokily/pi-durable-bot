import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { platformFile, readPlatform } from "../../src/channels/test/index.ts";
import { askGatewayToStop } from "../../src/cli/service.ts";
import { VERSION } from "../../src/core/version.ts";
import type { FakeModel } from "./fake-model.ts";
import { WAIT_MS } from "./limits.ts";

const POTS = fileURLToPath(new URL("../../src/cli/pots.ts", import.meta.url));
export const BOT = "coworker";
export const CHANNEL = "test";
export const ME = "bot";

export interface BotOptions {
  readonly model: FakeModel;
  readonly judge?: string;
  readonly settings?: Record<string, unknown>;
  readonly moreModels?: boolean;
  readonly terminal?: boolean;
  readonly slowPosts?: Record<string, number>;
  readonly laterSystemMessages?: boolean;
  readonly promptCacheSeconds?: number;
  readonly longPromptCache?: boolean;
  readonly priced?: boolean;
  readonly maxTokens?: number;
  readonly env?: Record<string, string | undefined>;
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
  readonly message?: string;
  readonly send_id?: string;
  readonly files?: readonly { name?: string; type?: string; url?: string }[];
}

let noUpdate: Promise<string> | undefined;

function registryWithoutUpdate(): Promise<string> {
  noUpdate ??= new Promise((resolve) => {
    const registry = createServer((_request, response) => response.end(JSON.stringify({ version: VERSION })));
    registry.unref();
    registry.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(registry.address() as AddressInfo).port}/`));
  });
  return noUpdate;
}

/**
 * This process's environment with these variables in place of its own. On Windows a name is the same in any letters: vitest
 * writes those of process.env in capitals (https://github.com/vitest-dev/vitest/blob/v5.1.2/packages/vitest/src/node/pool.ts#L127),
 * and of two spellings a new process gets only the first (https://nodejs.org/api/child_process.html#child_processspawncommand-args-options).
 */
export function environmentWith(more: Record<string, string | undefined>, own: NodeJS.ProcessEnv = process.env, platform = process.platform): Record<string, string | undefined> {
  const name = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
  const taken = new Set(Object.keys(more).map(name));
  return Object.fromEntries([...Object.entries(own).filter(([key]) => !taken.has(name(key))), ...Object.entries(more).filter(([, value]) => value !== undefined)]);
}

export class TestGateway {
  readonly home: string;
  readonly botDir: string;
  readonly platformDir: string;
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
    const cache = options.promptCacheSeconds
      ? { promptCache: { short: options.promptCacheSeconds, long: options.promptCacheSeconds }, cost: { input: 1_000_000, output: 0, cacheRead: 1_000, cacheWrite: 0 } }
      : {
          ...(options.longPromptCache ? { promptCache: { short: 300, long: 3_600 } } : {}),
          ...(options.priced ? { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } : {}),
        };
    const models = {
      providers: {
        fake: {
          baseUrl: options.model.url,
          api: "openai-completions",
          apiKey: "fake",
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
            ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
            input: ["text", "image"],
            ...cache,
            ...(id === "helper" ? { reasoning: true, compat: { supportsReasoningEffort: true } } : {}),
          })),
        },
        ...(options.moreModels ? { locked: { baseUrl: options.model.url, api: "openai-completions", models: [{ id: "model", contextWindow: 128_000 }] } } : {}),
      },
    };
    writeFileSync(join(this.home, "pi", "models.json"), JSON.stringify(models, null, 2));
  }

  refreshLoginAtStart(refresh: "slow" | "stuck"): { started: () => boolean; stored: () => string } {
    const auth = join(this.home, "pi", "auth.json");
    const started = join(this.home, "refresh-started");
    const extension = join(this.home, "login.mjs");
    writeFileSync(
      extension,
      `import { writeFileSync } from "node:fs";
export default (pi) => pi.registerProvider({
  id: "demo", name: "Demo",
  auth: { oauth: {
    name: "Demo",
    login: async () => { throw new Error("not used"); },
    toAuth: async () => ({}),
    refresh: async (credential) => {
      writeFileSync(${JSON.stringify(started)}, "");
      await new Promise((done) => ${refresh === "slow" ? "setTimeout(done, 2_000)" : "undefined"});
      return { ...credential, refresh: "new", expires: Date.now() + 3_600_000 };
    },
  } },
  getModels: () => [{ type: "chat", id: "demo", provider: "demo", name: "Demo", api: "demo", baseUrl: "http://127.0.0.1:9", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 1_000 }],
  refreshModels: async () => {},
  stream: () => { throw new Error("not used"); },
  streamSimple: () => { throw new Error("not used"); },
});
`,
    );
    writeFileSync(join(this.home, "settings.json"), JSON.stringify({ extensions: [extension] }));
    writeFileSync(auth, JSON.stringify({ demo: { type: "oauth", access: "old", refresh: "old", expires: 1 } }));
    return { started: () => existsSync(started), stored: () => (JSON.parse(readFileSync(auth, "utf8")) as { demo: { refresh: string } }).demo.refresh };
  }

  async start(args: readonly string[] = ["start"], options: { until?: string } = {}): Promise<void> {
    if (this.#process) throw new Error("already running");
    const from = this.output.length;
    const npm_config_registry = await registryWithoutUpdate();
    const child = spawn(process.execPath, [POTS, ...args], {
      env: environmentWith({ POTS_HOME: this.home, PI_CODING_AGENT_DIR: join(this.home, "pi"), NO_COLOR: "1", POTS_TEST_CRASH_FILES: "1", npm_config_registry, ...this.#env }),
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
        return this.output.slice(from).some((line) => line.message === "bot started") && this.output.slice(from).some((line) => line.message === "started");
      },
      { what: "the bot to start" },
    );
  }

  async stop(): Promise<void> {
    const child = this.#process;
    if (!child) return;
    if (process.platform !== "win32") child.kill("SIGTERM");
    else if (!(await askGatewayToStop(child.pid!))) throw new Error("the gateway did not take the stop request");
    await this.#exited;
  }

  async kill(): Promise<void> {
    if (!this.#process) return;
    this.#process.kill("SIGKILL");
    await this.#exited;
  }

  exited(): Promise<number | null> {
    return this.#exited;
  }

  get running(): boolean {
    return this.#process !== undefined;
  }

  get slice(): string {
    return `app-pots-${createHash("sha256").update(resolve(this.home)).digest("hex").slice(0, 8)}.slice`;
  }

  async dispose(): Promise<void> {
    if (process.platform === "win32" && this.#process?.pid !== undefined) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(this.#process.pid)], { stdio: "ignore", timeout: WAIT_MS });
      } catch {}
    }
    await this.kill();
    if (process.platform === "linux") {
      try {
        execFileSync("systemctl", ["--user", "stop", this.slice], { stdio: "ignore", timeout: WAIT_MS });
      } catch {}
    }
    rmSync(this.home, { recursive: true, force: true });
  }

  pots(...args: string[]): string {
    return execFileSync(process.execPath, [POTS, ...args], { env: { ...process.env, POTS_HOME: this.home, NO_COLOR: "1" }, encoding: "utf8" });
  }

  async command(...args: string[]): Promise<string> {
    const result = await this.run(args);
    if (result.status !== 0) throw new Error(`pots ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
    if (result.stderr) process.stderr.write(result.stderr);
    return result.stdout;
  }

  run(args: readonly string[], options: { input?: string; env?: Record<string, string>; cwd?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const signal = waiting.getStore();
    const child = spawn(process.execPath, [POTS, ...args], {
      env: environmentWith({ POTS_HOME: this.home, NO_COLOR: "1", ...options.env }),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(signal ? { signal } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdin.on("error", () => {}); // A write to a command that has ended fails with EPIPE (https://nodejs.org/api/errors.html#common-system-errors).
    child.stdin.end(options.input ?? "");
    return new Promise((resolve, reject) => {
      let failed: Error | undefined;
      child.once("error", (error) => {
        failed = error;
        if (child.pid === undefined) reject(error);
      });
      child.once("close", (status) => (failed ? reject(failed) : resolve({ status, stdout, stderr })));
    });
  }

  crashAfterNextWake(): void {
    writeFileSync(join(this.botDir, "crash-after-wake"), "");
  }

  crashAfterNextSend(): void {
    writeFileSync(join(this.botDir, "crash-after-send"), "");
  }

  crashBeforeNextMemoryPass(): void {
    writeFileSync(join(this.botDir, "crash-before-memory-pass"), "");
  }

  crashAfterNextModelBack(): void {
    writeFileSync(join(this.botDir, "crash-after-model-back"), "");
  }

  crashAfterNextChildStop(): void {
    writeFileSync(join(this.botDir, "crash-after-child-stop"), "");
  }

  crashAroundNextChildFailure(when: "before" | "after"): void {
    writeFileSync(join(this.botDir, `crash-${when}-child-failure`), "");
  }

  holdChildKeep(): void {
    writeFileSync(join(this.botDir, "hold-child-keep"), "");
  }

  releaseChildKeep(): void {
    rmSync(join(this.botDir, "hold-child-keep"), { force: true });
  }

  say(place: string, person: string, text: string, thread?: string): string {
    return this.#append({ type: "message", place, person, text, ...(thread ? { thread } : {}) });
  }

  share(place: string, person: string, text: string, files: NonNullable<PlatformRecord["files"]>, thread?: string): string {
    return this.#append({ type: "message", place, person, text, files, ...(thread ? { thread } : {}) });
  }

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

  sent(): PlatformRecord[] {
    return this.records().filter((record) => record.type === "message" && record.person === ME);
  }

  query<T>(sql: string, ...params: (string | number)[]): T[] {
    const db = new DatabaseSync(join(this.botDir, "bot.sqlite"), { readOnly: true, timeout: WAIT_MS });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  }
}

const waiting = new AsyncLocalStorage<AbortSignal>();

export async function waitFor(check: () => boolean | Promise<boolean>, options: { timeout?: number; what?: string } = {}): Promise<void> {
  const deadline = Date.now() + (options.timeout ?? WAIT_MS);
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

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
