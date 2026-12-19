import { Clock, Context, Effect, FiberHandle, FiberSet, Layer, ManagedRuntime, Option, Schedule } from "effect";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { Address, ChannelAdapter, ChannelSink } from "../core/channel.ts";
import type { Sql } from "../core/sql.ts";
import type { Delivered, WakeTarget } from "../core/wake.ts";
import { Channels, platform } from "./channels.ts";
import { GatewayConfig, type GatewayOptions } from "./config.ts";
import type { LogError } from "./errors.ts";
import { Attachments } from "./files.ts";
import { Forms, type StoredForm } from "./forms.ts";
import { Inbox } from "./inbox.ts";
import { MessageLog, type OutageNotice } from "./log.ts";
import { Outbox, type OutboxHooks, type SendResult } from "./outbox.ts";
import type { Routine, RoutineInput, RoutineListing } from "./routines.ts";
import { type AddedTimer, type Timer, Timers, type WakeOptions } from "./timers.ts";
import { type PiTelemetry, Telemetry } from "./telemetry.ts";
import { tracingLayer, WakeSpans } from "./tracing.ts";
import { Waker, type WakerHooks } from "./waker.ts";

const HEARTBEAT_MS = 60_000;

export function gatewayLayer(sql: Sql, options: GatewayOptions) {
  const config = Layer.succeed(GatewayConfig, options);
  const tracing = tracingLayer(sql, options.bot).pipe(Layer.provide(config));
  const base = Layer.mergeAll(MessageLog.layer(sql), WakeSpans.layer(sql), Channels.layer, Telemetry.layer).pipe(
    Layer.provideMerge(config),
    Layer.provideMerge(tracing),
  );
  const files = Attachments.layer.pipe(Layer.provideMerge(base));
  const waker = Waker.layer.pipe(Layer.provideMerge(files));
  const inbox = Inbox.layer.pipe(Layer.provideMerge(waker));
  const core = Layer.mergeAll(Outbox.layer, Timers.layer(sql), Forms.layer(sql)).pipe(Layer.provideMerge(inbox));
  return Background.layer.pipe(Layer.provideMerge(core));
}

type Core = Attachments | Channels | Forms | GatewayConfig | Inbox | MessageLog | Outbox | Telemetry | Timers | WakeSpans | Waker;
type Services = Core | Background;

class Background extends Context.Service<
  Background,
  {
    readonly heartbeat: FiberHandle.FiberHandle;
    readonly run: <A, E>(effect: Effect.Effect<A, E, Core>) => Promise<A>;
  }
>()("pots/gateway/Background") {
  static readonly layer = Layer.effect(
    Background,
    Effect.gen(function* () {
      return Background.of({ heartbeat: yield* FiberHandle.make(), run: yield* FiberSet.makeRuntimePromise<Core>() });
    }),
  );
}

export class Gateway {
  readonly #runtime: ManagedRuntime.ManagedRuntime<Services, LogError>;
  readonly #channels: Channels["Service"];
  readonly #outbox: Outbox["Service"];
  readonly #waker: Waker["Service"];
  readonly #wakeSpans: WakeSpans["Service"];
  readonly #background: Background["Service"];
  readonly #print: GatewayOptions["print"];
  #lastAlive: number | undefined;
  #started = false;
  #target: WakeTarget | undefined;
  #stopping: Promise<void> | undefined;
  readonly timers: TimersHandle;
  readonly forms: FormsHandle;
  readonly telemetry: PiTelemetry;

  private constructor(
    runtime: ManagedRuntime.ManagedRuntime<Services, LogError>,
    services: {
      channels: Channels["Service"];
      outbox: Outbox["Service"];
      waker: Waker["Service"];
      wakeSpans: WakeSpans["Service"];
      telemetry: PiTelemetry;
      background: Background["Service"];
    },
    print: GatewayOptions["print"],
  ) {
    this.#runtime = runtime;
    this.#channels = services.channels;
    this.#outbox = services.outbox;
    this.#waker = services.waker;
    this.telemetry = services.telemetry;
    this.#wakeSpans = services.wakeSpans;
    this.#background = services.background;
    this.#print = print;
    this.timers = new TimersHandle((effect) => this.#run(effect));
    this.forms = new FormsHandle((effect) => this.#run(effect));
  }

  static async open(sql: Sql, options: GatewayOptions): Promise<Gateway> {
    const runtime = ManagedRuntime.make(gatewayLayer(sql, options));
    try {
      const services = await runtime.runPromise(
        Effect.gen(function* () {
          return {
            channels: yield* Channels,
            outbox: yield* Outbox,
            waker: yield* Waker,
            wakeSpans: yield* WakeSpans,
            telemetry: yield* Telemetry,
            background: yield* Background,
          };
        }),
      );
      return new Gateway(runtime, services, options.print);
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  }

  get outbox(): OutboxHooks {
    return this.#outbox.hooks;
  }

  get waker(): WakerHooks {
    return this.#waker.hooks;
  }

  get channels(): ChannelAdapter[] {
    return this.#channels.list();
  }

  start(target: WakeTarget, adapters: readonly ChannelAdapter[]): Promise<void> {
    const self = this;
    return this.#runtime.runPromise(
      Effect.gen(function* () {
        const log = yield* MessageLog;
        const waker = yield* Waker;
        const inbox = yield* Inbox;
        waker.setTarget(target);
        self.#target = target;
        const lastAlive = yield* log.getState("last_alive");
        self.#lastAlive = lastAlive ? Number(lastAlive) : undefined;

        yield* waker.redeliver;
        for (const event of yield* log.undecided) yield* waker.add(event);
        yield* inbox.replay;
        const connected = yield* self.#channels.connect(adapters, (adapter) => self.#sink(adapter));
        yield* inbox.open;
        self.#started = true;

        yield* self.#beat;
        yield* FiberHandle.run(self.#background.heartbeat, Effect.repeat(self.#beat, Schedule.spaced(HEARTBEAT_MS)));
        yield* inbox.drain;
        for (const [index, adapter] of adapters.entries()) yield* self.#channels.follow(adapter, connected[index]!, (each) => self.#sink(each));
      }).pipe(Effect.withSpan("gateway.start")),
    );
  }

  pauseWakes(): Promise<void> {
    return this.#run(
      Effect.gen(function* () {
        yield* (yield* Timers).stop;
        yield* (yield* Waker).stop;
      }),
    );
  }

  stop(): Promise<void> {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop(): Promise<void> {
    const self = this;
    try {
      await this.#runtime.runPromise(
        Effect.gen(function* () {
          yield* FiberHandle.clear(self.#background.heartbeat);
          yield* (yield* Timers).stop;
          yield* self.#channels.stop;
          yield* (yield* Inbox).close;
          yield* (yield* Waker).stop;
          if (self.#started) yield* self.#beat;
        }),
      );
    } finally {
      await this.#runtime.dispose();
    }
  }

  addChannel(adapter: ChannelAdapter, requireConnected = false): Promise<void> {
    return this.#run(this.#channels.add(adapter, (each) => this.#sink(each), requireConnected));
  }

  removeChannel(id: string): Promise<void> {
    return this.#run(this.#channels.remove(id));
  }

  adapterFor(address: Address): ChannelAdapter {
    if (this.#stopping) throw stopped();
    return this.#runtime.runSync(this.#channels.adapterFor(address));
  }

  wake(attributes: Record<string, string>, deliver: (caller: TelemetrySpan | undefined) => Promise<Delivered>): Promise<Delivered> {
    const telemetry = this.telemetry;
    const wakeSpans = this.#wakeSpans;
    return this.#run(
      Effect.gen(function* () {
        const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
        const delivered = yield* Effect.tryPromise({ try: () => deliver(span && telemetry.view(span)), catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))) });
        if (span) wakeSpans.remember(delivered.submission, span, telemetry.spanOfCarrier(delivered.run));
        yield* Effect.annotateCurrentSpan({ submission: delivered.submission });
        return delivered;
      }).pipe(Effect.withSpan("wake", { root: true, attributes })),
    );
  }

  send(sendId: string, to: Address, text: string, wakes: readonly string[] = [], trace?: TelemetrySpan): Promise<SendResult> {
    const parent = this.telemetry.spanOf(trace);
    return this.#run(this.#outbox.send(sendId, to, text, this.#wakeSpans.find(wakes), parent));
  }

  postLine(notice: OutageNotice, wakes: readonly string[] = []): Promise<void> {
    return this.#run(this.#outbox.postLine(notice, this.#wakeSpans.find(wakes)));
  }

  react(message: Address, emoji: string, remove: boolean, trace?: TelemetrySpan): Promise<void> {
    const parent = this.telemetry.spanOf(trace);
    return this.#run(
      Effect.gen({ self: this }, function* () {
        const adapter = yield* this.#channels.adapterFor(message);
        yield* platform(adapter.id, () => adapter.react(message, emoji, remove));
      }).pipe(Effect.withSpan("react", { attributes: { message, emoji, remove }, ...(parent ? { parent } : {}) })),
    );
  }

  call(channel: string, method: string, params: Record<string, unknown>, trace?: TelemetrySpan): Promise<unknown> {
    const parent = this.telemetry.spanOf(trace);
    return this.#run(
      Effect.gen({ self: this }, function* () {
        const adapter = yield* this.#channels.get(channel);
        return yield* platform(adapter.id, () => adapter.call(method, params));
      }).pipe(Effect.withSpan("call", { attributes: { channel, method }, ...(parent ? { parent } : {}) })),
    );
  }

  async #run<A, E>(effect: Effect.Effect<A, E, Services>): Promise<A> {
    if (this.#stopping) throw stopped();
    try {
      return await this.#runtime.runPromise(effect);
    } catch (error) {
      throw error instanceof Error ? error : this.#stopping ? stopped() : new Error(String(error));
    }
  }

  #sink(adapter: ChannelAdapter): ChannelSink {
    return {
      receive: (eventId, raw, once) => this.#background.run(Inbox.use((inbox) => inbox.receive(adapter.id, eventId, raw, once))),
      newestMessage: (place) => this.#background.run(MessageLog.use((log) => log.newestMessage(place))),
      logged: (message, only) => this.#background.run(MessageLog.use((log) => log.raws(message, only))),
      threadName: async (thread) => (await this.#background.run(MessageLog.use((log) => log.threadNames([thread])))).get(thread),
      threadOf: async (message) => (await this.#background.run(MessageLog.use((log) => log.message(message))))?.thread ?? undefined,
      threads: (place) => this.#background.run(MessageLog.use((log) => log.threads(place))),
      places: () => this.#background.run(MessageLog.use((log) => log.places(adapter.id))),
      lastAlive: () => this.#lastAlive,
      form: (name) => this.#background.run(Forms.use((forms) => forms.get(name))),
      formOpened: (id, opening) => this.#background.run(Forms.use((forms) => forms.opened(adapter.id, id, opening))),
      formOpening: (id) => this.#background.run(Forms.use((forms) => forms.opening(id))),
      sending: async (place) => {
        try {
          await this.#target?.beforeSend?.(place);
        } catch (error) {
          this.#print(`${adapter.id}: the bot could not prepare a post`, { place, error: String(error) });
        }
      },
      log: (message, data) => this.#print(`${adapter.id}: ${message}`, data),
    };
  }

  get #beat(): Effect.Effect<void, never, Services> {
    return MessageLog.use((log) => Effect.flatMap(Clock.currentTimeMillis, (now) => log.setState("last_alive", String(now)))).pipe(
      Effect.catch((error) => Effect.sync(() => this.#print("heartbeat failed", { error: error.message }))),
    );
  }
}

const stopped = () => new Error("the gateway is stopped");

export class TimersHandle {
  readonly #run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>;

  constructor(run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>) {
    this.#run = run;
  }

  start(): Promise<void> {
    return this.#run(Timers.use((timers) => timers.start));
  }

  stop(): Promise<void> {
    return this.#run(Timers.use((timers) => timers.stop));
  }

  add(dueAt: number, note: string, options?: WakeOptions): Promise<AddedTimer> {
    return this.#run(Timers.use((timers) => timers.add(dueAt, note, options)));
  }

  changed(): Promise<void> {
    return this.#run(Timers.use((timers) => timers.changed));
  }

  cancel(id: number): Promise<boolean> {
    return this.#run(Timers.use((timers) => timers.cancel(id)));
  }

  pending(): Promise<Timer[]> {
    return this.#run(Timers.use((timers) => timers.pending));
  }

  addRoutine(input: RoutineInput): Promise<{ routine: Routine; replaced: boolean }> {
    return this.#run(Timers.use((timers) => timers.addRoutine(input)));
  }

  removeRoutine(name: string): Promise<boolean> {
    return this.#run(Timers.use((timers) => timers.removeRoutine(name)));
  }

  routines(): Promise<RoutineListing> {
    return this.#run(Timers.use((timers) => timers.routines));
  }
}

export class FormsHandle {
  readonly #run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>;

  constructor(run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>) {
    this.#run = run;
  }

  add(name: string, form: unknown): Promise<{ form: StoredForm; replaced: boolean }> {
    return this.#run(Forms.use((forms) => forms.add(name, form)));
  }

  remove(name: string): Promise<boolean> {
    return this.#run(Forms.use((forms) => forms.remove(name)));
  }

  list(): Promise<StoredForm[]> {
    return this.#run(Forms.use((forms) => forms.list));
  }
}
