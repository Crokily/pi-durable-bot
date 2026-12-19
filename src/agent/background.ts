import { createWriteStream, type WriteStream } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
/** What is kept in memory before the output goes to a file, and the tail the end gives: pi's bash tool's limits. */
const KEEP_BYTES = 50 * 1024;
const KEEP_LINES = 2_000;
/** Output not yet written to the file past this is dropped, so a disk that is slow cannot fill the gateway's memory. */
const QUEUE_BYTES = 4 * 1024 * 1024;
/** How much of its output so far a moved command's result shows. */
const SHOWN_BYTES = 4 * 1024;
const SHOWN_LINES = 50;
/** How much of the command a record and the texts keep. */
const COMMAND_CHARS = 200;
/** How long a stop waits for a command to end, and for an end that is being kept. */
const CLOSE_WAIT_MS = 5_000;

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
  checkpointWhen: () => false,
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

  constructor(host: BackgroundHost) {
    this.#host = host;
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
      tee: new Tee(this.#host.secrets?.stream(), task, this.#host.breakLog),
      moved: { promise, resolve },
      stopped: false,
    };
    this.#calls.set(task, call);
    this.#host.outputs.set(task, undefined);
    const done = execute(this.#api(call)).then(
      (value): Settlement => ({ value }),
      (error: unknown): Settlement => ({ error }),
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
   * until the move, and gives every chunk of output, masked, to the call until the move and to the file and the tail.
   */
  #env(call: Call, real: ExecutionEnv): ExecutionEnv {
    const exec: ExecutionEnv["exec"] = async (command, options, context) => {
      call.env = real;
      const signal = context.abortSignal;
      const forward = () => call.own.abort();
      signal?.addEventListener("abort", forward, { once: true });
      if (signal?.aborted) call.own.abort();
      call.unforward = () => signal?.removeEventListener("abort", forward);
      call.startedAt ??= Date.now();
      call.ended = false;
      const { spill: _spill, window: _window, onOutput: _onOutput, ...rest } = options ?? {};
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
        // The file Pots wrote, as pi's spill file: the result says where the whole output is.
        const path = call.tee.path;
        if (path === undefined) return result;
        if (result.ok) return { ...result, value: { ...result.value, spillPath: path } };
        result.error.spillPath = path;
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
   * record that cannot be kept leaves the call as it was.
   */
  async #move(call: Call): Promise<void> {
    if (this.#closing || call.context.abortSignal?.aborted || call.ended) return;
    call.phase = "moving";
    let record: CommandRecord;
    try {
      // The whole output so far goes to the file from now on.
      await call.tee.open();
      const handle = await this.#handle(call);
      if (this.#closing || call.context.abortSignal?.aborted || call.ended) {
        call.phase = "foreground";
        return;
      }
      record = {
        task: call.task,
        tool: call.tool,
        command: call.command,
        startedAt: call.startedAt!,
        movedAt: Date.now(),
        places: this.#host.places(),
        ...(call.timeout === undefined ? {} : { timeout: call.timeout }),
        ...(call.tee.path === undefined ? {} : { log: call.tee.path }),
        ...handle,
      };
      await call.api.commit(async (tx) => {
        (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[call.task] = record;
      }, call.context);
    } catch (error) {
      this.#host.log("could not move a command to the background", { task: call.task, error: String(error) });
      if (call.phase === "moving") call.phase = "foreground";
      return;
    }
    call.unforward();
    call.phase = "background";
    call.record = record;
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
      const cut = shown.length < all.length || call.tee.tail.snapshot().droppedBytes > 0;
      lines.push(cut ? `Output so far (last ${shown.length} lines):` : "Output so far:", ...shown);
    }
    if (call.tee.path !== undefined) lines.push(`Its whole output goes to ${call.tee.path}.`);
    if (call.tee.note !== undefined) lines.push(call.tee.note);
    if (stop !== undefined) lines.push(`To stop it: ${stop}`);
    lines.push("If Pots stops or restarts first, the command stops with it.");
    return lines.join("\n");
  }

  /** What a program would get: a moved call is never one of a script, but pi-durable checks the tool's schema. */
  #moveValue(call: Call, record: CommandRecord) {
    return { output: `Moved to the background (background command ${record.task}).`, truncated: false, exitCode: 0, ...(call.tee.path === undefined ? {} : { fullOutputPath: call.tee.path }) };
  }

  /** A moved command ended: keep how, before the main agent is told. */
  async #finish(call: Call, settled: Settlement): Promise<void> {
    call.phase = "ended";
    this.#forget(call);
    if (call.tool === "screen" && !this.screenRuns()) this.#host.screenFree();
    // A command Pots stopped as it stopped: the next start tells it so.
    if (call.stopped) return;
    const tail = call.tee.tail.snapshot();
    const outcome: CommandOutcome = { endedAt: Date.now(), ...ending(settled), tail: tail.text, truncated: tail.droppedBytes > 0, ...(call.tee.note === undefined ? {} : { logNote: call.tee.note }) };
    const kept = (async () => {
      try {
        await this.#host.commit(async (tx) => {
          const record = (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[call.task];
          if (record && record.stoppedByPots === undefined) record.outcome = outcome;
        });
      } catch (error) {
        this.#host.log("could not keep a background command's end", { task: call.task, error: String(error) });
        return;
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
   * The bot stops: no command moves any more; an end that is being kept is waited for; each moved command that still
   * runs is marked stopped by Pots, then stopped, and waited for a while.
   */
  async close(): Promise<void> {
    this.#closing = true;
    for (const call of this.#calls.values()) clearTimeout(call.timer);
    await within(Promise.allSettled(this.#finishing), CLOSE_WAIT_MS);
    const running = [...this.#calls.values()].filter((call) => call.phase === "background");
    if (running.length === 0) return;
    const now = Date.now();
    await this.#host
      .commit(async (tx) => {
        const state = await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID);
        for (const call of running) {
          const record = state.commands[call.task];
          if (record && record.outcome === undefined) record.stoppedByPots = now;
        }
      })
      .catch((error: unknown) => this.#host.log("could not mark the background commands stopped", { error: String(error) }));
    for (const call of running) {
      call.stopped = true;
      call.own.abort();
    }
    await within(Promise.allSettled(running.map((call) => call.done)), CLOSE_WAIT_MS);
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

const within = (promise: Promise<unknown>, ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * A command's output, masked once: to the call while it is in the foreground, to a tail in memory, and to a file. The
 * output stays in memory until it passes pi's limits or the command moves; then a private file gets all of it, and the
 * rest as it comes. Writing the file is best effort: when it fails, the command runs on, and its end says what the file
 * misses.
 */
class Tee {
  readonly tail = new OutputBuffer({ maxBytes: KEEP_BYTES, maxLines: KEEP_LINES, retain: "tail" });
  readonly #mask: MaskedStream | undefined;
  readonly #name: string;
  readonly #broken: (() => boolean) | undefined;
  #held: string[] = [];
  #bytes = 0;
  #lines = 0;
  /** Bytes handed to the file, or held for it. */
  #logged = 0;
  #file: WriteStream | undefined;
  #opening: Promise<void> | undefined;
  #off = false;
  path: string | undefined;
  note: string | undefined;

  constructor(mask: MaskedStream | undefined, name: string, broken?: () => boolean) {
    this.#mask = mask;
    this.#name = name;
    this.#broken = broken;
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
    return rest;
  }

  #take(text: string): void {
    if (text === "") return;
    this.tail.push(text);
    if (this.#off) return;
    if (this.#file === undefined) {
      this.#held.push(text);
      this.#logged += Buffer.byteLength(text);
      this.#bytes += Buffer.byteLength(text);
      for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) this.#lines++;
      if (this.#bytes > KEEP_BYTES || this.#lines >= KEEP_LINES) void this.open();
      return;
    }
    this.#write(text);
  }

  #write(text: string): void {
    const file = this.#file!;
    if (this.#broken?.()) file.destroy(new Error("the test broke it"));
    if (file.destroyed) return;
    if (file.writableLength > QUEUE_BYTES) {
      this.#fail("its output came faster than the disk took it");
      return;
    }
    this.#logged += Buffer.byteLength(text);
    file.write(text);
  }

  /** Make the file, with all the output so far. Never throws. */
  open(): Promise<void> {
    this.#opening ??= (async () => {
      if (this.#off) return;
      try {
        const dir = await mkdtemp(join(tmpdir(), "pots-out-"));
        const path = join(dir, `${this.#name}.log`);
        const file = createWriteStream(path, { flags: "wx", mode: 0o600 });
        // The move names the file: it must be there by then.
        await new Promise<void>((resolve, reject) => {
          file.once("open", () => resolve());
          file.once("error", reject);
        });
        file.on("error", (error) => this.#fail(error.message));
        this.path = path;
        this.#file = file;
        const held = this.#held;
        this.#held = [];
        for (const text of held) file.write(text);
      } catch (error) {
        this.#fail(error instanceof Error ? error.message : String(error));
      }
    })();
    return this.#opening;
  }

  /** The file no longer gets output: said once, with where the gap starts. */
  #fail(reason: string): void {
    if (this.#off) return;
    this.#off = true;
    this.#held = [];
    this.note =
      this.path === undefined
        ? `Pots could not write its whole output to a file (${reason}); the end gives the last of it.`
        : `Its output file is incomplete from byte ${this.#logged}: ${reason}.`;
    this.#file?.destroy();
  }

  /** Wait until the file has what was written. */
  async close(): Promise<void> {
    await this.#opening;
    const file = this.#file;
    if (!file) return;
    if (file.destroyed) {
      // Its error, which says where the file stops, comes before its close.
      if (!file.closed) await new Promise<void>((resolve) => file.once("close", () => resolve()));
      return;
    }
    await new Promise<void>((resolve) => {
      file.once("error", () => resolve());
      file.end(() => resolve());
    });
  }
}
