import { Clock, Context, Effect, Layer, type Tracer } from "effect";
import { type Address, type AutomaticLine, type ChannelAdapter, NotSent, Unclear } from "../core/channel.ts";
import { Channels, platform } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { BadSend, ChannelError, type LogError, type NoChannelForAddress } from "./errors.ts";
import { Inbox } from "./inbox.ts";
import { MessageLog, type OutageNotice } from "./log.ts";

export interface SendResult {
  readonly message: Address;
  readonly place?: Address;
  readonly recovered?: boolean;
  readonly repeated?: boolean;
}

export interface OutboxHooks {
  afterPlatformSend?: (sendId: string) => void;
}

export type SendError = BadSend | LogError | ChannelError | NoChannelForAddress;

export class Outbox extends Context.Service<
  Outbox,
  {
    send(
      sendId: string,
      to: Address,
      text: string,
      wakes?: Effect.Effect<readonly Tracer.AnySpan[]>,
      parent?: Tracer.AnySpan,
    ): Effect.Effect<SendResult, SendError>;
    postLine(notice: OutageNotice, wakes: Effect.Effect<readonly Tracer.AnySpan[]>): Effect.Effect<void, SendError>;
    readonly hooks: OutboxHooks;
  }
>()("pots/gateway/Outbox") {
  static readonly layer = Layer.effect(
    Outbox,
    Effect.gen(function* () {
      const log = yield* MessageLog;
      const channels = yield* Channels;
      const inbox = yield* Inbox;
      const { print } = yield* GatewayConfig;
      const hooks: OutboxHooks = {};
      const lines = new Map<Address, Promise<void>>();
      const inLine = <A, E, R>(key: Address, effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const before = lines.get(key);
            let release!: () => void;
            const mine = new Promise<void>((resolve) => (release = resolve));
            const end = before ? before.then(() => mine) : mine;
            lines.set(key, end);
            void end.then(() => {
              if (lines.get(key) === end) lines.delete(key);
            });
            return { before, release };
          }),
          ({ before }) => (before ? Effect.andThen(Effect.promise(() => before), effect) : effect),
          ({ release }) => Effect.sync(release),
        );

      const lineOf = (to: Address) => placeOf(channels.list(), to).place ?? to;

      const send = (sendId: string, to: Address, text: string, line?: AutomaticLine) =>
        Effect.gen(function* () {
          if (!text.trim()) return yield* Effect.fail(new BadSend({ message: "text is empty" }));
          if (!sendId.trim()) return yield* Effect.fail(new BadSend({ message: "send ID is empty" }));
          const record = yield* log.outbox(sendId);
          if (record?.state === "sent") {
            yield* Effect.annotateCurrentSpan({ result: "repeated", message: record.message! });
            return { message: record.message!, ...placeOf(channels.list(), record.message!), repeated: true };
          }
          if (record && lineOf(record.to_address) !== lineOf(to)) return { elsewhere: record.to_address };
          const adapter = yield* channels.adapterFor(record?.to_address ?? to);
          let earlierMayHaveGone = false;
          const unclear = (cause: unknown) => ChannelError.from(adapter.id, Unclear.from(cause));
          if (record?.state === "unsent") {
            yield* log.outboxState(sendId, "sending");
          } else if (record && adapter.findSent) {
            const found = yield* platform(adapter.id, () => adapter.findSent!(record.to_address, sendId, record.created_at)).pipe(
              Effect.mapError((error) => unclear(error.cause)),
              Effect.withSpan("channel.findSent", { attributes: { channel: adapter.id } }),
            );
            if (found) {
              yield* inbox.receive(adapter.id, `sent:${sendId}`, found.raw);
              yield* log.outboxDone(sendId, found.message);
              print("send recovered", { sendId });
              yield* Effect.annotateCurrentSpan({ result: "recovered", message: found.message });
              return { message: found.message, place: found.place, recovered: true };
            }
          } else if (record) {
            const age = (yield* Clock.currentTimeMillis) - record.created_at;
            if (age >= (adapter.repeatsDroppedFor ?? 0)) return yield* Effect.fail(unclear(`the outcome of the send with ID ${JSON.stringify(sendId)} is not known`));
            earlierMayHaveGone = true;
          } else {
            const refused = yield* platform(adapter.id, async () => adapter.checkText?.(to, text, line));
            if (refused) return yield* Effect.fail(new BadSend({ message: refused }));
            yield* log.outboxStart(sendId, to, text, line);
          }
          const kept = record ? (record.answering ? { answering: record.answering } : undefined) : line;
          const sent = yield* platform(adapter.id, () => adapter.send(record?.to_address ?? to, record?.text ?? text, sendId, kept)).pipe(
            Effect.catch((error) =>
              error.cause instanceof NotSent && !earlierMayHaveGone ? Effect.andThen(log.outboxState(sendId, "unsent"), Effect.fail(error)) : Effect.fail(unclear(error.cause)),
            ),
            Effect.withSpan("channel.send", { attributes: { channel: adapter.id } }),
          );
          hooks.afterPlatformSend?.(sendId);
          yield* inbox.receive(adapter.id, `sent:${sendId}`, sent.raw);
          yield* log.outboxDone(sendId, sent.message);
          yield* Effect.annotateCurrentSpan({ result: "sent", message: sent.message });
          return { message: sent.message, place: sent.place };
        });

      const post = (sendId: string, to: Address, text: string, wakes: Effect.Effect<readonly Tracer.AnySpan[]>, parent?: Tracer.AnySpan, line?: AutomaticLine) =>
        Effect.flatMap(wakes, (spans) => {
          const [first, ...rest] = parent ? [parent, ...spans] : spans;
          return send(sendId, to, text, line).pipe(
            Effect.withSpan("send", {
              attributes: { send: sendId, to },
              ...(first ? { parent: first } : {}),
              links: rest.map((span) => ({ span, attributes: {} })),
            }),
          );
        });

      return Outbox.of({
        hooks,
        send: (sendId, to, text, wakes = Effect.succeed([]), parent) => {
          const attempt = (where: Address): Effect.Effect<SendResult, SendError> =>
            inLine(lineOf(where), post(sendId, where, text, wakes, parent)).pipe(
              Effect.flatMap((result) => (result.elsewhere === undefined ? Effect.succeed(result) : attempt(result.elsewhere))),
            );
          return attempt(to);
        },
        postLine: (notice, wakes) =>
          inLine(
            lineOf(notice.place),
            Effect.gen(function* () {
              const id = yield* log.lineId(notice, lineOf);
              if (id) yield* post(id, notice.place, notice.text, wakes, undefined, notice.answering ? { answering: notice.answering } : undefined);
            }),
          ),
      });
    }),
  );
}

function placeOf(adapters: readonly ChannelAdapter[], message: Address): { place?: Address } {
  const adapter = adapters.find((candidate) => candidate.owns(message));
  try {
    const place = adapter?.placeOf(message);
    return place ? { place } : {};
  } catch {
    return {};
  }
}
