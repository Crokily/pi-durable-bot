import { Clock, Context, Effect, Layer, type Tracer } from "effect";
import { type Address, type AutomaticLine, beforePost, type ChannelAdapter, NotSent, type SentMessage, Unclear } from "../core/channel.ts";
import { notConnected } from "../core/not-connected.ts";
import { Channels, platform } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { BadSend, ChannelError, type LogError, type NoChannelForAddress } from "./errors.ts";
import { Inbox } from "./inbox.ts";
import { MessageLog, type OutageNotice, untilTaken } from "./log.ts";

export interface SendResult {
  readonly message: Address;
  readonly place?: Address;
  readonly recovered?: boolean;
  readonly repeated?: boolean;
}

export interface OutboxHooks {
  afterPlatformSend?: (sendId: string) => void;
}

type OwnLine = Partial<AutomaticLine>;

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

      const send = (sendId: string, to: Address, text: string, own?: OwnLine) =>
        Effect.gen(function* () {
          if (!text.trim()) return yield* Effect.fail(new BadSend({ message: "text is empty" }));
          if (!sendId.trim()) return yield* Effect.fail(new BadSend({ message: "send ID is empty" }));
          const last = yield* log.outbox(sendId);
          if (last?.state === "sent") {
            yield* Effect.annotateCurrentSpan({ result: "repeated", message: last.message! });
            return { message: last.message!, ...placeOf(channels.list(), last.message!), repeated: true };
          }
          const record = last?.state === "unsent" ? undefined : last;
          if (record && lineOf(record.to_address) !== lineOf(to)) return { elsewhere: record.to_address };
          const address = record?.to_address ?? to;
          const adapter = yield* channels.adapterFor(address);
          const answering = (record ?? own)?.answering;
          const line: AutomaticLine | undefined = answering ? { answering } : undefined;
          const unclear = (cause: unknown) => ChannelError.from(adapter.id, Unclear.from(cause));
          const noteSent = (sent: SentMessage) =>
            untilTaken(Effect.andThen(inbox.receive(adapter.id, `sent:${sendId}`, sent.raw), log.outboxDone(sendId, sent.message))).pipe(
              Effect.mapError((error) => unclear(error.cause)),
            );
          let mayHaveGone = false;
          if (record && adapter.findSent && adapter.canFindSent?.(address) !== false) {
            const ofOtherSends = yield* log.messagesOfOtherSends(sendId);
            const found = yield* platform(adapter.id, () => adapter.findSent!(address, sendId, record.created_at, record.text, ofOtherSends)).pipe(
              Effect.catch((error) => {
                mayHaveGone = true;
                return own && error.cause instanceof Unclear ? Effect.succeed(undefined) : Effect.fail(unclear(error.cause));
              }),
              Effect.withSpan("channel.findSent", { attributes: { channel: adapter.id } }),
            );
            if (found) {
              yield* noteSent(found);
              print("send recovered", { sendId });
              yield* Effect.annotateCurrentSpan({ result: "recovered", message: found.message });
              return { message: found.message, place: found.place, recovered: true };
            }
          } else if (record) {
            const age = (yield* Clock.currentTimeMillis) - record.created_at;
            const repeatDropped = age >= 0 && age < (adapter.repeatsDroppedFor ?? 0);
            if (!own && !repeatDropped) return yield* Effect.fail(unclear(`the outcome of the send with ID ${JSON.stringify(sendId)} is not known`));
            mayHaveGone = true;
          } else {
            const refused = yield* platform(adapter.id, async () => adapter.checkText?.(to, text, line));
            if (refused) return yield* Effect.fail(new BadSend({ message: refused }));
            yield* log.outboxStart(sendId, to, text, line);
          }
          const sent = yield* platform(adapter.id, async () => {
            await beforePost(async () => adapter.placeOf(address));
            if (!channels.started(adapter.id)) throw new NotSent(`channel ${adapter.id} is stopped, not connected`);
            return adapter.send(address, record?.text ?? text, sendId, line);
          }).pipe(
            Effect.catch((error) =>
              neverLeft(error.cause) && !mayHaveGone ? Effect.andThen(Effect.ignore(untilTaken(log.outboxUnsent(sendId))), Effect.fail(error)) : Effect.fail(unclear(error.cause)),
            ),
            Effect.withSpan("channel.send", { attributes: { channel: adapter.id } }),
          );
          hooks.afterPlatformSend?.(sendId);
          yield* noteSent(sent);
          yield* Effect.annotateCurrentSpan({ result: "sent", message: sent.message });
          return { message: sent.message, place: sent.place };
        });

      const post = (sendId: string, to: Address, text: string, wakes: Effect.Effect<readonly Tracer.AnySpan[]>, parent?: Tracer.AnySpan, own?: OwnLine) =>
        Effect.flatMap(wakes, (spans) => {
          const [first, ...rest] = parent ? [parent, ...spans] : spans;
          return send(sendId, to, text, own).pipe(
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
              if (id) yield* post(id, notice.place, notice.text, wakes, undefined, notice);
            }),
          ),
      });
    }),
  );
}

const neverLeft = (error: unknown) => error instanceof NotSent || (!(error instanceof Unclear) && notConnected(error));

function placeOf(adapters: readonly ChannelAdapter[], message: Address): { place?: Address } {
  const adapter = adapters.find((candidate) => candidate.owns(message));
  try {
    const place = adapter?.placeOf(message);
    return place ? { place } : {};
  } catch {
    return {};
  }
}
