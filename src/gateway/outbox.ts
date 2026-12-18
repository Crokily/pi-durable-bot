import { Context, Effect, Layer, type Tracer } from "effect";
import type { Address, AutomaticLine, ChannelAdapter } from "../core/channel.ts";
import { Channels, platform } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { BadSend, type ChannelError, type LogError, type NoChannelForAddress } from "./errors.ts";
import { Inbox } from "./inbox.ts";
import { MessageLog, type OutageNotice } from "./log.ts";

export interface SendResult {
  readonly message: Address;
  /** The place the message is in. */
  readonly place?: Address;
  /** True when a crash left the send unclear and the message was found on the platform instead of sent again. */
  readonly recovered?: boolean;
  /** True when this send ID was already sent before. */
  readonly repeated?: boolean;
}

export interface OutboxHooks {
  /** Test hook: runs after the platform accepted a send and before the outbox records it. */
  afterPlatformSend?: (sendId: string) => void;
}

export type SendError = BadSend | LogError | ChannelError | NoChannelForAddress;

/**
 * Sends once per send ID, across crashes:
 * - the outbox says sent → return that message;
 * - the outbox says sending (a crash in the middle) → look on the platform for a message with this send ID, and only
 *   send when there is none ("check, then send");
 * - otherwise record "sending", send, record "sent".
 * A sent message goes into the inbox as an event, so the log gets it the same way as every other message.
 *
 * Sends to one place go out in the order they came, each once the one before it has ended (posted, or failed): a
 * platform orders messages by when their posts reach it, so posts made at the same time can land out of order. Sends
 * to other places do not wait. The line is in memory: after a crash, pi-durable runs the unfinished send calls again,
 * in the order of their calls, and they line up again.
 */
export class Outbox extends Context.Service<
  Outbox,
  {
    /**
     * The send's span is a child of `parent` (the agent's tool call) and links to `wakes`, the spans of the wakes the
     * agent works on, looked up when the send's turn comes. Without a parent, as from the command line, it is a child of
     * the first wake. The send takes its place in its place's line when the effect starts.
     */
    send(
      sendId: string,
      to: Address,
      text: string,
      wakes?: Effect.Effect<readonly Tracer.AnySpan[]>,
      parent?: Tracer.AnySpan,
    ): Effect.Effect<SendResult, SendError>;
    /** A notice waits with the agent's sends. Only at its turn do we check whether to post it, and under which ID. */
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
      // Per place, the end of the last send in its line: it settles once that send and every send before it ended.
      const lines = new Map<Address, Promise<void>>();
      const inLine = <A, E, R>(key: Address, effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const before = lines.get(key);
            let release!: () => void;
            const mine = new Promise<void>((resolve) => (release = resolve));
            // A send stopped while it waits must not let the next one pass the send before it.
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

      /** A send, or the destination of the send ID's first call when that is in another line: the send goes there. */
      const send = (sendId: string, to: Address, text: string, line?: AutomaticLine) =>
        Effect.gen(function* () {
          if (!text.trim()) return yield* Effect.fail(new BadSend({ message: "text is empty" }));
          if (!sendId.trim()) return yield* Effect.fail(new BadSend({ message: "send ID is empty" }));
          const record = yield* log.outbox(sendId);
          if (record?.state === "sent") {
            yield* Effect.annotateCurrentSpan({ result: "repeated", message: record.message! });
            return { message: record.message!, ...placeOf(channels.list(), record.message!), repeated: true };
          }
          // A send ID is bound to its first call: a call again with it sends that text, to that destination, in its line.
          if (record && lineOf(record.to_address) !== lineOf(to)) return { elsewhere: record.to_address };
          const adapter = yield* channels.adapterFor(record?.to_address ?? to);
          if (record) {
            const found = yield* platform(adapter.id, () => adapter.findSent(record.to_address, sendId, record.created_at)).pipe(
              Effect.withSpan("channel.findSent", { attributes: { channel: adapter.id } }),
            );
            if (found) {
              yield* inbox.receive(adapter.id, `sent:${sendId}`, found.raw);
              yield* log.outboxDone(sendId, found.message);
              print("send recovered", { sendId });
              yield* Effect.annotateCurrentSpan({ result: "recovered", message: found.message });
              return { message: found.message, place: found.place, recovered: true };
            }
          } else {
            const refused = yield* platform(adapter.id, async () => adapter.checkText?.(to, text, line));
            if (refused) return yield* Effect.fail(new BadSend({ message: refused }));
            yield* log.outboxStart(sendId, to, text, line);
          }
          const kept = record ? (record.answering ? { answering: record.answering } : undefined) : line;
          const sent = yield* platform(adapter.id, () => adapter.send(record?.to_address ?? to, record?.text ?? text, sendId, kept)).pipe(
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
