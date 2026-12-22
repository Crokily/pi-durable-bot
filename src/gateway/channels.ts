import { Context, Effect, Fiber, FiberMap, Layer, Option } from "effect";
import type { Address, ChannelAdapter, ChannelSink } from "../core/channel.ts";
import { GatewayConfig } from "./config.ts";
import { ChannelError, message, NoChannelForAddress, UnknownChannel } from "./errors.ts";

export const platform = <A>(channel: string, run: () => Promise<A>): Effect.Effect<A, ChannelError> =>
  Effect.tryPromise({ try: run, catch: (cause) => ChannelError.from(channel, cause) });

const reconnectDelay = (attempt: number) => Math.min(60_000, 5_000 * attempt);

export const CONNECT_WAIT_MS = 30_000;

export class Channels extends Context.Service<
  Channels,
  {
    list(): ChannelAdapter[];
    running(id: string): ChannelAdapter | undefined;
    started(id: string): boolean;
    connected(id: string): boolean;
    onConnected(listener: (id: string) => Effect.Effect<void>): void;
    adapterFor(address: Address): Effect.Effect<ChannelAdapter, NoChannelForAddress>;
    get(id: string): Effect.Effect<ChannelAdapter, UnknownChannel>;
    connect(adapters: readonly ChannelAdapter[], sink: (adapter: ChannelAdapter) => ChannelSink): Effect.Effect<Effect.Effect<boolean>[]>;
    follow(adapter: ChannelAdapter, connected: Effect.Effect<boolean>, sink: (adapter: ChannelAdapter) => ChannelSink): Effect.Effect<void>;
    add(adapter: ChannelAdapter, sink: (adapter: ChannelAdapter) => ChannelSink, requireConnected?: boolean): Effect.Effect<void, ChannelError>;
    remove(id: string): Effect.Effect<void, ChannelError>;
    readonly stop: Effect.Effect<void>;
  }
>()("pots/gateway/Channels") {
  static readonly layer = Layer.effect(
    Channels,
    Effect.gen(function* () {
      const { print } = yield* GatewayConfig;
      const adapters = new Map<string, ChannelAdapter>();
      const tasks = yield* FiberMap.make<string>();
      const connecting = yield* FiberMap.make<string, ChannelError | null>();
      const startedIds = new Set<string>();
      const connectedIds = new Set<string>();
      const listeners: ((id: string) => Effect.Effect<void>)[] = [];

      const connectOne = (adapter: ChannelAdapter, sink: ChannelSink, stopOnError = true) => {
        let starting: Promise<void> | undefined;
        return platform(adapter.id, () => {
          startedIds.add(adapter.id);
          return (starting = adapter.start(sink));
        }).pipe(
          Effect.tap(() => Effect.sync(() => print("channel connected", { channel: adapter.id, me: adapter.me?.address }))),
          Effect.tap(() => Effect.sync(() => connectedIds.add(adapter.id))),
          Effect.tap(() => Effect.forEach(listeners, (listener) => listener(adapter.id), { discard: true })),
          Effect.as(null),
          Effect.catch((error) =>
            Effect.sync(() => {
              startedIds.delete(adapter.id);
              print("channel connect failed", { channel: adapter.id, error: error.message });
            }).pipe(
              Effect.andThen(stopOnError ? Effect.promise(() => adapter.stop().catch(() => {})) : Effect.void),
              Effect.as(error),
            ),
          ),
          Effect.onInterrupt(() => Effect.sync(() => void starting?.then(() => adapter.stop(), () => {}).catch(() => {}))),
          Effect.withSpan("channel.connect", { attributes: { channel: adapter.id } }),
        );
      };

      const backfill = (adapter: ChannelAdapter, sink: ChannelSink) =>
        platform(adapter.id, () => adapter.backfill(sink)).pipe(
          Effect.catch((error) => Effect.sync(() => print("backfill failed", { channel: adapter.id, error: error.message }))),
          Effect.withSpan("channel.backfill", { attributes: { channel: adapter.id } }),
        );

      const follow = (adapter: ChannelAdapter, connection: Effect.Effect<boolean>, sink: (adapter: ChannelAdapter) => ChannelSink) =>
        Effect.gen(function* () {
          let connected = yield* connection;
          for (let attempt = 1; !connected; attempt++) {
            yield* Effect.sleep(reconnectDelay(attempt));
            connected = (yield* connectOne(adapter, sink(adapter))) === null;
          }
          yield* backfill(adapter, sink(adapter));
        }).pipe(FiberMap.run(tasks, adapter.id), Effect.asVoid);

      const connect = (list: readonly ChannelAdapter[], sink: (adapter: ChannelAdapter) => ChannelSink) =>
        Effect.suspend(() => {
          for (const adapter of list) adapters.set(adapter.id, adapter);
          return Effect.forEach(
            list,
            (adapter) =>
              Effect.gen(function* () {
                const fiber = yield* FiberMap.run(connecting, adapter.id, connectOne(adapter, sink(adapter)));
                const connected = Fiber.join(fiber).pipe(Effect.map((error) => error === null));
                const ended = yield* connected.pipe(Effect.timeoutOption(CONNECT_WAIT_MS));
                if (Option.isSome(ended)) return Effect.succeed(ended.value);
                print("channel still connecting; the bot starts without it", { channel: adapter.id, waitedSeconds: CONNECT_WAIT_MS / 1000 });
                return connected;
              }),
            { concurrency: "unbounded" },
          );
        });

      const remove = (id: string) =>
        Effect.gen(function* () {
          const adapter = adapters.get(id);
          if (!adapter) return;
          adapters.delete(id);
          startedIds.delete(id);
          connectedIds.delete(id);
          yield* FiberMap.remove(tasks, id);
          yield* FiberMap.remove(connecting, id);
          yield* platform(id, () => adapter.stop());
        });

      return Channels.of({
        list: () => [...adapters.values()],
        running: (id) => adapters.get(id),
        started: (id) => startedIds.has(id),
        connected: (id) => adapters.has(id) && connectedIds.has(id),
        onConnected: (listener) => void listeners.push(listener),
        adapterFor: (address) =>
          Effect.suspend(() => {
            for (const adapter of adapters.values()) if (adapter.owns(address)) return Effect.succeed(adapter);
            return Effect.fail(NoChannelForAddress.of(address));
          }),
        get: (id) =>
          Effect.suspend(() => {
            const adapter = adapters.get(id);
            if (adapter) return Effect.succeed(adapter);
            const channels = [...adapters.keys()].join(", ");
            return Effect.fail(new UnknownChannel({ message: `unknown channel ${JSON.stringify(id)}; channels: ${channels}`, channel: id }));
          }),
        connect,
        follow,
        add: (adapter, sink, requireConnected) =>
          Effect.gen(function* () {
            if (adapters.has(adapter.id)) {
              return yield* Effect.fail(ChannelError.from(adapter.id, `channel ${adapter.id} is already running`));
            }
            if (!requireConnected) {
              const [connected] = yield* connect([adapter], sink);
              return yield* follow(adapter, connected!, sink);
            }
            adapters.set(adapter.id, adapter);
            const fiber = yield* FiberMap.run(connecting, adapter.id, connectOne(adapter, sink(adapter), false));
            const ended = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(CONNECT_WAIT_MS));
            const error = Option.getOrElse(ended, () => ChannelError.from(adapter.id, `channel ${adapter.id} did not connect within ${CONNECT_WAIT_MS / 1_000} seconds`));
            if (!error) return yield* follow(adapter, Effect.succeed(true), sink);
            yield* remove(adapter.id).pipe(Effect.catch((cause) =>
              Effect.sync(() => print("channel stop failed", { channel: adapter.id, error: cause.message })),
            ));
            return yield* Effect.fail(error);
          }),
        remove,
        stop: Effect.gen(function* () {
          yield* FiberMap.clear(tasks);
          yield* FiberMap.clear(connecting);
          startedIds.clear();
          yield* Effect.forEach(
            [...adapters.values()],
            (adapter) => Effect.promise(() => adapter.stop().catch((error) => print("channel stop failed", { channel: adapter.id, error: message(error) }))),
            { concurrency: "unbounded", discard: true },
          );
        }),
      });
    }),
  );
}
