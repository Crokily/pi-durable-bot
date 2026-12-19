import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Context, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import { OutputBuffer } from "@earendil-works/chord/output";
import { defineDoc, ROOT_CONVERSATION_ID, type ToolDiagnostic, type ToolExecutionApi, type ToolExecutionResult, type ToolPark, type Tx } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { KnownSecrets, MaskedStream } from "../core/secrets.ts";
import { TIME_SCALE } from "../core/time.ts";
import { age } from "./children.ts";
import type { CommandScopes } from "./scopes.ts";

const MOVE_AFTER_MS = Math.round(10_000 * TIME_SCALE);
// pi's bash tool spills its output to a file past these limits: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/tools/bash.ts#L115
const PI_SPILL_BYTES = 50 * 1024;
const PI_SPILL_LINES = 2_000;
const SHOWN_BYTES = 4 * 1024;
const SHOWN_LINES = 50;
const COMMAND_CHARS = 200;
const CLOSE_WAIT_MS = 5_000;
const RETRY_MS = Math.round(1_000 * TIME_SCALE);

type CommandOutcome = {
  endedAt: number;
  exitCode?: number;
  timedOut?: true;
  error?: string;
  tail: string;
  truncated: boolean;
  logNote?: string;
};

export type CommandRecord = {
  task: string;
  tool: "bash" | "screen";
  command: string;
  startedAt: number;
  movedAt: number;
  places: string[];
  timeout?: number;
  log?: string;
  unit?: string;
  pid?: number;
  stoppedByPots?: number;
  outcome?: CommandOutcome;
};

export type BackgroundState = { commands: Record<string, CommandRecord> };

export const BackgroundCommandsDoc = defineDoc<BackgroundState>({
  checkpointWhen: (state) => Object.keys(state.commands).length === 0,
  kind: "bot.background-commands",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ commands: {} }),
});

export interface RunningCommand {
  task: string;
  tool: "bash" | "screen";
  command: string;
  startedAt: number;
  movedAt: number;
  lastOutput?: number;
  log?: string;
}

export interface BackgroundHost {
  secrets?: KnownSecrets;
  scopes?: CommandScopes;
  outputs: Map<string, number | undefined>;
  commit<T>(change: (tx: Tx) => Promise<T>): Promise<T>;
  places(): string[];
  ended(task: string): void;
  screenFree(): void;
  log: (message: string, data?: Record<string, unknown>) => void;
  afterMove?(task: string): void;
  afterOutcome?(task: string): void;
  breakLog?(): boolean;
}

type Settlement = { value: ToolExecutionResult | ToolPark } | { error: unknown };

interface Call {
  task: string;
  tool: "bash" | "screen";
  command: string;
  timeout?: number;
  api: ToolExecutionApi;
  context: Context;
  commandAbort: AbortController;
  unforward: () => void;
  env?: ExecutionEnv;
  startedAt?: number;
  commandEnded: boolean;
  phase: "foreground" | "moving" | "background" | "ended";
  tee: Tee;
  timer?: ReturnType<typeof setTimeout>;
  moving?: Promise<void>;
  moved: { promise: Promise<ToolExecutionResult>; resolve: (result: ToolExecutionResult) => void };
  done?: Promise<Settlement>;
  settled?: Settlement;
  record?: CommandRecord;
  lastOutput?: number;
  stopped: boolean;
}

export class BackgroundCommands {
  readonly #host: BackgroundHost;
  readonly #calls = new Map<string, Call>();
  readonly #finishing = new Set<Promise<void>>();
  #waiting = false;
  #closing = false;
  readonly #stopping: Promise<void>;
  #stop!: () => void;

  constructor(host: BackgroundHost) {
    this.#host = host;
    this.#stopping = new Promise((resolve) => (this.#stop = resolve));
  }

  setWaiting(waiting: boolean): void {
    if (waiting === this.#waiting) return;
    this.#waiting = waiting;
    for (const call of this.#calls.values()) this.#check(call);
  }

  running(): RunningCommand[] {
    return [...this.#calls.values()]
      .flatMap((call) =>
        call.phase === "background" && call.record
          ? [
              {
                task: call.task,
                tool: call.tool,
                command: call.command,
                startedAt: call.record.startedAt,
                movedAt: call.record.movedAt,
                ...(call.lastOutput === undefined ? {} : { lastOutput: call.lastOutput }),
                ...(call.tee.path === undefined ? {} : { log: call.tee.path }),
              },
            ]
          : [],
      )
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  screenRuns(): boolean {
    return [...this.#calls.values()].some((call) => call.tool === "screen" && call.phase === "background");
  }

  async run(tool: "bash" | "screen", args: { command?: unknown; timeout?: unknown }, api: ToolExecutionApi, context: Context, execute: (api: ToolExecutionApi) => Promise<ToolExecutionResult | ToolPark>): Promise<ToolExecutionResult | ToolPark> {
    const task = String(api.taskId);
    const command = typeof args.command === "string" ? args.command : "";
    const shown = this.#host.secrets ? this.#host.secrets.mask(command) : command;
    let resolve!: (result: ToolExecutionResult) => void;
    const promise = new Promise<ToolExecutionResult>((done) => (resolve = done));
    const call: Call = {
      task,
      tool,
      command: shown.length > COMMAND_CHARS ? `${shown.slice(0, COMMAND_CHARS - 1)}…` : shown,
      ...(typeof args.timeout === "number" ? { timeout: args.timeout } : {}),
      api,
      context,
      commandAbort: new AbortController(),
      unforward: () => {},
      commandEnded: false,
      phase: "foreground",
      tee: new Tee(this.#host.secrets, task, this.#host.breakLog),
      moved: { promise, resolve },
      stopped: false,
    };
    this.#calls.set(task, call);
    this.#host.outputs.set(task, undefined);
    const done = execute(this.#api(call)).then(
      (value): Settlement => (call.settled = { value }),
      (error: unknown): Settlement => (call.settled = { error }),
    );
    call.done = done;
    const first = await Promise.race([done, promise.then((moved) => ({ moved }))]);
    if ("moved" in first) {
      void done.then((settled) => this.#finish(call, settled));
      return first.moved;
    }
    await call.moving;
    if (call.phase === "background") {
      void this.#finish(call, first);
      return promise;
    }
    this.#forget(call);
    if ("error" in first) throw first.error;
    return first.value;
  }

  #api(call: Call): ToolExecutionApi {
    const diagnostics: ToolDiagnostic[] = [];
    let env: ExecutionEnv | undefined;
    return new Proxy(call.api, {
      get: (target, property) => {
        const moved = call.phase === "background" || call.phase === "ended";
        switch (property) {
          case "env":
            return target.env === undefined ? undefined : (env ??= this.#env(call, target.env));
          // With outputWindow, pi's bash tool lets the environment leave out output outside the tail: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/tools/bash.ts#L116-L117
          case "outputWindow":
            return undefined;
          case "output":
            return (chunk: string | Uint8Array, skipped?: Parameters<ToolExecutionApi["output"]>[1]) => (moved ? undefined : target.output(chunk, skipped));
          case "retainedOutput":
            return () => {
              if (!moved) return target.retainedOutput();
              const tail = call.tee.tail.snapshot();
              return { text: tail.text, truncated: tail.droppedBytes > 0 };
            };
          case "diagnostic":
            return (diagnostic: ToolDiagnostic) => (moved ? diagnostics.push(diagnostic) : target.diagnostic(diagnostic));
          default:
            return Reflect.get(target, property, target);
        }
      },
    });
  }

  #env(call: Call, real: ExecutionEnv): ExecutionEnv {
    // pi's exec makes its spill file with this.createTempFile: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/env/node.ts#L834
    const create = real.createTempFile.bind(real);
    Object.defineProperty(real, "createTempFile", {
      configurable: true,
      writable: true,
      value: async (...args: Parameters<ExecutionEnv["createTempFile"]>) => {
        const made = await create(...args);
        if (made.ok) call.tee.spilled(made.value);
        return made;
      },
    });
    const exec: ExecutionEnv["exec"] = async (command, options, context) => {
      call.env = real;
      const signal = context.abortSignal;
      const forward = () => call.commandAbort.abort();
      signal?.addEventListener("abort", forward, { once: true });
      if (signal?.aborted) call.commandAbort.abort();
      call.unforward = () => signal?.removeEventListener("abort", forward);
      call.startedAt ??= Date.now();
      call.commandEnded = false;
      const { window: _window, onOutput: _onOutput, ...rest } = options ?? {};
      this.#check(call);
      try {
        const result = await real.exec(
          command,
          {
            ...rest,
            // pi's exec kills the command when onOutput throws: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/env/node.ts#L765-L782
            onOutput: (text) => {
              try {
                this.#output(call, call.tee.write(text));
              } catch (error) {
                this.#host.log("could not keep a command's output", { error: String(error) });
              }
            },
          },
          withAbortSignal(call.commandAbort.signal, withoutAbortSignal(context)),
        );
        this.#output(call, call.tee.end());
        await call.tee.close();
        return result;
      } finally {
        call.commandEnded = true;
        clearTimeout(call.timer);
      }
    };
    return new Proxy(real, {
      get: (target, property) => {
        if (property === "exec") return exec;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  #output(call: Call, text: string): void {
    const now = Date.now();
    call.lastOutput = now;
    if (this.#host.outputs.has(call.task)) this.#host.outputs.set(call.task, now);
    if (text !== "" && call.phase !== "background" && call.phase !== "ended") call.api.output(text);
  }

  #check(call: Call): void {
    clearTimeout(call.timer);
    call.timer = undefined;
    if (!this.#waiting || this.#closing || call.phase !== "foreground" || call.startedAt === undefined || call.commandEnded) return;
    const left = call.startedAt + MOVE_AFTER_MS - Date.now();
    if (left > 0) {
      call.timer = setTimeout(() => this.#check(call), left);
      return;
    }
    call.moving = this.#move(call);
  }

  async #move(call: Call): Promise<void> {
    if (this.#closing || call.context.abortSignal?.aborted || call.commandEnded) return;
    call.phase = "moving";
    let record: CommandRecord;
    try {
      const handle = await this.#handle(call);
      if (this.#closing || call.context.abortSignal?.aborted || call.commandEnded) {
        call.phase = "foreground";
        return;
      }
      const log = call.tee.reserveOwnPath();
      record = {
        task: call.task,
        tool: call.tool,
        command: call.command,
        startedAt: call.startedAt!,
        movedAt: Date.now(),
        places: this.#host.places(),
        ...(call.timeout === undefined ? {} : { timeout: call.timeout }),
        ...(log === undefined ? {} : { log }),
        ...handle,
      };
      await call.api.commit(async (tx) => {
        (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[call.task] = record;
      }, call.context);
    } catch (error) {
      this.#host.log("could not move a command to the background", { task: call.task, error: String(error) });
      call.tee.releaseOwnPath();
      if (call.phase === "moving") call.phase = "foreground";
      if (!this.#closing && !call.commandEnded) call.timer = setTimeout(() => this.#check(call), RETRY_MS);
      return;
    }
    if (call.context.abortSignal?.aborted || this.#closing) {
      call.tee.releaseOwnPath();
      call.phase = "foreground";
      await this.#host
        .commit(async (tx) => {
          delete (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[call.task];
        })
        .catch((error: unknown) => this.#host.log("could not take back a move", { task: call.task, error: String(error) }));
      return;
    }
    call.unforward();
    call.phase = "background";
    call.record = record;
    call.tee.open();
    this.#host.afterMove?.(call.task);
    call.moved.resolve({ output: [{ type: "text", text: this.#moveText(call, record, stopHint(record)) }], structuredOutput: this.#moveValue(call, record) });
  }

  async #handle(call: Call): Promise<{ unit?: string; pid?: number }> {
    const env = call.env as (ExecutionEnv & { token?: string; activeChildPids?: ReadonlySet<number> }) | undefined;
    const token = env?.token;
    if (this.#host.scopes && token !== undefined) {
      const unit = await this.#host.scopes.unit(token).catch(() => undefined);
      if (unit) return { unit };
    }
    const pid = commandPid(env);
    return pid === undefined ? {} : { pid };
  }

  #moveText(call: Call, record: CommandRecord, stop: string | undefined): string {
    const lines = [
      `Still running, not finished: a message from a person came for you, so this command moved to the background after ${age(record.movedAt - record.startedAt)}. ` +
        `It was not stopped, and it goes on changing what it changes. Pots gives you its end as "[command ended]" (background command ${record.task}).`,
    ];
    if (call.tool === "screen") lines.push("You keep the screen until it ends.");
    if (record.timeout !== undefined) lines.push(`Its time limit of ${record.timeout} s still holds.`);
    const tail = call.tee.tail.snapshot().text.replace(/\n$/, "");
    if (tail === "") lines.push("No output yet.");
    else {
      const all = tail.split("\n");
      let shown = all.slice(-SHOWN_LINES);
      while (shown.length > 1 && Buffer.byteLength(shown.join("\n")) > SHOWN_BYTES) shown = shown.slice(1);
      if (Buffer.byteLength(shown[0]!) > SHOWN_BYTES) shown[0] = `…${lastBytes(shown[0]!, SHOWN_BYTES)}`;
      const cut = shown.length < all.length || call.tee.tail.snapshot().droppedBytes > 0 || shown[0]!.startsWith("…");
      lines.push(cut ? `Output so far (its end):` : "Output so far:", ...shown);
    }
    if (call.tee.path !== undefined) lines.push(`Its whole output goes to ${call.tee.path}.`);
    if (stop !== undefined) lines.push(`To stop it: ${stop}`);
    lines.push("If Pots stops first, it stops the command.");
    return lines.join("\n");
  }

  // pi-durable checks a tool's structuredOutput against its schema, also for a model's call: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/tool.ts#L1137-L1147
  #moveValue(call: Call, record: CommandRecord) {
    return { output: `Moved to the background (background command ${record.task}).`, truncated: false, exitCode: 0, ...(call.tee.path === undefined ? {} : { fullOutputPath: call.tee.path }) };
  }

  #outcome(call: Call, settled: Settlement): CommandOutcome {
    const mask = (text: string) => (this.#host.secrets ? this.#host.secrets.mask(text) : text);
    const tail = call.tee.tail.snapshot();
    const end = ending(settled);
    return {
      endedAt: Date.now(),
      ...end,
      ...(end.error === undefined ? {} : { error: mask(end.error) }),
      tail: mask(tail.text),
      truncated: tail.droppedBytes > 0,
      ...(call.tee.note === undefined ? {} : { logNote: call.tee.note }),
    };
  }

  async #finish(call: Call, settled: Settlement): Promise<void> {
    call.phase = "ended";
    this.#forget(call);
    if (call.tool === "screen" && !this.screenRuns()) this.#host.screenFree();
    if (call.stopped) return;
    const kept = (async () => {
      await call.tee.close();
      const outcome = this.#outcome(call, settled);
      const log = call.tee.path;
      for (let gap = 1_000 * TIME_SCALE, last = false; ; gap = Math.min(gap * 2, 30_000 * TIME_SCALE)) {
        try {
          await this.#host.commit(async (tx) => {
            const record = (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[call.task];
            if (!record) return;
            record.outcome = outcome;
            if (log === undefined) delete record.log;
            else record.log = log;
          });
          break;
        } catch (error) {
          this.#host.log("could not keep a background command's end", { task: call.task, error: String(error) });
          if (last) return;
          if (!this.#closing) await Promise.race([new Promise((resolve) => setTimeout(resolve, gap)), this.#stopping]);
          last = this.#closing;
        }
      }
      this.#host.afterOutcome?.(call.task);
      if (!this.#closing) this.#host.ended(call.task);
    })();
    this.#finishing.add(kept);
    await kept;
    this.#finishing.delete(kept);
  }

  #forget(call: Call): void {
    clearTimeout(call.timer);
    if (call.phase !== "background") call.phase = "ended";
    this.#calls.delete(call.task);
    this.#host.outputs.delete(call.task);
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#stop();
    for (const call of this.#calls.values()) clearTimeout(call.timer);
    await within(Promise.allSettled([...this.#calls.values()].map((call) => call.moving)), CLOSE_WAIT_MS);
    await within(Promise.allSettled(this.#finishing), CLOSE_WAIT_MS);
    const running = [...this.#calls.values()].filter((call) => call.phase === "background");
    for (const call of running) {
      call.stopped = true;
      call.commandAbort.abort();
    }
    await within(Promise.allSettled(running.map((call) => call.done)), CLOSE_WAIT_MS);
    const now = Date.now();
    if (running.length > 0)
      await this.#host
        .commit(async (tx) => {
          const state = await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID);
          for (const call of running) {
            const record = state.commands[call.task];
            const settled = call.settled;
            if (!record || record.outcome !== undefined || settled === undefined) continue;
            if ("value" in settled) record.outcome = this.#outcome(call, settled);
            else record.stoppedByPots = now;
            const log = call.tee.path;
            if (log === undefined) delete record.log;
            else record.log = log;
          }
        })
        .catch((error: unknown) => this.#host.log("could not keep how the background commands ended", { error: String(error) }));
    await within(Promise.allSettled(this.#finishing), CLOSE_WAIT_MS);
  }
}

export function stopHint(record: Pick<CommandRecord, "unit" | "pid">, platform: NodeJS.Platform = process.platform): string | undefined {
  if (record.unit !== undefined) return `systemctl --user stop ${record.unit}`;
  if (record.pid === undefined) return undefined;
  // MSYS2 passes an argument that starts with "//" on with one "/", not as a converted path: https://github.com/msys2/msys2-runtime/blob/msys2-3.6.1/winsup/cygwin/msys2_path_conv.cc#L446-L456
  if (platform === "win32") return `taskkill //F //T //PID ${record.pid}`;
  // pi-durable starts the shell detached, so it leads its own process group: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/env/node.ts#L859
  return `kill -TERM -- -${record.pid}`;
}

// pi-durable's NodeExecutionEnv keeps the shell's process ID in a private field: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/env/node.ts#L662
export function commandPid(env: object | undefined): number | undefined {
  const pids = (env as { activeChildPids?: unknown } | undefined)?.activeChildPids;
  if (!(pids instanceof Set)) return undefined;
  const [pid] = pids as Set<unknown>;
  return typeof pid === "number" ? pid : undefined;
}

function ending(settled: Settlement): Pick<CommandOutcome, "exitCode" | "timedOut" | "error"> {
  if ("error" in settled) {
    const message = settled.error instanceof Error ? settled.error.message : String(settled.error);
    return /^Command timed out after/.test(message) ? { timedOut: true } : { error: message };
  }
  const value = settled.value as ToolExecutionResult;
  const exitCode = (value.structuredOutput as { exitCode?: unknown } | undefined)?.exitCode;
  if (typeof exitCode === "number") return { exitCode };
  const text = (value.output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return { error: text || "it gave no exit code" };
}

function lastBytes(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  let start = Math.max(0, buffer.length - bytes);
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString();
}

const within = (promise: Promise<unknown>, ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });

class Tee {
  readonly tail = new OutputBuffer({ maxBytes: PI_SPILL_BYTES, maxLines: PI_SPILL_LINES, retain: "tail" });
  readonly #mask: MaskedStream | undefined;
  readonly #again: (text: string) => string;
  readonly #name: string;
  readonly #broken: (() => boolean) | undefined;
  #held: string[] = [];
  #file: WriteStream | undefined;
  #opening: Promise<void> | undefined;
  #off = false;
  #ended = false;
  spill: string | undefined;
  own: string | undefined;
  note: string | undefined;

  constructor(secrets: KnownSecrets | undefined, name: string, broken?: () => boolean) {
    this.#mask = secrets?.stream();
    this.#again = (text) => (secrets ? secrets.mask(text) : text);
    this.#name = name;
    this.#broken = broken;
  }

  get path(): string | undefined {
    return this.spill ?? this.own;
  }

  write(chunk: string): string {
    const text = this.#mask ? this.#mask.write(chunk) : chunk;
    this.#take(text);
    return text;
  }

  end(): string {
    const rest = this.#mask?.flush() ?? "";
    this.#take(rest);
    this.tail.end();
    this.#ended = true;
    return rest;
  }

  #take(text: string): void {
    if (text === "") return;
    this.tail.push(text);
    if (this.#opening === undefined || this.#off || this.spill !== undefined) return;
    if (this.#file === undefined) {
      this.#held.push(text);
      return;
    }
    if (this.#broken?.()) this.#file.destroy(new Error("the test broke it"));
    if (!this.#file.destroyed) this.#file.write(text);
  }

  spilled(path: string): void {
    this.spill ??= path;
    this.note = undefined;
    if (this.#opening === undefined || this.#off) return;
    this.#held.push(`\n[The whole output, from its start, goes on in ${path}.]\n`);
    if (this.#file && !this.#file.destroyed) {
      for (const text of this.#held.splice(0)) this.#file.write(text);
      this.#file.end();
    }
  }

  reserveOwnPath(): string | undefined {
    if (this.spill === undefined && this.own === undefined) this.own = join(tmpdir(), `pots-out-${randomBytes(6).toString("hex")}`, `${this.#name}.log`);
    return this.path;
  }

  releaseOwnPath(): void {
    if (this.#opening === undefined) this.own = undefined;
  }

  open(): void {
    if (this.own === undefined || this.#opening !== undefined || this.spill !== undefined) return;
    const path = this.own;
    const dir = dirname(path);
    // pi counts raw bytes before it spills, not the decoded text: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/env/node.ts#L892-L905
    const sofar = this.tail.snapshot();
    this.#held = [this.#again(sofar.text)];
    if (sofar.droppedBytes > 0) this.note = `Its output file ${path} misses the start of the output.`;
    this.#opening = (async () => {
      try {
        await mkdir(dir, { mode: 0o700 });
        const file = createWriteStream(path, { flags: "wx", mode: 0o600 });
        await new Promise<void>((resolve, reject) => {
          file.once("open", () => resolve());
          file.once("error", reject);
        });
        file.on("error", (error) => this.#fail(error.message));
        this.#file = file;
        for (const text of this.#held.splice(0)) file.write(text);
        if (this.spill !== undefined || this.#ended) file.end();
      } catch (error) {
        this.#fail(error instanceof Error ? error.message : String(error));
      }
    })();
  }

  #fail(reason: string): void {
    if (this.#off) return;
    this.#off = true;
    this.#held = [];
    if (this.spill === undefined) this.note = `Its output file ${this.own} is incomplete: ${reason}. The end gives the last of the output.`;
    this.#file?.destroy();
  }

  async close(): Promise<void> {
    await this.#opening;
    const file = this.#file;
    if (!file || file.closed) return;
    if (file.destroyed) {
      await new Promise<void>((resolve) => file.once("close", () => resolve()));
      return;
    }
    await new Promise<void>((resolve) => {
      file.once("error", () => resolve());
      if (file.writableEnded) file.once("close", () => resolve());
      else file.end(() => resolve());
    });
  }
}
