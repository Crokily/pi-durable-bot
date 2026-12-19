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

// The main agent's own commands, moved to the background so that it can answer people. While a person's message waits
// for the main agent, a bash or screen command it called that has run for 10 s moves: its tool call returns at once, so
// the message reaches the agent at the next step, and the command runs on, its output in a file. Nothing is stopped.
// When it ends, the main agent gets its end as an input of its own ("[command ended]"). The commands that moved and
// have not been told yet are in a document of the main conversation, so their end is told once, also across a crash or
// a stop. pi's own bash tool runs the command, with Pots' environment; only its abort and its output go elsewhere.

/** A person's message has waited this long behind a command before it moves. */
const MOVE_AFTER_MS = Math.round(10_000 * TIME_SCALE);
/** The tail a moved command's end gives: pi's bash tool's limits, past which pi spills the output to a file. */
const KEEP_BYTES = 50 * 1024;
const KEEP_LINES = 2_000;
/** How much of its output so far a moved command's result shows. */
const SHOWN_BYTES = 4 * 1024;
const SHOWN_LINES = 50;
/** How much of the command a record and the texts keep. */
const COMMAND_CHARS = 200;
/** How long a stop waits for a command to end, and for an end that is being kept. */
const CLOSE_WAIT_MS = 5_000;
/** When a move could not be kept, how long before it is tried again. */
const RETRY_MS = Math.round(1_000 * TIME_SCALE);

/** How a moved command ended. */
type CommandOutcome = {
  endedAt: number;
  exitCode?: number;
  /** Its own time limit ended it. */
  timedOut?: true;
  /** Why it could not end with an exit code. */
  error?: string;
  /** The end of its output, masked, within pi's bash limits. */
  tail: string;
  /** Earlier output is not in the tail. */
  truncated: boolean;
  /** What its output file misses. */
  logNote?: string;
};

/** A moved command whose end the main agent has not been told yet. */
export type CommandRecord = {
  /** The tool task of its call: its ID in every text. */
  task: string;
  tool: "bash" | "screen";
  /** The command, masked and cut. */
  command: string;
  startedAt: number;
  movedAt: number;
  /** The places the main agent's run worked on when it moved. */
  places: string[];
  /** Its own time limit, in seconds. */
  timeout?: number;
  /** The file with its whole output. */
  log?: string;
  /** Its systemd scope, seen at the move. */
  unit?: string;
  /** Its shell's process, where there is no scope. */
  pid?: number;
  /** Pots stopped it as it stopped, at this time. */
  stoppedByPots?: number;
  /** It ended: kept before the main agent is told, so a crash in between loses nothing. */
  outcome?: CommandOutcome;
};

export type BackgroundState = { commands: Record<string, CommandRecord> };

export const BackgroundCommandsDoc = defineDoc<BackgroundState>({
  // A new base once no command is left, which drops the earlier changes and the output they held.
  checkpointWhen: (state) => Object.keys(state.commands).length === 0,
  kind: "bot.background-commands",
  version: 1,
  scope: "conversation",
  // Kept when the page turns; not in a memory pass's fork.
  history: "latest",
  fork: "initial",
  initial: () => ({ commands: {} }),
});

/** A moved command that runs now, as the texts describe it. */
export interface RunningCommand {
  task: string;
  tool: "bash" | "screen";
  command: string;
  startedAt: number;
  movedAt: number;
  /** When its last output came. */
  lastOutput?: number;
  log?: string;
}

export interface BackgroundHost {
  secrets?: KnownSecrets;
  scopes?: CommandScopes;
  /** When each running call of bash, screen and codemode last gave output, by tool task: shared with the other calls. */
  outputs: Map<string, number | undefined>;
  /** A commit of the main conversation. */
  commit<T>(change: (tx: Tx) => Promise<T>): Promise<T>;
  /** The places the main agent's run works on now. */
  places(): string[];
  /** A moved command's end is kept: tell the main agent. */
  ended(task: string): void;
  /** The last moved screen command ended. */
  screenFree(): void;
  log: (message: string, data?: Record<string, unknown>) => void;
  /** Crash tests: right after a move's record is kept, before the call returns; right after an end is kept. */
  afterMove?(task: string): void;
  afterOutcome?(task: string): void;
  /** Tests: whether the output file of a command fails now, after it opened. */
  breakLog?(): boolean;
}

type Settlement = { value: ToolExecutionResult | ToolPark } | { error: unknown };

/** One call of bash or screen that may move. */
interface Call {
  task: string;
  tool: "bash" | "screen";
  command: string;
  timeout?: number;
  api: ToolExecutionApi;
  context: Context;
  /** Its command's own abort: the call's until it moves. */
  own: AbortController;
  unforward: () => void;
  /** The environment the command runs in, once it runs. */
  env?: ExecutionEnv;
  startedAt?: number;
  /** The command ended, with its output written. */
  ended: boolean;
  phase: "foreground" | "moving" | "background" | "ended";
  tee: Tee;
  timer?: ReturnType<typeof setTimeout>;
  moving?: Promise<void>;
  moved: { promise: Promise<ToolExecutionResult>; resolve: (result: ToolExecutionResult) => void };
  done?: Promise<Settlement>;
  /** How the bash tool's run ended, once it did. */
  settled?: Settlement;
  record?: CommandRecord;
  lastOutput?: number;
  /** Pots stopped it as it stopped. */
  stopped: boolean;
}

/** The covered calls of the main agent, their moves, their ends, and the stop. */
export class BackgroundCommands {
  readonly #host: BackgroundHost;
  readonly #calls = new Map<string, Call>();
  readonly #finishing = new Set<Promise<void>>();
  #waiting = false;
  #closing = false;
  /** Settles when the bot stops: an end that waits to be kept again is tried once more at once. */
  readonly #stopping: Promise<void>;
  #stop!: () => void;

  constructor(host: BackgroundHost) {
    this.#host = host;
    this.#stopping = new Promise((resolve) => (this.#stop = resolve));
  }

  /** Whether a person's message waits for the main agent now. */
  setWaiting(waiting: boolean): void {
    if (waiting === this.#waiting) return;
    this.#waiting = waiting;
    for (const call of this.#calls.values()) this.#check(call);
  }

  /** The moved commands that run now, oldest first. */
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

  /** Whether a moved screen command runs: the main agent keeps the screen until it ends. */
  screenRuns(): boolean {
    return [...this.#calls.values()].some((call) => call.tool === "screen" && call.phase === "background");
  }

  /**
   * Run a model-issued bash or screen call of the main agent: `execute` runs the tool with an api whose environment
   * Pots watches. Returns the tool's result, or, when the call moved, what the agent reads about the move.
   */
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
      own: new AbortController(),
      unforward: () => {},
      ended: false,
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
    // Ended in the foreground, or while its move was being kept.
    await call.moving;
    if (call.phase === "background") {
      void this.#finish(call, first);
      return promise;
    }
    this.#forget(call);
    if ("error" in first) throw first.error;
    return first.value;
  }

  /** The api the tool runs with: until the move the call's own, then one that keeps what comes for the end. */
  #api(call: Call): ToolExecutionApi {
    const diagnostics: ToolDiagnostic[] = [];
    let env: ExecutionEnv | undefined;
    return new Proxy(call.api, {
      get: (target, property) => {
        const moved = call.phase === "background" || call.phase === "ended";
        switch (property) {
          case "env":
            return target.env === undefined ? undefined : (env ??= this.#env(call, target.env));
          // Pots masks the text, so the environment may not skip any.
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

  /**
   * The environment the command runs in: the call's, whose exec runs with an abort of its own, which follows the call's
   * until the move, and gives every chunk of output, masked, to the call until the move and to the tail. pi's spill
   * stays as it is; Pots learns its file when pi makes it.
   */
  #env(call: Call, real: ExecutionEnv): ExecutionEnv {
    // Each call has an environment of its own: pi's exec makes its spill file through it.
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
      const forward = () => call.own.abort();
      signal?.addEventListener("abort", forward, { once: true });
      if (signal?.aborted) call.own.abort();
      call.unforward = () => signal?.removeEventListener("abort", forward);
      call.startedAt ??= Date.now();
      call.ended = false;
      const { window: _window, onOutput: _onOutput, ...rest } = options ?? {};
      this.#check(call);
      try {
        const result = await real.exec(
          command,
          {
            ...rest,
            // A throw here would kill the command.
            onOutput: (text) => {
              try {
                this.#output(call, call.tee.write(text));
              } catch (error) {
                this.#host.log("could not keep a command's output", { error: String(error) });
              }
            },
          },
          // The call's telemetry and values, without its abort.
          withAbortSignal(call.own.signal, withoutAbortSignal(context)),
        );
        this.#output(call, call.tee.end());
        await call.tee.close();
        return result;
      } finally {
        call.ended = true;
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

  /** Move the call when a person waits and it has run long enough; else wait until it has. */
  #check(call: Call): void {
    clearTimeout(call.timer);
    call.timer = undefined;
    if (!this.#waiting || this.#closing || call.phase !== "foreground" || call.startedAt === undefined || call.ended) return;
    const left = call.startedAt + MOVE_AFTER_MS - Date.now();
    if (left > 0) {
      call.timer = setTimeout(() => this.#check(call), left);
      return;
    }
    call.moving = this.#move(call);
  }

  /**
   * Move a running command to the background. The record is kept first, while the call still owns the command; only
   * then, in one step, the command stops following the call's abort, the call returns, and Pots owns the command. A
   * record that cannot be kept, or a call aborted meanwhile (its command ended with it), leaves no move.
   */
  async #move(call: Call): Promise<void> {
    if (this.#closing || call.context.abortSignal?.aborted || call.ended) return;
    call.phase = "moving";
    let record: CommandRecord;
    try {
      const handle = await this.#handle(call);
      if (this.#closing || call.context.abortSignal?.aborted || call.ended) {
        call.phase = "foreground";
        return;
      }
      const log = call.tee.plan();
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
      call.tee.unplan();
      if (call.phase === "moving") call.phase = "foreground";
      // Tried again a while later, while a person still waits.
      if (!this.#closing && !call.ended) call.timer = setTimeout(() => this.#check(call), RETRY_MS);
      return;
    }
    if (call.context.abortSignal?.aborted || this.#closing) {
      // Its abort reached the command while the record was kept, or the bot stops: nothing moves, and nothing is told.
      // The command stays the call's, so the stop ends it with the call.
      call.tee.unplan();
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

  /** How the command can be stopped: its scope on Linux with a user manager, else its shell's process group. */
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
      // One line longer than the preview: its end.
      if (Buffer.byteLength(shown[0]!) > SHOWN_BYTES) shown[0] = `…${lastBytes(shown[0]!, SHOWN_BYTES)}`;
      const cut = shown.length < all.length || call.tee.tail.snapshot().droppedBytes > 0 || shown[0]!.startsWith("…");
      lines.push(cut ? `Output so far (its end):` : "Output so far:", ...shown);
    }
    if (call.tee.path !== undefined) lines.push(`Its whole output goes to ${call.tee.path}.`);
    if (stop !== undefined) lines.push(`To stop it: ${stop}`);
    lines.push("If Pots stops first, it stops the command.");
    return lines.join("\n");
  }

  /** What a program would get: a moved call is never one of a script, but pi-durable checks the tool's schema. */
  #moveValue(call: Call, record: CommandRecord) {
    return { output: `Moved to the background (background command ${record.task}).`, truncated: false, exitCode: 0, ...(call.tee.path === undefined ? {} : { fullOutputPath: call.tee.path }) };
  }

  /** How a moved command ended, as its record keeps it: masked again, as the tail may join what was masked apart. */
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

  /** A moved command ended: keep how, before the main agent is told. */
  async #finish(call: Call, settled: Settlement): Promise<void> {
    call.phase = "ended";
    this.#forget(call);
    if (call.tool === "screen" && !this.screenRuns()) this.#host.screenFree();
    // A command that runs when Pots stops: the stop keeps how it ended.
    if (call.stopped) return;
    const kept = (async () => {
      // Pots' file, which a move that ended with the command opens just now, has its output and says what it misses.
      await call.tee.close();
      const outcome = this.#outcome(call, settled);
      const log = call.tee.path;
      // Tried again a while later when it fails, until it works; once the bot stops, once more, then the next start says
      // what it knows.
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

  /**
   * The bot stops: no command moves any more, and a move that is being kept is waited for. Each moved command that
   * still runs is stopped and waited for a while; then its record says how it ended: by the stop, or by itself just
   * before. One that still runs after the wait gets neither, and the next start says what Pots knows.
   */
  async close(): Promise<void> {
    this.#closing = true;
    this.#stop();
    for (const call of this.#calls.values()) clearTimeout(call.timer);
    await within(Promise.allSettled([...this.#calls.values()].map((call) => call.moving)), CLOSE_WAIT_MS);
    await within(Promise.allSettled(this.#finishing), CLOSE_WAIT_MS);
    const running = [...this.#calls.values()].filter((call) => call.phase === "background");
    for (const call of running) {
      call.stopped = true;
      call.own.abort();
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
            // An exit code: it ended by itself before the stop reached it.
            if ("value" in settled) record.outcome = this.#outcome(call, settled);
            else record.stoppedByPots = now;
            // pi's spill may have begun after the move.
            const log = call.tee.path;
            if (log === undefined) delete record.log;
            else record.log = log;
          }
        })
        .catch((error: unknown) => this.#host.log("could not keep how the background commands ended", { error: String(error) }));
    await within(Promise.allSettled(this.#finishing), CLOSE_WAIT_MS);
  }
}

/** How a command can be stopped by hand, in the words of a shell on this computer; undefined without a handle. */
export function stopHint(record: Pick<CommandRecord, "unit" | "pid">, platform: NodeJS.Platform = process.platform): string | undefined {
  if (record.unit !== undefined) return `systemctl --user stop ${record.unit}`;
  if (record.pid === undefined) return undefined;
  // Git Bash: the doubled slashes keep MSYS from taking the options for paths.
  if (platform === "win32") return `taskkill //F //T //PID ${record.pid}`;
  // The shell leads a process group of its own (pi-durable starts it detached).
  return `kill -TERM -- -${record.pid}`;
}

/**
 * The process of the shell that runs a call's command, from pi-durable's NodeExecutionEnv, which keeps it in a field its
 * types call private. Each call has an environment of its own, so it holds this command only.
 */
export function commandPid(env: object | undefined): number | undefined {
  const pids = (env as { activeChildPids?: unknown } | undefined)?.activeChildPids;
  if (!(pids instanceof Set)) return undefined;
  const [pid] = pids as Set<unknown>;
  return typeof pid === "number" ? pid : undefined;
}

/** How the bash tool's run ended, as an outcome says it. */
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

/** The last bytes of a text, at most this many, whole characters. */
function lastBytes(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  let start = Math.max(0, buffer.length - bytes);
  // Not inside a UTF-8 character: its continuation bytes are 10xxxxxx.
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

/**
 * A command's output, masked once: to the call while it is in the foreground, and to a tail in memory. Until the
 * command moves, pi's own spill keeps its whole output past pi's limits, as for every command. When it moves before
 * that, Pots writes what it gave so far, and what comes next, to a small file of its own, until pi's spill starts:
 * pi's file has the whole output from the start, with pi's own flow control, so Pots' file then says so and ends.
 * Writing Pots' file is best effort: when it fails, the command runs on, and the texts say what the file misses.
 */
class Tee {
  readonly tail = new OutputBuffer({ maxBytes: KEEP_BYTES, maxLines: KEEP_LINES, retain: "tail" });
  readonly #mask: MaskedStream | undefined;
  /** Masks a whole text again: the tail drops terminal escapes, which may join what was masked apart. */
  readonly #again: (text: string) => string;
  readonly #name: string;
  readonly #broken: (() => boolean) | undefined;
  /** What the command gave so far, while Pots' file is not open yet: at most pi's limits, as pi spills past them. */
  #held: string[] = [];
  #file: WriteStream | undefined;
  #opening: Promise<void> | undefined;
  #off = false;
  /** The command ended: a file made after that ends once it has the output. */
  #ended = false;
  /** pi's spill file, once pi made it: the whole output. */
  spill: string | undefined;
  /** Pots' own file, from the move until pi's spill starts. */
  own: string | undefined;
  note: string | undefined;

  constructor(secrets: KnownSecrets | undefined, name: string, broken?: () => boolean) {
    this.#mask = secrets?.stream();
    this.#again = (text) => (secrets ? secrets.mask(text) : text);
    this.#name = name;
    this.#broken = broken;
  }

  /** The file with the whole output, as far as there is one. */
  get path(): string | undefined {
    return this.spill ?? this.own;
  }

  /** A raw chunk: returns it masked, as far as it can be yet. */
  write(chunk: string): string {
    const text = this.#mask ? this.#mask.write(chunk) : chunk;
    this.#take(text);
    return text;
  }

  /** The command ended: what the mask still held. */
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

  /** pi made its spill file, which has the whole output from the start: Pots' file says so and ends. */
  spilled(path: string): void {
    this.spill ??= path;
    // pi's file has the whole output, whatever Pots' own misses.
    this.note = undefined;
    if (this.#opening === undefined || this.#off) return;
    this.#held.push(`\n[The whole output, from its start, goes on in ${path}.]\n`);
    if (this.#file && !this.#file.destroyed) {
      for (const text of this.#held.splice(0)) this.#file.write(text);
      this.#file.end();
    }
  }

  /**
   * Where the whole output will be once the command moves: pi's spill file when pi has made it, else Pots' own file,
   * which is not made yet.
   */
  plan(): string | undefined {
    if (this.spill === undefined && this.own === undefined) this.own = join(tmpdir(), `pots-out-${randomBytes(6).toString("hex")}`, `${this.#name}.log`);
    return this.path;
  }

  /** The move did not happen: no file of Pots'. */
  unplan(): void {
    if (this.#opening === undefined) this.own = undefined;
  }

  /**
   * The command moved: unless pi's spill has its whole output already, Pots' own file gets what it gave so far and
   * what comes next. It is made after the move, so the move never waits for the disk.
   */
  open(): void {
    if (this.own === undefined || this.#opening !== undefined || this.spill !== undefined) return;
    const path = this.own;
    const dir = dirname(path);
    // All the output so far: below pi's limits, or pi would have spilled it. pi counts raw bytes and the tail decoded
    // text, so bytes that are not UTF-8 can make the tail drop its start before pi spills.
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

  /** Pots' file no longer gets output: said once. pi's spill, when there is one, is not touched. */
  #fail(reason: string): void {
    if (this.#off) return;
    this.#off = true;
    this.#held = [];
    if (this.spill === undefined) this.note = `Its output file ${this.own} is incomplete: ${reason}. The end gives the last of the output.`;
    this.#file?.destroy();
  }

  /** Wait until Pots' file has what was written. */
  async close(): Promise<void> {
    await this.#opening;
    const file = this.#file;
    if (!file || file.closed) return;
    if (file.destroyed) {
      // Its error comes before its close.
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
