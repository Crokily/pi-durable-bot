import { Cron, Result } from "effect";
import { formatTime } from "../core/time.ts";
import { SPAN_RETENTION_DAYS } from "./tracing.ts";

// Routines: repeating work on a schedule. A routine wakes the bot with a note, runs a command in the bot's shell, or
// starts a child with a brief; the command and the child decide themselves whether to wake the bot. Their tables are in
// the bot's SQLite file, next to bot_timers.

export const ROUTINES_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_routines (
  name TEXT PRIMARY KEY,
  every_ms INTEGER,
  cron TEXT,
  note TEXT,
  run TEXT,
  child TEXT,
  model TEXT,
  thinking TEXT,
  timeout_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  failing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bot_routine_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  routine TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  result TEXT NOT NULL,
  exit_code INTEGER,
  output TEXT NOT NULL DEFAULT '',
  due_at INTEGER,
  due_times INTEGER
);
CREATE INDEX IF NOT EXISTS bot_routine_runs_routine ON bot_routine_runs (routine, id);
CREATE INDEX IF NOT EXISTS bot_routine_runs_started ON bot_routine_runs (started_at);
`;

/** Columns of bot_routines that came after the table, added to a bot.sqlite from before them. */
export const ROUTINE_ADDED_COLUMNS = [
  ["child", "TEXT"],
  ["model", "TEXT"],
  ["thinking", "TEXT"],
] as const;
/** Columns of bot_routine_runs that came after the table. */
export const RUN_ADDED_COLUMNS = [
  ["due_at", "INTEGER"],
  ["due_times", "INTEGER"],
] as const;

/** A command runs at most this long when its routine gives no timeout. */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** Runs are kept as long as gw_spans. */
export const RUN_DAYS = SPAN_RETENTION_DAYS;
/** A run that starts longer than this after its time is late: its time was missed, and the run makes it up. */
const LATE_MS = 60_000;
/** The times a late run is for are counted up to this many. */
export const MAX_DUE_TIMES = 1_000;
/** What is kept of a command's output: its last lines, at most this many and this many characters. */
const OUTPUT_LINES = 20;
const OUTPUT_CHARS = 4_000;

export interface Routine {
  name: string;
  /** --every, or null for --cron. */
  every_ms: number | null;
  /** --cron, in this computer's time zone. */
  cron: string | null;
  /** --note: what the wake says. Null for the others. */
  note: string | null;
  /** --run: the command. Null for the others. */
  run: string | null;
  /** --child: the brief of the child it starts. Null for the others. */
  child: string | null;
  /** --model: the child's model, "provider/modelId". Null: the main agent's model. */
  model: string | null;
  /** --thinking: the child's thinking level. Null: the default level. */
  thinking: string | null;
  timeout_ms: number;
  /** When it was added or last replaced. --every counts from here. */
  created_at: number;
  /** Its next time. */
  next_at: number;
  /** 1: a failed run woke the bot, and the next failures do not, until a run succeeds. */
  failing: number;
}

/**
 * How a run ended. running: it still runs. exit: the command ended, with exit_code. timeout: Pots stopped it at the
 * timeout. error: the command or the child could not start (output says why). stopped: the gateway stopped it, or a
 * crash cut it off. woke: a --note routine woke the bot. child: a --child routine started a child (output: its ID).
 * skipped: the last run of the routine still ran, so this time did nothing (output: the child that still worked, if one did).
 */
export type RunResult = "running" | "exit" | "timeout" | "error" | "stopped" | "woke" | "child" | "skipped";

export interface RoutineRun {
  id: number;
  routine: string;
  started_at: number;
  ended_at: number | null;
  result: RunResult;
  exit_code: number | null;
  /** The last lines of the command's output, stdout and stderr as they came. */
  output: string;
  /** The routine's time this run is for: the first of them when several passed. Null in runs of earlier versions. */
  due_at: number | null;
  /** How many of the routine's times had passed when it ran, at most MAX_DUE_TIMES: 1, or more when it ran late. */
  due_times: number | null;
}

/** When a run was due, for whoever acts on it. */
export interface RoutineDue {
  /** The routine's time: the first of them when several passed. */
  at: number;
  /** How many of its times passed until the run: 1, or more after a sleep or a stop. */
  times: number;
  /** When the run started. */
  started: number;
}

/** Whether a run started late, so it makes up its time. */
export function isLate(due: RoutineDue): boolean {
  return due.started - due.at > LATE_MS || due.times > 1;
}

/** How many of the routine's times are in [from, to], at most MAX_DUE_TIMES. from is one of them. */
export function dueTimes(routine: Pick<Routine, "every_ms" | "cron" | "created_at">, from: number, to: number): number {
  if (to < from) return 0;
  if (routine.every_ms !== null) return Math.min(MAX_DUE_TIMES, Math.floor((to - from) / routine.every_ms) + 1);
  const next = nextTimes(routine);
  let times = 1;
  for (let at = next(from); at !== undefined && at <= to && times < MAX_DUE_TIMES; at = next(at)) times++;
  return times;
}

/** What pots routine add gives. Times in ms. */
export interface RoutineInput {
  name: string;
  every?: number;
  cron?: string;
  note?: string;
  run?: string;
  child?: string;
  model?: string;
  thinking?: string;
  timeout?: number;
}

/** A routine's name, and a wake's source: short, so they read as names in a wake. */
const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Why a name is not good, or undefined. what: how the command line calls it. */
export function nameProblem(name: string, what: string): string | undefined {
  return NAME.test(name) ? undefined : `bad ${what} ${JSON.stringify(name)}: use letters, digits, "-" and "_", at most 64 characters`;
}

/** A failed run: a non-zero exit code, a timeout, or a command that could not start. */
export function failed(run: Pick<RoutineRun, "result" | "exit_code">): boolean {
  return run.result === "timeout" || run.result === "error" || (run.result === "exit" && run.exit_code !== 0);
}

/** Why the routine cannot be added as given, its name aside, or undefined. now: when it is added. */
export function routineProblem(input: RoutineInput, now: number): string | undefined {
  if ((input.every === undefined) === (input.cron === undefined)) return "give exactly one of --every and --cron";
  if ([input.note, input.run, input.child].filter((each) => each !== undefined).length !== 1) return "give exactly one of --note, --run and --child";
  if (input.every !== undefined && !(Number.isFinite(input.every) && input.every > 0)) return "--every must be more than 0";
  if (input.run !== undefined && !input.run.trim()) return "--run is empty";
  if (input.child !== undefined && !input.child.trim()) return "--child is empty";
  for (const [flag, value] of [["--model", input.model], ["--thinking", input.thinking]] as const) {
    if (value === undefined) continue;
    if (input.child === undefined) return `${flag} is for --child`;
    if (!value.trim()) return `${flag} is empty`;
  }
  if (input.timeout !== undefined) {
    if (input.run === undefined) return "--timeout is for --run";
    if (!(Number.isFinite(input.timeout) && input.timeout > 0)) return "--timeout must be more than 0";
  }
  if (input.cron !== undefined) {
    const parsed = Cron.parse(input.cron, localZone());
    if (Result.isFailure(parsed)) return `bad cron expression ${JSON.stringify(input.cron)}: ${parsed.failure.message}`;
    try {
      Cron.next(parsed.success, new Date(now));
    } catch {
      return `bad cron expression ${JSON.stringify(input.cron)}: its time never comes`;
    }
  }
  return undefined;
}

/**
 * This computer's time zone, read each time, so a change shows at the next start. Cron needs it by name: without one it
 * counts in UTC offsets and fires an hour off, or twice, on the mornings the clocks change.
 */
const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The routine's first time strictly after `after`. --every counts from when the routine was added; --cron is in this
 * computer's time zone. Undefined when its time never comes.
 */
export function nextAfter(routine: Pick<Routine, "every_ms" | "cron" | "created_at">, after: number): number | undefined {
  return nextTimes(routine)(after);
}

/** nextAfter for one routine, with its cron parsed once, for counting many of its times. */
function nextTimes(routine: Pick<Routine, "every_ms" | "cron" | "created_at">): (after: number) => number | undefined {
  const { every_ms: every, created_at: created } = routine;
  if (every !== null) return (after) => created + (Math.max(0, Math.floor((after - created) / every)) + 1) * every;
  const parsed = Cron.parse(routine.cron ?? "", localZone());
  if (Result.isFailure(parsed)) return () => undefined;
  const cron = parsed.success;
  return (after) => {
    try {
      return Cron.next(cron, new Date(after)).getTime();
    } catch {
      return undefined;
    }
  };
}

/** The end of a command's output, as it comes. */
export class OutputTail {
  #text = "";

  push(chunk: string): void {
    this.#text += chunk;
    // Enough for the last lines, without keeping all of a command that writes a lot.
    if (this.#text.length > 16 * OUTPUT_CHARS) this.#text = this.#text.slice(-4 * OUTPUT_CHARS);
  }

  get text(): string {
    return lastLines(this.#text);
  }
}

/** The last OUTPUT_LINES lines of a text, at most OUTPUT_CHARS characters. */
function lastLines(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").replace(/\s+$/, "").split("\n");
  const last = lines.slice(-OUTPUT_LINES).join("\n");
  return last.length > OUTPUT_CHARS ? last.slice(-OUTPUT_CHARS) : last;
}

/** A duration as pots wake --in takes it: 90s, 30m, 2h, 1d. */
export function formatDuration(ms: number): string {
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1_000]] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`;
}

/** How long something took, roughly: "3s", "4m 10s", "2h 5m". */
function took(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`;
}

/** "every 30m" or 'cron "0 9 * * 1-5"'. */
export function describeSchedule(routine: Pick<Routine, "every_ms" | "cron">): string {
  return routine.every_ms !== null ? `every ${formatDuration(routine.every_ms)}` : `cron ${JSON.stringify(routine.cron)}`;
}

/** What the routine does, in one line. */
export function describeWork(routine: Pick<Routine, "note" | "run" | "child" | "model" | "thinking" | "timeout_ms">): string {
  if (routine.run !== null) return `runs ${JSON.stringify(routine.run)} (timeout ${formatDuration(routine.timeout_ms)})`;
  if (routine.child) {
    const chosen = [routine.model && `model ${routine.model}`, routine.thinking && `thinking ${routine.thinking}`].filter(Boolean);
    return `starts a child with the brief ${JSON.stringify(routine.child)}${chosen.length ? ` (${chosen.join(", ")})` : ""}`;
  }
  return `wakes the bot with the note ${JSON.stringify(routine.note ?? "")}`;
}

/** How a run ended, in a few words: "exit code 2 after 3s, failed". */
function describeRun(run: RoutineRun, now: number): string {
  const late = run.due_at !== null && isLate({ at: run.due_at, times: run.due_times ?? 1, started: run.started_at });
  return `${describeEnd(run, now)}${late ? `; ${took(run.started_at - run.due_at!)} late, for its time ${formatTime(run.due_at!)}${(run.due_times ?? 1) > 1 ? ` and ${describeTimes(run.due_times! - 1, run.due_times! >= MAX_DUE_TIMES)} after it` : ""}` : ""}`;
}

/** "1 time", "3 times", "999 or more times" when the count stopped. */
function describeTimes(times: number, capped = false): string {
  return `${times}${capped ? " or more" : ""} time${times === 1 ? "" : "s"}`;
}

function describeEnd(run: RoutineRun, now: number): string {
  const after = run.ended_at === null ? "" : ` after ${took(run.ended_at - run.started_at)}`;
  const fail = failed(run) ? ", failed" : "";
  switch (run.result) {
    case "running":
      return `running since ${formatTime(run.started_at)} (${took(now - run.started_at)})`;
    case "woke":
      return `${formatTime(run.started_at)}, woke the bot`;
    case "child":
      return `${formatTime(run.started_at)}, started child ${run.output}`;
    case "exit":
      return `${formatTime(run.started_at)}, exit code ${run.exit_code}${after}${fail}`;
    case "timeout":
      return `${formatTime(run.started_at)}, stopped at its timeout${after}${fail}`;
    case "error":
      return `${formatTime(run.started_at)}, could not start: ${run.output.split("\n")[0]}${fail}`;
    case "stopped":
      return `${formatTime(run.started_at)}, stopped when the gateway stopped`;
    case "skipped":
      return `${formatTime(run.started_at)}, skipped: its last run still ran`;
  }
}

/** The routines, as pots routine list gives them. */
export interface RoutineListing {
  /** last: its last run that was not skipped. skipped: the times skipped after it, while it still ran. */
  routines: (Routine & { last?: RoutineRun; skipped?: { times: number; last: number } })[];
}

/** pots routine list, for people and the bot. */
export function renderRoutines(listing: RoutineListing, now: number): string {
  const lines: string[] = [];
  for (const routine of listing.routines) {
    lines.push(`- ${routine.name}: ${describeSchedule(routine)}, ${describeWork(routine)}`);
    lines.push(`  next: ${formatTime(routine.next_at)}`);
    lines.push(`  last: ${routine.last ? describeRun(routine.last, now) : `none in the last ${RUN_DAYS} days`}`);
    if (routine.skipped) lines.push(`  skipped since: ${describeTimes(routine.skipped.times)}, the last at ${formatTime(routine.skipped.last)}, as that run still ran`);
  }
  return [listing.routines.length === 0 ? "No routines added." : `Routines (${listing.routines.length}):`, ...lines].join("\n");
}
