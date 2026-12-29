import { Cause, Context, Deferred, Effect, FiberHandle, Layer, Option, Queue, Schema, type Tracer } from "effect";
import { type ButtonPress, Happening } from "../core/channel.ts";
import { Channels, platform } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { BadHappening, ChannelError, failureText, type LogError } from "./errors.ts";
import { MessageLog, untilTaken } from "./log.ts";
import { Waker } from "./waker.ts";

type Item =
  | { readonly _tag: "event"; readonly channel: string; readonly eventId: string; readonly raw: unknown; readonly receivedAt: number; readonly span?: Tracer.AnySpan }
  | { readonly _tag: "mark"; readonly done: Deferred.Deferred<void> }
  | { readonly _tag: "connected"; readonly channel: string };

type EventItem = Extract<Item, { _tag: "event" }>;

const decodeHappenings = Schema.decodeUnknownEffect(Schema.Array(Happening));

function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null)
      .map(([key, item]) => [key, key === "raw" ? item : withoutNulls(item)]),
  );
}

export class Inbox extends Context.Service<
  Inbox,
  {
    receive(channel: string, eventId: string, raw: unknown, once?: ButtonPress, heard?: boolean): Effect.Effect<"first" | void, LogError>;
    readonly replay: Effect.Effect<void, LogError>;
    readonly open: Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    readonly close: Effect.Effect<void>;
  }
>()("pots/gateway/Inbox") {
  static readonly layer = Layer.effect(
    Inbox,
    Effect.gen(function* () {
      const log = yield* MessageLog;
      const channels = yield* Channels;
      const waker = yield* Waker;
      const { print, wakeFrom } = yield* GatewayConfig;
      const queue = yield* Queue.unbounded<Item>();
      const worker = yield* FiberHandle.make();
      let opened = false;
      const waiting = new Map<string, EventItem[]>();
      channels.onConnected((channel) => Queue.offer(queue, { _tag: "connected", channel }).pipe(Effect.asVoid));

      const apply = (channel: string, eventId: string, raw: unknown, receivedAt: number, received: Tracer.AnySpan | undefined) =>
        Effect.gen(function* () {
          const adapter = channels.running(channel);
          if (!adapter) return yield* Effect.fail(ChannelError.from(channel, `channel ${channel} is not running`));
          const translated = yield* platform(channel, () => adapter.translate(raw, receivedAt));
          const happenings = yield* decodeHappenings(withoutNulls(translated)).pipe(
            Effect.mapError((error) => new BadHappening({ message: `${channel} gave a happening that does not fit: ${error.message}`, channel })),
          );
          const events = yield* untilTaken(log.apply(channel, eventId, happenings, wakeFrom?.(channel)));
          yield* Effect.annotateCurrentSpan({ happenings: happenings.length, events: events.map((event) => event.id).join(",") });
          for (const event of events) yield* waker.add(event);
          for (const h of happenings) if (h.kind === "message" && h.fromMe && h.place) yield* waker.ownMessage(h.place.address, h.at);
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const error = failureText(Cause.squash(cause));
            return Effect.sync(() => print("event failed", { channel, eventId, error })).pipe(
              Effect.andThen(log.failInbox(channel, eventId, error)),
              Effect.ignore,
            );
          }),
          Effect.withSpan("inbox.apply", { attributes: { channel, event: eventId }, ...(received ? { parent: received } : { root: true }) }),
        );

      const applyItem = (item: EventItem) => Effect.uninterruptible(apply(item.channel, item.eventId, item.raw, item.receivedAt, item.span));
      const applyWaiting = (channel: string) =>
        Effect.suspend(() => {
          const items = waiting.get(channel);
          if (!items || !channels.connected(channel)) return Effect.void;
          waiting.delete(channel);
          return Effect.forEach(items, applyItem, { discard: true });
        });

      const work = Effect.forever(
        Effect.flatMap(Queue.take(queue), (item) => {
          if (item._tag === "mark") return Effect.asVoid(Deferred.succeed(item.done, undefined));
          if (item._tag === "connected") return applyWaiting(item.channel);
          if (channels.running(item.channel) && !channels.connected(item.channel)) {
            return Effect.sync(() => {
              const items = waiting.get(item.channel);
              if (items) items.push(item);
              else waiting.set(item.channel, [item]);
            });
          }
          return Effect.andThen(applyWaiting(item.channel), applyItem(item));
        }),
      );

      const drain = Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Queue.offer(queue, { _tag: "mark", done });
        if (opened) yield* Deferred.await(done);
      });

      return Inbox.of({
        receive: (channel, eventId, raw, once, heard) =>
          log.addInbox(channel, eventId, raw, once, once ? wakeFrom?.(channel) : undefined, heard).pipe(
            Effect.tap((stored) =>
              stored
                ? Effect.flatMap(Effect.option(Effect.currentSpan), (span) =>
                    Queue.offer(queue, { _tag: "event", channel, eventId, raw, receivedAt: stored.receivedAt, ...(Option.isSome(span) ? { span: span.value } : {}) }),
                  )
                : Effect.void,
            ),
            Effect.tap((stored) => Effect.annotateCurrentSpan({ repeat: stored === undefined })),
            Effect.map((stored) => (stored?.first ? "first" as const : undefined)),
            Effect.withSpan("inbox.receive", { attributes: { channel, event: eventId } }),
          ),
        replay: Effect.gen(function* () {
          for (const row of yield* log.unfinishedInbox) yield* Queue.offer(queue, { _tag: "event", channel: row.channel, eventId: row.event_id, raw: JSON.parse(row.raw), receivedAt: row.received_at });
        }),
        open: Effect.suspend(() => {
          opened = true;
          return FiberHandle.run(worker, work, { onlyIfMissing: true });
        }).pipe(Effect.asVoid),
        drain,
        close: Effect.gen(function* () {
          yield* drain;
          yield* FiberHandle.clear(worker);
          opened = false;
        }),
      });
    }),
  );
}
