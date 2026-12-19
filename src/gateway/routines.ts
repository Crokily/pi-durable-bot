import { Cron, Result } from "effect";
import { formatTime } from "../core/time.ts";
import { SPAN_RETENTION_DAYS } from "./tracing.ts";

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

export const ROUTINE_ADDED_COLUMNS = [
  ["child", "TEXT"],
  ["model", "TEXT"],
  ["thinking", "TEXT"],
] as const;
export const RUN_ADDED_COLUMNS = [
  ["due_at", "INTEGER"],
  ["due_times", "INTEGER"],
] as const;

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const RUN_DAYS = SPAN_RETENTION_DAYS;
const LATE_MS = 60_000;
export const MAX_DUE_TIMES = 1_000;
const OUTPUT_LINES = 20;
const OUTPUT_CHARS = 4_000;

export interface Routine {
  name: string;
  every_ms: number | null;
  cron: string | null;
  note: string | null;
  run: string | null;
  child: string | null;
  model: string | null;
  thinking: string | null;
  timeout_ms: number;
  created_at: number;
  next_at: number;
  failing: number;
}

export type RunResult = "running" | "exit" | "timeout" | "error" | "stopped" | "woke" | "child" | "skipped";

export interface RoutineRun {
  id: number;
  routine: string;
  started_at: number;
  ended_at: number | null;
  result: RunResult;
  exit_code: number | null;
  output: string;
  due_at: number | null;
  due_times: number | null;
}

export interface RoutineDue {
  at: number;
  times: number;
  started: number;
}

export function isLate(due: RoutineDue): boolean {
  return due.started - due.at > LATE_MS || due.times > 1;
}

export function dueTimes(routine: Pick<Routine, "every_ms" | "cron" | "created_at">, from: number, to: number): number {
  if (to < from) return 0;
  if (routine.every_ms !== null) return Math.min(MAX_DUE_TIMES, Math.floor((to - from) / routine.every_ms) + 1);
  const next = nextTimes(routine);
  let times = 1;
  for (let at = next(from); at !== undefined && at <= to && times < MAX_DUE_TIMES; at = next(at)) times++;
  return times;
}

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

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function nameProblem(name: string, what: string): string | undefined {
  return NAME.test(name) ? undefined : `bad ${what} ${JSON.stringify(name)}: use letters, digits, "-" and "_", at most 64 characters`;
}

export function failed(run: Pick<RoutineRun, "result" | "exit_code">): boolean {
  return run.result === "timeout" || run.result === "error" || (run.result === "exit" && run.exit_code !== 0);
}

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

export function nextAfter(routine: Pick<Routine, "every_ms" | "cron" | "created_at">, after: number): number | undefined {
  return nextTimes(routine)(after);
}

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

export class OutputTail {
  #text = "";

  push(chunk: string): void {
    this.#text += chunk;
    if (this.#text.length > 16 * OUTPUT_CHARS) this.#text = this.#text.slice(-4 * OUTPUT_CHARS);
  }

  get text(): string {
    return lastLines(this.#text);
  }
}

function lastLines(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").replace(/\s+$/, "").split("\n");
  const last = lines.slice(-OUTPUT_LINES).join("\n");
  return last.length > OUTPUT_CHARS ? last.slice(-OUTPUT_CHARS) : last;
}

export function formatDuration(ms: number): string {
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1_000]] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`;
}

function took(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`;
}

export function describeSchedule(routine: Pick<Routine, "every_ms" | "cron">): string {
  return routine.every_ms !== null ? `every ${formatDuration(routine.every_ms)}` : `cron ${JSON.stringify(routine.cron)}`;
}

export function describeWork(routine: Pick<Routine, "note" | "run" | "child" | "model" | "thinking" | "timeout_ms">): string {
  if (routine.run !== null) return `runs ${JSON.stringify(routine.run)} (timeout ${formatDuration(routine.timeout_ms)})`;
  if (routine.child) {
    const chosen = [routine.model && `model ${routine.model}`, routine.thinking && `thinking ${routine.thinking}`].filter(Boolean);
    return `starts a child with the brief ${JSON.stringify(routine.child)}${chosen.length ? ` (${chosen.join(", ")})` : ""}`;
  }
  return `wakes the bot with the note ${JSON.stringify(routine.note ?? "")}`;
}

function describeRun(run: RoutineRun, now: number): string {
  const late = run.due_at !== null && isLate({ at: run.due_at, times: run.due_times ?? 1, started: run.started_at });
  return `${describeEnd(run, now)}${late ? `; ${took(run.started_at - run.due_at!)} late, for its time ${formatTime(run.due_at!)}${(run.due_times ?? 1) > 1 ? ` and ${describeTimes(run.due_times! - 1, run.due_times! >= MAX_DUE_TIMES)} after it` : ""}` : ""}`;
}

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

export interface RoutineListing {
  routines: (Routine & { last?: RoutineRun; skipped?: { times: number; last: number } })[];
}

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
