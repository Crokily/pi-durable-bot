import { Clock, Context, Effect, FiberHandle, FiberMap, Layer, Option, Semaphore } from "effect";
import { addMissingColumns, type Sql, type SqlExecutor } from "../core/sql.ts";
import { GatewayConfig, type RunCommand } from "./config.ts";
import { BadName, BadRoutine, BadTime, DeliverError, type LogError, message } from "./errors.ts";
import { db } from "./log.ts";
import {
  DEFAULT_TIMEOUT_MS,
  dueTimes,
  failed,
  isLate,
  nameProblem,
  nextAfter,
  OutputTail,
  ROUTINE_ADDED_COLUMNS,
  ROUTINES_SCHEMA,
  RUN_ADDED_COLUMNS,
  RUN_DAYS,
  type Routine,
  type RoutineDue,
  type RoutineInput,
  type RoutineListing,
  type RoutineRun,
  routineProblem,
  type RunResult,
} from "./routines.ts";
import { Telemetry } from "./telemetry.ts";
import { WakeSpans } from "./tracing.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  due_at INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  set_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  fired_at INTEGER
);
CREATE INDEX IF NOT EXISTS bot_timers_pending ON bot_timers (due_at) WHERE state = 'pending';
`;

const ADDED_COLUMNS = [
  ["source", "TEXT"],
  ["request_id", "TEXT"],
  ["run_id", "INTEGER"],
  ["child", "TEXT"],
] as const;

const COLUMNS = "id, due_at, note, set_by, source, request_id, run_id, child, created_at";

export interface Timer {
  id: number;
  due_at: number;
  note: string;
  set_by: "agent" | "routine" | "connection";
  source: string | null;
  request_id: string | null;
  run_id: number | null;
  child: string | null;
  created_at: number;
}

export interface DueTimer extends Timer {
  routine?: Routine;
  run?: RoutineRun;
}

export interface WakeOptions {
  source?: string;
  requestId?: string;
  child?: string;
}

export type AddedTimer = Timer & { repeated?: true; state?: string };

const CHECK_MS = 30_000;
const HALT_MS = 5_000;
const NEVER = 8_640_000_000_000_000;
const DAY_MS = 86_400_000;

const runEnv = (name: string, due: RoutineDue): Record<string, string> => ({
  POTS_FROM: name,
  POTS_DUE: new Date(due.at).toISOString(),
  POTS_DUE_TIMES: String(due.times),
});

interface WakeRow {
  dueAt: number;
  note: string;
  setBy: Timer["set_by"];
  now: number;
  source?: string;
  requestId?: string;
  runId?: number;
  child?: string;
}

export async function insertWake(tx: SqlExecutor, wake: WakeRow): Promise<Timer> {
  await tx.run(
    "INSERT INTO bot_timers (due_at, note, state, set_by, source, request_id, run_id, child, created_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)",
    wake.dueAt,
    wake.note,
    wake.setBy,
    wake.source ?? null,
    wake.requestId ?? null,
    wake.runId ?? null,
    wake.child ?? null,
    wake.now,
  );
  return (await tx.get<Timer>(`SELECT ${COLUMNS} FROM bot_timers WHERE id = last_insert_rowid()`))!;
}

export async function addWakeIn(tx: SqlExecutor, wake: { dueAt: number; note: string; now: number; source?: string; requestId?: string }): Promise<AddedTimer> {
  if (wake.requestId !== undefined) {
    const first = await tx.get<Timer & { state: string }>(`SELECT ${COLUMNS}, state FROM bot_timers WHERE request_id = ?`, wake.requestId);
    if (first) return { ...first, repeated: true };
  }
  return insertWake(tx, { ...wake, setBy: "agent" });
}

const noRunner: RunCommand = async () => ({ error: "this gateway cannot run commands" });

export class Timers extends Context.Service<
  Timers,
  {
    readonly start: Effect.Effect<void, LogError>;
    readonly stop: Effect.Effect<void>;
    add(dueAt: number, note: string, options?: WakeOptions): Effect.Effect<AddedTimer, LogError | BadTime | BadName>;
    readonly changed: Effect.Effect<void>;
    cancel(id: number): Effect.Effect<boolean, LogError>;
    readonly pending: Effect.Effect<Timer[], LogError>;
    addRoutine(input: RoutineInput): Effect.Effect<{ routine: Routine; replaced: boolean }, LogError | BadName | BadRoutine>;
    removeRoutine(name: string): Effect.Effect<boolean, LogError>;
    readonly routines: Effect.Effect<RoutineListing, LogError>;
  }
>()("pots/gateway/Timers") {
  static layer(sql: Sql): Layer.Layer<Timers, LogError, GatewayConfig | WakeSpans | Telemetry> {
    return Layer.effect(
      Timers,
      Effect.gen(function* () {
        const config = yield* GatewayConfig;
        const wakeSpans = yield* WakeSpans;
        const telemetry = yield* Telemetry;
        yield* db(async () => {
          await sql.exec(SCHEMA);
          await addMissingColumns(sql, ADDED_COLUMNS.map(([name, type]) => ["bot_timers", name, type] as const));
          await sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS bot_timers_request ON bot_timers (request_id) WHERE request_id IS NOT NULL");
          await sql.exec(ROUTINES_SCHEMA);
          await addMissingColumns(sql, ROUTINE_ADDED_COLUMNS.map(([name, type]) => ["bot_routines", name, type] as const));
          await addMissingColumns(sql, RUN_ADDED_COLUMNS.map(([name, type]) => ["bot_routine_runs", name, type] as const));
          await sql.run("UPDATE bot_timers SET state = 'replaced' WHERE state = 'pending' AND set_by = 'fallback'");
        });
        const loop = yield* FiberHandle.make();
        const routineLoop = yield* FiberHandle.make();
        const runs = yield* FiberMap.make<string>();
        const lock = yield* Semaphore.make(1);
        let stopped = true;

        const pending = db(() => sql.all<Timer>(`SELECT ${COLUMNS} FROM bot_timers WHERE state = 'pending' ORDER BY due_at`));

        const withRoutine = (timer: Timer): Effect.Effect<DueTimer, LogError> =>
          timer.set_by !== "routine"
            ? Effect.succeed(timer)
            : db(async () => {
                const routine = await sql.get<Routine>("SELECT * FROM bot_routines WHERE name = ?", timer.source ?? "");
                const run = timer.run_id === null ? undefined : await sql.get<RoutineRun>("SELECT * FROM bot_routine_runs WHERE id = ?", timer.run_id);
                return { ...timer, ...(routine ? { routine } : {}), ...(run ? { run } : {}) };
              });

        const fire = (timer: Timer) =>
          Effect.gen(function* () {
            const due = yield* withRoutine(timer);
            const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
            const { submission, run } = yield* Effect.tryPromise({
              try: () => config.fireTimer(due, span && telemetry.view(span)),
              catch: (cause) => new DeliverError({ message: message(cause), cause }),
            });
            const now = yield* Clock.currentTimeMillis;
            yield* db(() => sql.run("UPDATE bot_timers SET state = 'fired', fired_at = ? WHERE id = ?", now, timer.id));
            if (span) wakeSpans.remember(submission, span, telemetry.spanOfCarrier(run));
            yield* Effect.annotateCurrentSpan({ submission });
            config.print("timer fired", { id: timer.id, setBy: timer.set_by, ...(timer.source ? { source: timer.source } : {}) });
          }).pipe(Effect.withSpan("wake", { root: true, attributes: { reason: timer.set_by === "agent" ? "timer" : timer.set_by, timer: timer.id } }));

        const fireDue = Effect.gen(function* () {
          if (stopped) return true;
          for (const timer of yield* pending) {
            if (stopped || timer.due_at > (yield* Clock.currentTimeMillis)) break;
            yield* fire(timer);
          }
          return true;
        }).pipe(
          Effect.catch((error) => Effect.sync(() => config.print("timer failed", { error: error.message })).pipe(Effect.as(false))),
          lock.withPermits(1),
          Effect.uninterruptible,
        );

        const run = Effect.forever(
          Effect.gen(function* () {
            const next = (yield* pending)[0];
            const now = yield* Clock.currentTimeMillis;
            yield* Effect.sleep(next ? Math.max(0, Math.min(CHECK_MS, next.due_at - now)) : CHECK_MS);
            if (!(yield* fireDue)) yield* Effect.sleep(CHECK_MS);
          }).pipe(Effect.catch((error) => Effect.sync(() => config.print("timer schedule failed", { error: error.message })).pipe(Effect.andThen(Effect.sleep(CHECK_MS))))),
        );

        const schedule = Effect.suspend(() => (stopped ? Effect.void : FiberHandle.run(loop, run).pipe(Effect.asVoid)));

        const changed = <A, E>(change: Effect.Effect<A, E>) => change.pipe(lock.withPermits(1), Effect.tap(() => schedule));

        const pruneRuns = (tx: SqlExecutor, now: number) =>
          tx.run(
            "DELETE FROM bot_routine_runs WHERE started_at < ? AND result != 'running' AND id NOT IN (SELECT run_id FROM bot_timers WHERE state = 'pending' AND run_id IS NOT NULL)",
            now - RUN_DAYS * DAY_MS,
          );

        const finish = (name: string, createdAt: number, runId: number, end: { result: RunResult; exitCode?: number; output: string }) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const ended = { result: end.result, exit_code: end.exitCode ?? null };
            const woke = yield* db(() =>
              sql.transaction(async (tx) => {
                await tx.run("UPDATE bot_routine_runs SET ended_at = ?, result = ?, exit_code = ?, output = ? WHERE id = ?", now, ended.result, ended.exit_code, config.mask?.(end.output) ?? end.output, runId);
                await pruneRuns(tx, now);
                if (end.result === "stopped") return false;
                const routine = await tx.get<{ failing: number; created_at: number }>("SELECT failing, created_at FROM bot_routines WHERE name = ?", name);
                if (!routine || routine.created_at !== createdAt) return false;
                if (!failed(ended)) {
                  await tx.run("UPDATE bot_routines SET failing = 0 WHERE name = ?", name);
                  return false;
                }
                if (routine.failing) return false;
                await tx.run("UPDATE bot_routines SET failing = 1 WHERE name = ?", name);
                await insertWake(tx, { dueAt: now, note: "", setBy: "routine", source: name, runId, now });
                return true;
              }),
            ).pipe(lock.withPermits(1));
            config.print("routine ended", { routine: name, run: runId, result: end.result, ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }) });
            if (woke) yield* schedule;
          }).pipe(
            Effect.catch((error) => Effect.sync(() => config.print("routine run failed", { routine: name, run: runId, error: error.message }))),
            Effect.uninterruptible,
          );

        const execute = (routine: Routine & { run: string }, runId: number, due: RoutineDue) =>
          Effect.gen(function* () {
            const output = new OutputTail();
            const controller = new AbortController();
            const runCommand = config.runCommand ?? noRunner;
            let ended: Promise<{ exitCode: number } | { error: string }>;
            try {
              ended = runCommand(routine.run, runEnv(routine.name, due), controller.signal, (text) => output.push(text)).catch((cause: unknown) => ({ error: message(cause) }));
            } catch (cause) {
              ended = Promise.resolve({ error: message(cause) });
            }
            const end = () => ended;
            const halt = Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.promise(end).pipe(Effect.timeoutOption(HALT_MS))));
            const outcome = yield* Effect.promise(end).pipe(
              Effect.timeoutOption(routine.timeout_ms),
              Effect.onInterrupt(() => halt.pipe(Effect.andThen(finish(routine.name, routine.created_at, runId, { result: "stopped", output: output.text })))),
            );
            yield* Effect.uninterruptible(
              Option.match(outcome, {
                onNone: () => halt.pipe(Effect.andThen(finish(routine.name, routine.created_at, runId, { result: "timeout", output: output.text }))),
                onSome: (result) =>
                  "error" in result
                    ? finish(routine.name, routine.created_at, runId, { result: "error", output: result.error })
                    : finish(routine.name, routine.created_at, runId, { result: "exit", exitCode: result.exitCode, output: output.text }),
              }),
            );
          });

        const skipChild = (name: string, runId: number, working: string) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            db(() => sql.run("UPDATE bot_routine_runs SET result = 'skipped', ended_at = ?, output = ? WHERE id = ?", now, working, runId)),
          ).pipe(
            lock.withPermits(1),
            Effect.andThen(Effect.sync(() => config.print("routine skipped: its last run still runs", { routine: name, run: runId, child: working }))),
            Effect.catch((error) => Effect.sync(() => config.print("routine run failed", { routine: name, run: runId, error: error.message }))),
          );

        const startChild = (routine: Routine & { child: string }, runId: number, due: RoutineDue) =>
          Effect.promise(async () => {
            if (!config.startChild) return { error: "this gateway cannot start children" };
            return config.startChild(routine.name, routine.child, { model: routine.model, thinking: routine.thinking }, due).catch((cause: unknown) => ({ error: message(cause) }));
          }).pipe(
            Effect.flatMap((started) =>
              "child" in started
                ? finish(routine.name, routine.created_at, runId, { result: "child", output: started.child })
                : "working" in started
                  ? skipChild(routine.name, runId, started.working)
                  : finish(routine.name, routine.created_at, runId, { result: "error", output: `the child could not start: ${started.error}` }),
            ),
            Effect.uninterruptible,
          );

        const childWorks = (routine: string) => Effect.sync(() => config.childWorks?.(routine) ?? false);

        const routinesDue = Effect.gen(function* () {
          const woken = yield* Clock.currentTimeMillis;
          if (stopped) return false;
          const due = yield* db(() => sql.all<Routine>("SELECT * FROM bot_routines WHERE next_at <= ? ORDER BY next_at, name", woken));
          let woke = false;
          for (const routine of due) {
            const now = Math.max(woken, yield* Clock.currentTimeMillis);
            const next = nextAfter(routine, now) ?? NEVER;
            const when: RoutineDue = { at: routine.next_at, times: dueTimes(routine, routine.next_at, now), started: now };
            const setNext = (tx: SqlExecutor) => tx.run("UPDATE bot_routines SET next_at = ? WHERE name = ?", next, routine.name);
            const addRun = async (tx: SqlExecutor, result: RunResult, ended: number | null) => {
              await tx.run(
                "INSERT INTO bot_routine_runs (routine, started_at, ended_at, result, due_at, due_times) VALUES (?, ?, ?, ?, ?, ?)",
                routine.name,
                now,
                ended,
                result,
                when.at,
                when.times,
              );
              return (await tx.get<{ id: number }>("SELECT last_insert_rowid() AS id"))!.id;
            };
            const logged = { routine: routine.name, due: when.at, ...(when.times > 1 ? { times: when.times } : {}), next };
            const busy =
              routine.run !== null
                ? yield* FiberMap.has(runs, routine.name)
                : routine.child !== null
                  ? (yield* FiberMap.has(runs, routine.name)) || (yield* childWorks(routine.name))
                  : (yield* db(() =>
                      sql.get(
                        "SELECT 1 AS x FROM bot_timers WHERE state = 'pending' AND set_by = 'routine' AND source = ? AND (run_id IS NULL OR run_id IN (SELECT id FROM bot_routine_runs WHERE result = 'woke'))",
                        routine.name,
                      ),
                    )) !== undefined;
            if (busy) {
              yield* db(() =>
                sql.transaction(async (tx) => {
                  await setNext(tx);
                  await addRun(tx, "skipped", now);
                  await pruneRuns(tx, now);
                }),
              );
              config.print("routine skipped: its last run still runs", logged);
              continue;
            }
            if (isLate(when)) config.print("routine late: one run makes up its times", logged);
            if (routine.run === null && routine.child === null) {
              yield* db(() =>
                sql.transaction(async (tx) => {
                  await setNext(tx);
                  const runId = await addRun(tx, "woke", now);
                  await pruneRuns(tx, now);
                  await insertWake(tx, { dueAt: when.at, note: routine.note ?? "", setBy: "routine", source: routine.name, runId, now });
                }),
              );
              woke = true;
            } else {
              const runId = yield* db(() =>
                sql.transaction(async (tx) => {
                  await setNext(tx);
                  return addRun(tx, "running", null);
                }),
              );
              config.print("routine started", { routine: routine.name, run: runId });
              yield* FiberMap.run(runs, routine.name)(routine.run !== null ? execute({ ...routine, run: routine.run }, runId, when) : startChild({ ...routine, child: routine.child! }, runId, when));
            }
          }
          return woke;
        }).pipe(lock.withPermits(1), Effect.uninterruptible);

        const runRoutines = Effect.forever(
          Effect.gen(function* () {
            const next = yield* db(() => sql.get<{ at: number | null }>("SELECT min(next_at) AS at FROM bot_routines"));
            const now = yield* Clock.currentTimeMillis;
            yield* Effect.sleep(next?.at != null ? Math.max(0, Math.min(CHECK_MS, next.at - now)) : CHECK_MS);
            if (yield* routinesDue) yield* schedule;
          }).pipe(Effect.catch((error) => Effect.sync(() => config.print("routine schedule failed", { error: error.message })).pipe(Effect.andThen(Effect.sleep(CHECK_MS))))),
        );

        const scheduleRoutines = Effect.suspend(() => (stopped ? Effect.void : FiberHandle.run(routineLoop, runRoutines).pipe(Effect.asVoid)));

        const settleRoutines = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* db(() =>
            sql.transaction(async (tx) => {
              await tx.run("UPDATE bot_routine_runs SET result = 'stopped' WHERE result = 'running'");
              await pruneRuns(tx, now);
              const crons = await tx.all<Routine>("SELECT * FROM bot_routines WHERE cron IS NOT NULL AND next_at > ?", now);
              for (const routine of crons) await tx.run("UPDATE bot_routines SET next_at = ? WHERE name = ?", nextAfter(routine, now) ?? NEVER, routine.name);
            }),
          );
        });

        return Timers.of({
          start: Effect.gen(function* () {
            stopped = false;
            yield* settleRoutines.pipe(lock.withPermits(1));
            yield* routinesDue;
            yield* schedule;
            yield* scheduleRoutines;
          }),
          stop: Effect.suspend(() => {
            stopped = true;
            return FiberHandle.clear(loop).pipe(
              Effect.andThen(FiberHandle.clear(routineLoop)),
              Effect.andThen(FiberMap.clear(runs)),
              Effect.andThen(lock.withPermits(1)(Effect.void)),
            );
          }),
          add: (dueAt, note, options = {}) => {
            if (!Number.isFinite(dueAt)) return Effect.fail(new BadTime({ message: "bad time" }));
            const problem = options.source === undefined ? undefined : nameProblem(options.source, "--from");
            if (problem) return Effect.fail(new BadName({ message: problem }));
            return changed(
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                db(() =>
                  sql.transaction((tx) => addWakeIn(tx, { dueAt, note, now, ...options })),
                ),
              ),
            );
          },
          changed: changed(Effect.void),
          cancel: (id) =>
            changed(
              Effect.gen(function* () {
                const found = yield* db(() => sql.get("SELECT 1 AS x FROM bot_timers WHERE id = ? AND state = 'pending'", id));
                if (!found) return false;
                yield* db(() => sql.run("UPDATE bot_timers SET state = 'cancelled' WHERE id = ?", id));
                return true;
              }),
            ),
          pending,
          addRoutine: (input) =>
            Effect.gen(function* () {
              const name = nameProblem(input.name, "routine name");
              if (name) return yield* Effect.fail(new BadName({ message: name }));
              const now = yield* Clock.currentTimeMillis;
              const problem = routineProblem(input, now);
              if (problem) return yield* Effect.fail(new BadRoutine({ message: problem }));
              const schedule = { every_ms: input.every ?? null, cron: input.cron ?? null, created_at: now };
              const routine: Routine = {
                name: input.name,
                ...schedule,
                note: input.note ?? null,
                run: input.run ?? null,
                child: input.child ?? null,
                model: input.model?.trim() || null,
                thinking: input.thinking?.trim() || null,
                timeout_ms: input.timeout ?? DEFAULT_TIMEOUT_MS,
                next_at: nextAfter(schedule, now) ?? NEVER,
                failing: 0,
              };
              const replaced = yield* db(() =>
                sql.transaction(async (tx) => {
                  const before = await tx.get<{ created_at: number }>("SELECT created_at FROM bot_routines WHERE name = ?", routine.name);
                  if (before && before.created_at >= routine.created_at) {
                    routine.created_at = before.created_at + 1;
                    routine.next_at = nextAfter({ ...schedule, created_at: routine.created_at }, now) ?? NEVER;
                  }
                  await tx.run(
                    "INSERT OR REPLACE INTO bot_routines (name, every_ms, cron, note, run, child, model, thinking, timeout_ms, created_at, next_at, failing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
                    routine.name,
                    routine.every_ms,
                    routine.cron,
                    routine.note,
                    routine.run,
                    routine.child,
                    routine.model,
                    routine.thinking,
                    routine.timeout_ms,
                    routine.created_at,
                    routine.next_at,
                  );
                  return before !== undefined;
                }),
              );
              return { routine, replaced };
            }).pipe(lock.withPermits(1), Effect.tap(() => scheduleRoutines)),
          removeRoutine: (name) =>
            db(() =>
              sql.transaction(async (tx) => {
                const found = await tx.get("SELECT 1 AS x FROM bot_routines WHERE name = ?", name);
                if (found) await tx.run("DELETE FROM bot_routines WHERE name = ?", name);
                return found !== undefined;
              }),
            ).pipe(lock.withPermits(1), Effect.tap(() => scheduleRoutines)),
          routines: db(async () => {
            const routines: RoutineListing["routines"] = [];
            for (const routine of await sql.all<Routine>("SELECT * FROM bot_routines ORDER BY name")) {
              const last = await sql.get<RoutineRun>("SELECT * FROM bot_routine_runs WHERE routine = ? AND result != 'skipped' ORDER BY id DESC LIMIT 1", routine.name);
              const skipped = await sql.get<{ times: number; last: number | null }>(
                "SELECT sum(coalesce(due_times, 1)) AS times, max(started_at) AS last FROM bot_routine_runs WHERE routine = ? AND result = 'skipped' AND id > ?",
                routine.name,
                last?.id ?? 0,
              );
              routines.push({ ...routine, ...(last ? { last } : {}), ...(skipped?.times && skipped.last !== null ? { skipped: { times: skipped.times, last: skipped.last } } : {}) });
            }
            return { routines };
          }),
        });
      }),
    );
  }
}
