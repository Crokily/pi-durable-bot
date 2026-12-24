import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, type Layer } from "effect";
import { TestClock } from "effect/testing";
import { openDatabase } from "../../src/agent/agent.ts";
import type { Address, AutomaticLine, ChannelAdapter, ChannelSink, Happening, MissedMessages, SentMessage } from "../../src/core/channel.ts";
import type { Judge } from "../../src/core/judge.ts";
import type { Sql } from "../../src/core/sql.ts";
import type { PlaceWake, WakeTarget } from "../../src/core/wake.ts";
import type { GatewayOptions, RunCommand } from "../../src/gateway/config.ts";
import { gatewayLayer } from "../../src/gateway/gateway.ts";
import { MessageLog, type UndecidedEvent } from "../../src/gateway/log.ts";
import type { RoutineDue } from "../../src/gateway/routines.ts";
import type { DueTimer } from "../../src/gateway/timers.ts";
import type { WakerSettings } from "../../src/gateway/waker.ts";

export const FILES_DIR = join(tmpdir(), "pots-test-files");

export const SETTINGS: WakerSettings = { debounceMs: 3_000, debounceMaxMs: 20_000, judgeThreshold: 0.5, judgeContextMessages: 20 };

export interface FakeCommand {
  readonly command: string;
  readonly env: Record<string, string>;
  readonly at: number;
  aborted: boolean;
  endedAt?: number;
  output(text: string): void;
  end(exitCode: number): void;
}

export class Recorder {
  readonly wakes: { wake: PlaceWake; at: number }[] = [];
  readonly timers: { timer: DueTimer; at: number }[] = [];
  readonly commands: FakeCommand[] = [];
  readonly children: { id: string; routine: string; brief: string; choice: { model: string | null; thinking: string | null }; due: RoutineDue; at: number }[] = [];
  readonly workingChildren = new Set<string>();
  refuseChildren?: string;
  workingAgain?: string;
  readonly prints: { message: string; data?: Record<string, unknown> }[] = [];
  readonly working = new Set<Address>();
  readonly #clock: Clock.Clock;

  constructor(clock: Clock.Clock) {
    this.#clock = clock;
  }

  now(): number {
    return this.#clock.currentTimeMillisUnsafe();
  }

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
  readonly callJudge?: Judge;
  readonly wakeFrom?: Readonly<Record<string, readonly string[]>>;
  readonly failTimer?: (timer: DueTimer) => boolean;
  readonly holdTimer?: (timer: DueTimer) => Promise<void> | undefined;
  readonly modelFails?: () => Promise<boolean>;
  readonly database?: string;
}

export type Services = Layer.Success<ReturnType<typeof gatewayLayer>>;

export const withCore = <A, E, R>(options: CoreOptions, body: (recorder: Recorder, sql: Sql) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* Effect.acquireRelease(
      Effect.promise(() => openDatabase(options.database ?? ":memory:")),
      (db) => Effect.promise(() => db.close()),
    );
    const recorder = new Recorder(yield* Clock.Clock);
    const gatewayOptions: GatewayOptions = {
      bot: "coworker",
      judge: () => options.judge,
      ...(options.callJudge ? { callJudge: () => options.callJudge! } : {}),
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
      ...(options.modelFails ? { modelFails: options.modelFails } : {}),
      filesDir: FILES_DIR,
      print: (message, data) => recorder.prints.push({ message, ...(data ? { data } : {}) }),
    };
    return yield* body(recorder, sql).pipe(Effect.provide(gatewayLayer(sql, gatewayOptions)));
  }).pipe(Effect.scoped);

export const settle = Effect.repeat(
  Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))),
  { times: 3 },
);

export const advance = (ms: number, step = ms) =>
  Effect.gen(function* () {
    for (let left = ms; left > 0; left -= step) {
      yield* TestClock.adjust(Math.min(step, left));
      yield* settle;
    }
    if (ms === 0) yield* settle;
  });

let next = 0;

export function message(place: string, text: string, options: { person?: string; at?: number; fromMe?: boolean } = {}): Happening {
  const id = `m${++next}`;
  return {
    kind: "message",
    at: options.at ?? 0,
    place: { address: `mem:#${place}`, name: place, kind: place.startsWith("dm-") ? "dm" : place.startsWith("call-") ? "call" : "channel" },
    message: `mem:#${place}/${id}`,
    person: { address: `mem:@${options.person ?? "alice"}`, name: options.person ?? "alice" },
    fromMe: options.fromMe ?? false,
    mentionsMe: /@bot\b/.test(text),
    text,
  };
}

export const logHappening = (happening: Happening) =>
  Effect.gen(function* () {
    const log = yield* MessageLog;
    const [event] = yield* log.apply("mem", `event-${++next}`, [happening]);
    return event as UndecidedEvent;
  });

export class MemoryChannel implements ChannelAdapter {
  readonly id = "mem";
  readonly me = { address: "mem:@bot", name: "Coworker" };
  readonly platform: { id: string; place: string; text: string; sendId?: string; answering?: Address }[] = [];
  failBeforeSend = false;
  fetchFile?: ChannelAdapter["fetchFile"];
  checkText?: ChannelAdapter["checkText"];
  live?: ChannelAdapter["live"];
  sink: ChannelSink | undefined;
  #ids = 0;

  async start(sink: ChannelSink): Promise<void> {
    this.sink = sink;
  }
  async backfill(_sink?: ChannelSink, _missed?: MissedMessages): Promise<void> {}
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
