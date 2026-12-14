import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { openDatabase } from "../../src/agent/agent.ts";
import type { Address, AutomaticLine, ChannelAdapter, ChannelSink, Happening, SentMessage } from "../../src/core/channel.ts";
import type { Judge } from "../../src/core/judge.ts";
import type { Sql } from "../../src/core/sql.ts";
import type { PlaceWake, WakeTarget } from "../../src/core/wake.ts";
import type { GatewayOptions, RunCommand } from "../../src/gateway/config.ts";
import { gatewayLayer } from "../../src/gateway/gateway.ts";
import { MessageLog, type UndecidedEvent } from "../../src/gateway/log.ts";
import type { RoutineDue } from "../../src/gateway/routines.ts";
import type { DueTimer } from "../../src/gateway/timers.ts";
import type { WakerSettings } from "../../src/gateway/waker.ts";

// The gateway core in one process, on an in-memory SQLite database, for tests that use Effect's TestClock.

/** The test gateways' files folder. Only tests with files write there. */
export const FILES_DIR = join(tmpdir(), "pots-test-files");

export const SETTINGS: WakerSettings = { debounceMs: 3_000, debounceMaxMs: 20_000, judgeThreshold: 0.5, judgeContextMessages: 20 };

/** A routine's command, as the fake runner got it. The test ends it, or the gateway stops it. */
export interface FakeCommand {
  readonly command: string;
  readonly env: Record<string, string>;
  /** When it started. */
  readonly at: number;
  /** The gateway told it to stop: its timeout, or a stop. */
  aborted: boolean;
  /** When it ended, or the gateway told it to stop. */
  endedAt?: number;
  output(text: string): void;
  end(exitCode: number): void;
}

/** What the core did, with the TestClock time of each. */
export class Recorder {
  readonly wakes: { wake: PlaceWake; at: number }[] = [];
  readonly timers: { timer: DueTimer; at: number }[] = [];
  /** The routines' commands that started, in order. */
  readonly commands: FakeCommand[] = [];
  /** The children routines started, in order; working: those that still work. */
  readonly children: { id: string; routine: string; brief: string; choice: { model: string | null; thinking: string | null }; due: RoutineDue; at: number }[] = [];
  readonly workingChildren = new Set<string>();
  /** Why the next children cannot start, while set. */
  refuseChildren?: string;
  /** The routine's earlier child, which works again when a start comes, while set: no child starts. */
  workingAgain?: string;
  readonly prints: { message: string; data?: Record<string, unknown> }[] = [];
  /** Places the bot works on now. */
  readonly working = new Set<Address>();
  readonly #clock: Clock.Clock;

  constructor(clock: Clock.Clock) {
    this.#clock = clock;
  }

  now(): number {
    return this.#clock.currentTimeMillisUnsafe();
  }

  /** Runs nothing: each command waits until the test ends it, or the gateway stops it. */
  readonly runCommand: RunCommand = (command, env, signal, onOutput) =>
    new Promise((resolve) => {
      const entry: FakeCommand = {
        command,
        env,
        at: this.now(),
        aborted: false,
        output: onOutput,
        end: (exitCode) => {
          entry.endedAt ??= this.now();
          resolve({ exitCode });
        },
      };
      signal.addEventListener("abort", () => {
        entry.aborted = true;
        entry.endedAt ??= this.now();
        resolve({ error: "aborted" });
      });
      this.commands.push(entry);
    });

  readonly startChild = async (
    routine: string,
    brief: string,
    choice: { model: string | null; thinking: string | null },
    due: RoutineDue,
  ): Promise<{ child: string } | { error: string } | { working: string }> => {
    if (this.refuseChildren !== undefined) return { error: this.refuseChildren };
    if (this.workingAgain !== undefined) return { working: this.workingAgain };
    const id = `c${this.children.length + 1}`;
    this.children.push({ id, routine, brief, choice, due, at: this.now() });
    this.workingChildren.add(id);
    return { child: id };
  };

  target(): WakeTarget {
    return {
      name: "Coworker",
      isWorkingOn: (place) => this.working.has(place),
      deliver: async (wake) => {
        this.wakes.push({ wake, at: this.now() });
        return { submission: `submission-${this.wakes.length}` };
      },
      responsibilities: async () => "pricing",
    };
  }
}

export interface CoreOptions {
  readonly settings?: Partial<WakerSettings>;
  readonly judge?: Judge;
  /** Each channel's wakeFrom, by channel ID; a channel not in it has none. */
  readonly wakeFrom?: Readonly<Record<string, readonly string[]>>;
  /** Fails a timer's wake when it returns true. */
  readonly failTimer?: (timer: DueTimer) => boolean;
  /** Holds a timer's wake until the promise it returns resolves, as a bot that is slow to take it. */
  readonly holdTimer?: (timer: DueTimer) => Promise<void> | undefined;
}

/** Build the gateway core on a fresh in-memory database for the effect, with a recorder of what it does. */
export const withCore = <A, E, R>(options: CoreOptions, body: (recorder: Recorder, sql: Sql) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* Effect.acquireRelease(
      Effect.promise(() => openDatabase(":memory:")),
      (db) => Effect.promise(() => db.close()),
    );
    const recorder = new Recorder(yield* Clock.Clock);
    const gatewayOptions: GatewayOptions = {
      bot: "coworker",
      judge: () => options.judge,
      settings: () => ({ ...SETTINGS, ...options.settings }),
      wakeFrom: (channel) => {
        const list = options.wakeFrom?.[channel];
        return list && new Set(list);
      },
      fireTimer: async (timer) => {
        if (options.failTimer?.(timer)) throw new Error("the bot is busy");
        await options.holdTimer?.(timer);
        recorder.timers.push({ timer, at: recorder.now() });
        return { submission: `timer-${timer.id}` };
      },
      runCommand: recorder.runCommand,
      startChild: recorder.startChild,
      childWorks: (routine) => recorder.children.some((child) => child.routine === routine && recorder.workingChildren.has(child.id)),
      filesDir: FILES_DIR,
      print: (message, data) => recorder.prints.push({ message, ...(data ? { data } : {}) }),
    };
    return yield* body(recorder, sql).pipe(Effect.provide(gatewayLayer(sql, gatewayOptions)));
  }).pipe(Effect.scoped);

/** Let promise work (SQLite, adapters) finish while the TestClock stands still. */
export const settle = Effect.repeat(
  Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))),
  { times: 3 },
);

/**
 * Move the TestClock forward and let the woken work finish. The TestClock does not wait for promises, so a fiber that
 * wakes up and reads SQLite could see the clock already at the end of a long jump; steps of at most `step` keep every
 * piece of work at the time it belongs to.
 */
export const advance = (ms: number, step = ms) =>
  Effect.gen(function* () {
    for (let left = ms; left > 0; left -= step) {
      yield* TestClock.adjust(Math.min(step, left));
      yield* settle;
    }
    if (ms === 0) yield* settle;
  });

let next = 0;

/** A happening as the test channel makes it. */
export function message(place: string, text: string, options: { person?: string; at?: number; fromMe?: boolean } = {}): Happening {
  const id = `m${++next}`;
  return {
    kind: "message",
    at: options.at ?? 0,
    place: { address: `mem:#${place}`, name: place, kind: place.startsWith("dm-") ? "dm" : "channel" },
    message: `mem:#${place}/${id}`,
    person: { address: `mem:@${options.person ?? "alice"}`, name: options.person ?? "alice" },
    fromMe: options.fromMe ?? false,
    mentionsMe: /@bot\b/.test(text),
    text,
  };
}

/** Log a happening as if an inbox event brought it, and return its undecided event. */
export const logHappening = (happening: Happening) =>
  Effect.gen(function* () {
    const log = yield* MessageLog;
    const [event] = yield* log.apply("mem", `event-${++next}`, [happening]);
    return event as UndecidedEvent;
  });

/**
 * A channel on an in-memory platform, with addresses "mem:#place/id". Tests can make it fail at chosen points.
 */
export class MemoryChannel implements ChannelAdapter {
  readonly id = "mem";
  readonly me = { address: "mem:@bot", name: "Coworker" };
  /** The platform: every message on it, in order. */
  readonly platform: { id: string; place: string; text: string; sendId?: string; answering?: Address }[] = [];
  /** Throw from send before the platform takes the message. */
  failBeforeSend = false;
  /** Downloads a file of a message, when a test sets it. */
  fetchFile?: ChannelAdapter["fetchFile"];
  /** Refuses texts, when a test sets it. */
  checkText?: ChannelAdapter["checkText"];
  /** What the gateway gave the adapter at start, for tests that act as the platform. */
  sink: ChannelSink | undefined;
  #ids = 0;

  async start(sink: ChannelSink): Promise<void> {
    this.sink = sink;
  }
  async backfill(): Promise<void> {}
  async stop(): Promise<void> {}

  owns(address: Address): boolean {
    return address.startsWith("mem:");
  }

  placeOf(address: Address): Address | undefined {
    const place = /^mem:#([\w-]+)/.exec(address)?.[1];
    return place ? `mem:#${place}` : undefined;
  }

  async translate(raw: unknown): Promise<Happening[]> {
    const record = raw as { id: string; place: string; text: string; sendId?: string; person?: string };
    return [
      {
        ...message(record.place, record.text, { person: record.person ?? "bot", fromMe: record.person === undefined }),
        message: `mem:#${record.place}/${record.id}`,
        ...(record.sendId ? { sendId: record.sendId } : {}),
        raw,
      },
    ];
  }

  async send(to: Address, text: string, sendId: string, line?: AutomaticLine): Promise<SentMessage> {
    if (this.failBeforeSend) throw new Error("the platform is down");
    const place = this.placeOf(to)!.slice("mem:#".length);
    const record = { id: `s${++this.#ids}`, place, text, sendId, ...(line ? { answering: line.answering } : {}) };
    this.platform.push(record);
    return { message: `mem:#${place}/${record.id}`, place: `mem:#${place}`, raw: record };
  }

  async findSent(to: Address, sendId: string): Promise<SentMessage | undefined> {
    const place = this.placeOf(to)!.slice("mem:#".length);
    const record = this.platform.find((item) => item.place === place && item.sendId === sendId);
    return record && { message: `mem:#${place}/${record.id}`, place: `mem:#${place}`, raw: record };
  }

  async react(): Promise<void> {}

  async call(): Promise<unknown> {
    return null;
  }
}
