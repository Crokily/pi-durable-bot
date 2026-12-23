import { Clock, Context, Deferred, Effect, FiberHandle, FiberMap, FiberSet, Layer, Option, Queue } from "effect";
import type { Address, ChannelAdapter, ChannelSink, ConnectionChange, MissedMessages } from "../core/channel.ts";
import { notConnected } from "../core/not-connected.ts";
import type { Sql } from "../core/sql.ts";
import { TIME_SCALE } from "../core/time.ts";
import { GatewayConfig } from "./config.ts";
import {
  adoptLastAlive,
  allListed,
  back,
  backWake,
  caughtUp,
  caughtUpText,
  type Connection,
  downWake,
  lastEvent,
  lastHeard,
  lost,
  missedMessages,
  newestBefore,
  openConnections,
  placeRead,
  readConnection,
  saveConnection,
  tellsMore,
  toldOfUnread,
  withoutGap,
} from "./connections.ts";
import { ChannelError, type LogError, message, NoChannelForAddress, UnknownChannel } from "./errors.ts";
import { db } from "./log.ts";
import { Timers } from "./timers.ts";

export const platform = <A>(channel: string, run: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, ChannelError> =>
  Effect.tryPromise({ try: run, catch: (cause) => ChannelError.from(channel, cause) });

const SECOND = 1_000 * TIME_SCALE;
const MINUTE = 60 * SECOND;
export const CONNECT_WAIT_MS = 30_000;
const START_MS = 2 * MINUTE;
const STOP_MS = 10 * SECOND;
const DOWN_MS = 5 * MINUTE;
const LOOK_MS = 10 * SECOND;
const STEADY_MS = 5 * MINUTE;
const TRIES_BEFORE_TELLING = 6;
const retryDelay = (failures: number, most = 30 * MINUTE) => Math.min(most, 5 * SECOND * 2 ** failures);
const NO_ANSWER = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "ETIMEDOUT"]);

const noAnswer = (error: unknown): boolean =>
  error instanceof Error && (NO_ANSWER.has(String((error as { code?: unknown }).code)) || notConnected(error) || noAnswer(error.cause));

export interface DownChannel {
  readonly id: string;
  readonly since: number;
  readonly reason?: string;
}

export type CoreSink = Omit<ChannelSink, "connection" | "firstStart">;
type SinkOf = (adapter: ChannelAdapter) => CoreSink;

type News =
  | { readonly _tag: "started"; readonly generation: number; readonly error?: ChannelError }
  | { readonly _tag: "report"; readonly generation: number; readonly change: ConnectionChange; readonly heard: number }
  | { readonly _tag: "restart"; readonly generation: number }
  | { readonly _tag: "look" }
  | { readonly _tag: "read"; readonly losses: number; readonly unread: Readonly<Record<Address, number>>; readonly error?: string }
  | { readonly _tag: "readAgain"; readonly losses: number };

type Phase = "starting" | "up" | "dropped" | "waiting";

interface Link {
  readonly adapter: ChannelAdapter;
  readonly sink: CoreSink;
  readonly news: Queue.Queue<News>;
  readonly first: Deferred.Deferred<ChannelError | null>;
  record: Connection;
  firstStart: boolean;
  phase: Phase;
  generation: number;
  startedAt: number;
  lostAtStart?: Exclude<ConnectionChange, { state: "back" }>;
  wholeBefore: boolean;
  failures: number;
  unanswered: number;
  heard: number;
  losses: number;
  gapSince: number;
  reading: boolean;
  readFailures: number;
  awakeDown: number;
  lookedAt: number;
}

export class Channels extends Context.Service<
  Channels,
  {
    list(): ChannelAdapter[];
    running(id: string): ChannelAdapter | undefined;
    started(id: string): boolean;
    connected(id: string): boolean;
    down(): DownChannel[];
    onConnected(listener: (id: string) => Effect.Effect<void>): void;
    adapterFor(address: Address): Effect.Effect<ChannelAdapter, NoChannelForAddress>;
    get(id: string): Effect.Effect<ChannelAdapter, UnknownChannel>;
    connect(adapters: readonly ChannelAdapter[], sink: SinkOf): Effect.Effect<void>;
    readMissed(applied: Effect.Effect<void>): Effect.Effect<void>;
    add(adapter: ChannelAdapter, sink: SinkOf, requireConnected?: boolean): Effect.Effect<void, ChannelError>;
    remove(id: string): Effect.Effect<void, ChannelError>;
    readonly stop: Effect.Effect<void>;
  }
>()("pots/gateway/Channels") {
  static layer(sql: Sql): Layer.Layer<Channels, LogError, GatewayConfig | Timers> {
    return Layer.effect(
      Channels,
      Effect.gen(function* () {
        const { print, modelFails, mask = (text: string) => text } = yield* GatewayConfig;
        const timers = yield* Timers;
        const clock = yield* Clock.Clock;
        yield* db(() => openConnections(sql));
        const adapters = new Map<string, ChannelAdapter>();
        const links = new Map<string, Link>();
        const loops = yield* FiberMap.make<string>();
        const run = yield* FiberSet.makeRuntimePromise();
        const startedIds = new Set<string>();
        const connectedIds = new Set<string>();
        const listeners: ((id: string) => Effect.Effect<void>)[] = [];
        const canRead = yield* Deferred.make<Effect.Effect<void>>();

        const keep = (link: Link, record: Connection, change: { event?: string; wake?: string } = {}) =>
          Effect.suspend(() => {
            const { reason, ...rest } = record;
            link.record = reason === undefined ? record : { ...rest, reason: mask(reason) };
            const safe = { ...(change.event === undefined ? {} : { event: mask(change.event) }), ...(change.wake === undefined ? {} : { wake: mask(change.wake) }) };
            return Effect.flatMap(Clock.currentTimeMillis, (at) => db(() => saveConnection(sql, link.adapter.id, link.record, { at, ...safe })));
          }).pipe(
            Effect.andThen(change.wake === undefined ? Effect.void : timers.changed),
            Effect.catch((error) => Effect.sync(() => print("connection not recorded", { channel: link.adapter.id, error: error.message }))),
          );

        const begin = (link: Link) =>
          Effect.gen(function* () {
            const { id } = link.adapter;
            const now = yield* Clock.currentTimeMillis;
            const known = yield* db(() => readConnection(sql, id));
            const saved = link.adapter.savedStarts?.();
            link.firstStart = !known && !saved;
            link.startedAt = now;
            link.heard = now;
            if (link.firstStart) return yield* keep(link, { upAt: now });
            const before = known ?? { upAt: now };
            const heard = yield* db(() => lastHeard(sql, id, before));
            const event = yield* db(() => lastEvent(sql));
            const record = lost(before, { at: now, lastEvent: event, ...(link.adapter.backfill ? { heard } : {}) });
            const gap = record.gap && saved ? { since: Math.min(record.gap.since!, saved.since ?? Infinity), starts: { ...saved.starts, ...record.gap.starts } } : record.gap;
            yield* keep(link, { ...record, ...(gap ? { gap } : {}) });
            saved?.forget();
          }).pipe(Effect.catch((error) => Effect.sync(() => print("connection not read", { channel: link.adapter.id, error: error.message }))));

        const halt = (adapter: ChannelAdapter) =>
          Effect.suspend(() => {
            startedIds.delete(adapter.id);
            return platform(adapter.id, () => adapter.stop());
          }).pipe(
            Effect.timeoutOption(STOP_MS),
            Effect.tap((ended) => Effect.sync(() => Option.isNone(ended) && print("channel still stopping; going on without it", { channel: adapter.id }))),
          );
        const haltQuietly = (adapter: ChannelAdapter) =>
          halt(adapter).pipe(Effect.catch((error) => Effect.sync(() => print("channel stop failed", { channel: adapter.id, error: error.message }))));

        const start = (link: Link, generation: number) => {
          const { adapter } = link;
          let starting: Promise<void> | undefined;
          const sink: ChannelSink = {
            ...link.sink,
            receive: async (eventId, raw, once) => {
              const press = await link.sink.receive(eventId, raw, once);
              link.heard = clock.currentTimeMillisUnsafe();
              return press;
            },
            firstStart: link.firstStart,
            connection: (change) => void Queue.offerUnsafe(link.news, { _tag: "report", generation, change, heard: link.heard }),
          };
          return Effect.suspend(() => (startedIds.has(adapter.id) ? haltQuietly(adapter) : Effect.void)).pipe(
            Effect.andThen(
              platform(adapter.id, () => {
                startedIds.add(adapter.id);
                return (starting = adapter.start(sink));
              }),
            ),
            Effect.timeoutOrElse({
              duration: START_MS,
              orElse: () => Effect.fail(ChannelError.from(adapter.id, Object.assign(new Error(`it did not connect within ${START_MS / MINUTE} minutes`), { code: "ETIMEDOUT" }))),
            }),
            Effect.onInterrupt(() => Effect.sync(() => void starting?.then(() => adapter.stop(), () => {}).catch(() => {}))),
            Effect.withSpan("channel.connect", { attributes: { channel: adapter.id } }),
            Effect.match({ onFailure: (error) => ({ error }), onSuccess: () => ({}) }),
            Effect.flatMap((ended) => Queue.offer(link.news, { _tag: "started", generation, ...ended })),
          );
        };

        const readRound = (link: Link) =>
          Effect.gen(function* () {
            const applied = yield* Deferred.await(canRead);
            const { adapter, losses } = link;
            const begun = yield* Clock.currentTimeMillis;
            link.gapSince = link.record.gap?.since ?? link.gapSince;
            const unread: Record<Address, number> = {};
            const startOf = (place: Address) =>
              Effect.suspend(() => {
                const gap = link.record.gap;
                const known = gap?.starts[place];
                if (known !== undefined || gap?.since === undefined) return Effect.succeed(known);
                const { since } = gap;
                return Effect.map(db(() => newestBefore(sql, place, since)), (newest) => newest ?? since);
              });
            const error = yield* platform(adapter.id, (signal) => {
              const missed: MissedMessages = {
                signal,
                since: link.gapSince,
                read: async (place, read) => {
                  signal.throwIfAborted();
                  const since = await run(startOf(place));
                  if (since === undefined) return;
                  try {
                    await read(since);
                  } catch (cause) {
                    signal.throwIfAborted();
                    unread[place] = since;
                    print(`${adapter.id}: backfill skipped a place`, { place, error: message(cause) });
                    return;
                  }
                  signal.throwIfAborted();
                  await run(Effect.suspend(() => keep(link, placeRead(link.record, place, begun))));
                },
              };
              return adapter.backfill!({ ...link.sink, receive: link.sink.store } as ChannelSink, missed);
            }).pipe(
              Effect.withSpan("channel.backfill", { attributes: { channel: adapter.id } }),
              Effect.match({ onFailure: (cause) => ({ error: cause.message }), onSuccess: () => ({}) }),
            );
            yield* applied;
            yield* Queue.offer(link.news, { _tag: "read", losses, unread, ...error });
          });

        const loop = (link: Link) =>
          Effect.gen(function* () {
            const { adapter } = link;
            const { id } = adapter;
            const starting = yield* FiberHandle.make();
            const reading = yield* FiberHandle.make();
            const looking = yield* FiberHandle.make();
            const later = yield* FiberHandle.make();

            const launch = Effect.gen(function* () {
              link.phase = "starting";
              link.generation++;
              link.wholeBefore = false;
              delete link.lostAtStart;
              yield* FiberHandle.clear(reading);
              link.reading = false;
              yield* FiberHandle.run(starting, start(link, link.generation));
            });
            const look = Effect.gen(function* () {
              link.awakeDown = 0;
              link.lookedAt = yield* Clock.currentTimeMillis;
              yield* FiberHandle.run(looking, Effect.forever(Effect.andThen(Effect.sleep(LOOK_MS), Queue.offer(link.news, { _tag: "look" }))));
            });
            const read = Effect.suspend(() => {
              if (link.reading) return Effect.void;
              link.reading = true;
              return FiberHandle.run(reading, readRound(link)).pipe(Effect.asVoid);
            });

            const down = (reason: string, options: { at?: number; heard?: number; event?: string } = {}) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                const wasUp = link.phase === "up";
                if (wasUp) {
                  link.losses++;
                  if (now - link.record.upAt >= STEADY_MS) link.failures = 0;
                  yield* look;
                }
                const event = yield* db(() => lastEvent(sql)).pipe(Effect.orElseSucceed(() => 0));
                const record = lost(link.record, { at: options.at ?? now, reason, lastEvent: event, ...(adapter.backfill ? { heard: options.heard ?? link.heard } : {}) });
                yield* keep(link, record, options.event === undefined ? {} : { event: options.event });
              });
            const notStarted = (reason: string) => down(reason, { at: link.startedAt, ...(link.record.reason === undefined ? { event: `not connected: ${reason}` } : {}) });
            const restartLater = (error?: ChannelError) => Effect.suspend(() => {
              link.phase = "waiting";
              const wait = noAnswer(error) ? retryDelay(link.unanswered++, MINUTE) : retryDelay(link.failures++);
              const { generation } = link;
              print("channel starts again", { channel: id, inSeconds: wait / 1_000 });
              return FiberHandle.run(later, Effect.andThen(Effect.sleep(wait), Queue.offer(link.news, { _tag: "restart", generation }))).pipe(Effect.asVoid);
            });

            const settled = (text?: string, unread: readonly string[] = []) =>
              Effect.gen(function* () {
                const { record } = link;
                const last = yield* db(() => lastEvent(sql)).pipe(Effect.orElseSucceed(() => 0));
                yield* keep(link, unread.length === 0 ? caughtUp(record) : toldOfUnread(record, unread, last), {
                  ...(text === undefined ? {} : { event: text }),
                  ...(record.notice !== undefined || tellsMore(record, unread) ? { wake: backWake(id, record, text) } : {}),
                });
              });
            const up = (replayed: boolean) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                link.phase = "up";
                link.unanswered = 0;
                link.heard = now;
                link.readFailures = 0;
                yield* FiberHandle.clear(looking);
                yield* keep(link, back(link.record, now), { event: replayed ? "connected; the platform sent again what came meanwhile" : "connected" });
                if (replayed && link.wholeBefore && !link.reading) link.record = withoutGap(link.record);
                yield* link.record.gap ? read : settled();
              });

            const onStarted = (error: ChannelError | undefined) =>
              Effect.gen(function* () {
                if (error) {
                  print("channel connect failed", { channel: id, error: error.message });
                  yield* notStarted(error.message);
                  yield* restartLater(error);
                  return yield* Deferred.succeed(link.first, error);
                }
                print("channel connected", { channel: id, me: adapter.me?.address });
                connectedIds.add(id);
                for (const listener of listeners) yield* listener(id);
                if (link.lostAtStart) {
                  const { state, reason } = link.lostAtStart;
                  link.phase = "dropped";
                  if (state === "gave up") yield* restartLater();
                  return yield* Deferred.succeed(link.first, ChannelError.from(id, reason));
                }
                yield* up(false);
                yield* Deferred.succeed(link.first, null);
              });

            const onReport = (change: ConnectionChange, heard: number) =>
              Effect.gen(function* () {
                print(`${id}: ${change.state === "back" ? "connected again" : change.state === "dropped" ? "connection dropped" : "gave up connecting"}`, change.state === "back" ? {} : { reason: change.reason });
                if (link.phase === "starting") {
                  if (change.state === "back") delete link.lostAtStart;
                  else {
                    link.lostAtStart = change;
                    yield* notStarted(change.reason);
                  }
                  return;
                }
                if (link.phase === "waiting") return;
                if (link.phase === "up") link.wholeBefore = link.record.gap === undefined;
                if (change.state === "back") {
                  if (link.phase === "up") yield* down("the platform began a new session", { heard, event: "disconnected: the platform began a new session" });
                  return yield* up(change.replayed);
                }
                if (change.state === "dropped") {
                  yield* down(change.reason, { heard, ...(link.phase === "up" ? { event: `disconnected: ${change.reason}` } : {}) });
                  link.phase = "dropped";
                  return;
                }
                yield* down(change.reason, { heard, event: `disconnected, and only a new start can connect it: ${change.reason}` });
                yield* restartLater();
              });

            const onLook = Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              link.awakeDown += Math.min(now - link.lookedAt, 2 * LOOK_MS);
              link.lookedAt = now;
              if (link.phase === "up" || link.awakeDown < DOWN_MS) return;
              if (link.record.downAt !== undefined && link.record.notice !== "told") {
                const waits = yield* Effect.promise(async () => (await modelFails?.().catch(() => false)) ?? false);
                if (!waits) yield* keep(link, { ...link.record, notice: "told" }, { wake: downWake(id, link.record) });
                else if (link.record.notice === undefined) yield* keep(link, { ...link.record, notice: "due" });
              }
              if (link.phase === "dropped" && !adapter.retriesItself) {
                print("channel reconnects for too long; starting it again", { channel: id });
                yield* launch;
              }
            });

            const onRead = (round: Extract<News, { _tag: "read" }>) =>
              Effect.gen(function* () {
                link.reading = false;
                if (round.losses !== link.losses) return link.phase === "up" ? yield* read : undefined;
                if (round.error === undefined) link.record = allListed(link.record, round.unread);
                const unread = [...Object.keys(round.unread), ...(round.error === undefined ? [] : [mask(round.error)])];
                const complete = unread.length === 0;
                if (complete || ++link.readFailures === TRIES_BEFORE_TELLING) {
                  const missed = yield* db(() => missedMessages(sql, id, link.record)).pipe(Effect.orElseSucceed(() => 0));
                  if (complete) print("backfill done", { channel: id, messages: missed });
                  yield* settled(caughtUpText(missed, unread), unread);
                } else yield* keep(link, link.record);
                if (complete) return;
                const { losses } = link;
                const wait = retryDelay(link.readFailures - 1);
                print("backfill not complete; trying again", { channel: id, unread, inSeconds: wait / 1_000 });
                yield* FiberHandle.run(later, Effect.andThen(Effect.sleep(wait), Queue.offer(link.news, { _tag: "readAgain", losses })));
              });

            const on = (news: News): Effect.Effect<unknown> => {
              switch (news._tag) {
                case "started":
                  return news.generation === link.generation ? onStarted(news.error) : Effect.void;
                case "report":
                  return news.generation === link.generation ? onReport(news.change, news.heard) : Effect.void;
                case "restart":
                  return news.generation === link.generation && link.phase === "waiting" ? launch : Effect.void;
                case "look":
                  return onLook;
                case "read":
                  return onRead(news);
                case "readAgain":
                  return news.losses === link.losses && link.phase === "up" ? read : Effect.void;
              }
            };

            yield* begin(link);
            yield* look;
            yield* launch;
            yield* Effect.forever(Effect.flatMap(Queue.take(link.news), on));
          }).pipe(Effect.scoped);

        const launchLoop = (adapter: ChannelAdapter, sink: SinkOf) =>
          Effect.gen(function* () {
            const link: Link = {
              adapter,
              sink: sink(adapter),
              news: yield* Queue.unbounded<News>(),
              first: yield* Deferred.make<ChannelError | null>(),
              record: { upAt: 0 },
              firstStart: false,
              phase: "starting",
              generation: 0,
              startedAt: 0,
              wholeBefore: false,
              failures: 0,
              unanswered: 0,
              heard: 0,
              losses: 0,
              gapSince: 0,
              reading: false,
              readFailures: 0,
              awakeDown: 0,
              lookedAt: 0,
            };
            adapters.set(adapter.id, adapter);
            links.set(adapter.id, link);
            yield* FiberMap.run(loops, adapter.id, loop(link));
            return Deferred.await(link.first).pipe(Effect.timeoutOption(CONNECT_WAIT_MS));
          });

        const end = (id: string, why: string) =>
          Effect.gen(function* () {
            const link = links.get(id);
            links.delete(id);
            yield* FiberMap.remove(loops, id);
            if (link?.phase === "up") yield* keep(link, link.record, { event: `disconnected: ${why}` });
          });

        const connect = (list: readonly ChannelAdapter[], sink: SinkOf) =>
          Effect.gen(function* () {
            yield* db(() => adoptLastAlive(sql, list.map((adapter) => adapter.id))).pipe(
              Effect.catch((error) => Effect.sync(() => print("connections not read", { error: error.message }))),
            );
            yield* Effect.forEach(
              list,
              (adapter) =>
                Effect.gen(function* () {
                  const first = yield* yield* launchLoop(adapter, sink);
                  if (Option.isNone(first)) print("channel still connecting; the bot starts without it", { channel: adapter.id, waitedSeconds: CONNECT_WAIT_MS / 1000 });
                }),
              { concurrency: "unbounded", discard: true },
            );
          });

        const remove = (id: string) =>
          Effect.gen(function* () {
            const adapter = adapters.get(id);
            if (!adapter) return;
            adapters.delete(id);
            connectedIds.delete(id);
            yield* end(id, "the channel was removed or set up again");
            yield* halt(adapter);
          });

        return Channels.of({
          list: () => [...adapters.values()],
          running: (id) => adapters.get(id),
          started: (id) => startedIds.has(id),
          connected: (id) => adapters.has(id) && connectedIds.has(id),
          down: () =>
            [...links.values()].flatMap(({ adapter, phase, record, startedAt }) =>
              phase === "up" ? [] : [{ id: adapter.id, since: record.downAt ?? startedAt, ...(record.reason === undefined ? {} : { reason: record.reason }) }],
            ),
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
          readMissed: (applied) => Deferred.succeed(canRead, applied).pipe(Effect.asVoid),
          add: (adapter, sink, requireConnected) =>
            Effect.gen(function* () {
              if (adapters.has(adapter.id)) {
                return yield* Effect.fail(ChannelError.from(adapter.id, `channel ${adapter.id} is already running`));
              }
              if (!requireConnected) return yield* connect([adapter], sink);
              const first = yield* yield* launchLoop(adapter, sink);
              const error = Option.getOrElse(first, () => ChannelError.from(adapter.id, `channel ${adapter.id} did not connect within ${CONNECT_WAIT_MS / 1_000} seconds`));
              if (!error) return;
              yield* remove(adapter.id).pipe(Effect.catch((cause) => Effect.sync(() => print("channel stop failed", { channel: adapter.id, error: cause.message }))));
              return yield* Effect.fail(error);
            }),
          remove,
          stop: Effect.gen(function* () {
            yield* Effect.forEach([...links.keys()], (id) => end(id, "Pots stopped"), { discard: true });
            yield* Effect.forEach([...adapters.values()], haltQuietly, { concurrency: "unbounded", discard: true });
          }),
        });
      }),
    );
  }
}
