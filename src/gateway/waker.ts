import { Cause, Clock, Context, Deferred, Effect, Fiber, FiberMap, FiberSet, Layer, Option, Result, type Tracer } from "effect";
import type { Address, FileInfo, PlaceInfo } from "../core/channel.ts";
import { type Judge, JudgeRefused } from "../core/judge.ts";
import type { MessageShown, PlaceWake, PlaceWakeReason, WakeEvent, WakeFile, WakeTarget } from "../core/wake.ts";
import { Channels } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { DeliverError, failureText, JudgeError, type LogError, message, NoWakeTarget } from "./errors.ts";
import { Attachments, filesOf, sameFile } from "./files.ts";
import { answeredNeeded, inPlaceView, judgeInput, mentionedPeople, type NewEvent, type NewImage, openThread } from "./judge-input.ts";
import { type LoggedMessage, MessageLog, type RootlessThread, type UndecidedEvent } from "./log.ts";
import { LINK, Telemetry } from "./telemetry.ts";
import { WakeSpans } from "./tracing.ts";

export interface WakerSettings {
  /** Wait this long after the last event in a place before deciding. */
  readonly debounceMs: number;
  /** Never wait longer than this after the first event. */
  readonly debounceMaxMs: number;
  /** The judge wakes the bot when both answers are at least this probable. */
  readonly judgeThreshold: number;
  /** How many of the place's own messages (with their threads) the judge sees, at most. */
  readonly judgeContextMessages: number;
}

/** At most this many images of the new messages are given to the judge. */
const JUDGE_IMAGES = 4;

/** When the judge fails in a way that may pass, it is asked again after these waits. */
const JUDGE_RETRY_MS = [2_000, 8_000] as const;

/** When the bot does not take a wake, it is handed over again, with the same ID, after these waits. */
export const DELIVER_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

/**
 * Kinds of events that come only to the bot itself: someone used a button or a menu the bot sent (on any message,
 * ephemeral or not, in a form or a home tab), a command of the bot's, or a form of the bot's (submitted, or one that did
 * not open). A platform sends these only to the app that made the button, the command or the form, so the person waits
 * for this bot, and there is nothing for the judge to decide. The adapters leave out what comes at every keystroke
 * (Discord's autocomplete, Slack's block_suggestion): those are not events.
 */
export const ANSWER_KINDS: ReadonlySet<string> = new Set(["interaction", "command", "form"]);

/** Someone used a button, a menu, a command or a form of the bot's. */
function answersMe(event: UndecidedEvent): boolean {
  return ANSWER_KINDS.has(event.kind);
}

/** An event that ends its group's wait: it mentions the bot, it is in a one-to-one DM, or it answers the bot. */
function atOnce(event: UndecidedEvent): boolean {
  return event.mentions_me === 1 || event.place_kind === "dm" || answersMe(event);
}

/** How long a group of events waits: until debounceMs after the last event, but never past debounceMaxMs after the first. */
function debounceWait(settings: Pick<WakerSettings, "debounceMs" | "debounceMaxMs">, first: number, now: number): number {
  return Math.max(0, Math.min(settings.debounceMs, first + settings.debounceMaxMs - now));
}

export interface WakerHooks {
  /** Test hook: runs after the bot took a wake and before the waker records that. */
  afterDeliver?: (wakeId: string) => void;
}

/** An image waited for, with the file the message had then. */
interface WaitedImage {
  readonly info: FileInfo;
  readonly image: NewImage;
}

interface Batch {
  readonly events: UndecidedEvent[];
  /** The IDs of the events, so an event given twice is in the group once. */
  readonly ids: Set<number>;
  /** The span that logged each event, for the wake's links. */
  readonly spans: Tracer.AnySpan[];
  readonly first: number;
}

/**
 * Decides when new events wake the bot. Per place, it waits until people stop (debounce); an event that mentions the
 * bot, one in a DM, or one that answers the bot (its button, menu, command or form was used) ends the wait at once when
 * its channel runs. Then:
 * 1. the bot works on this place now → steer;
 * 2. an event @-mentions the bot, the place is a one-to-one DM, or an event answers the bot → wake;
 * 3. otherwise the judge decides; with no judge, every event wakes the bot.
 * A wake gives each event with its text, the first message of its thread, the message it answers and its files. Their
 * downloads start when the events come; once the wake would go out, it waits for them at most FILE_WAIT_MS (see
 * files.ts). Before the judge, when its model takes images, it waits so for the images the judge may see, all at once,
 * and the wake gives what they came to. The groups of a place are decided one after the other, so their wakes come in
 * order.
 */
export class Waker extends Context.Service<
  Waker,
  {
    setTarget(target: WakeTarget): void;
    add(event: UndecidedEvent): Effect.Effect<void>;
    /** A message of the bot's own reached the log: tell the bot. */
    ownMessage(place: Address, at: number): Effect.Effect<void>;
    /** Deliver again, with the same IDs, the wakes a crash left undelivered: debounceMs after the start. */
    readonly redeliver: Effect.Effect<void, LogError>;
    readonly hooks: WakerHooks;
    /** Stop the timers and wait for decisions in progress. Undecided events stay undecided in the log and come back on the next start. */
    readonly stop: Effect.Effect<void>;
  }
>()("pots/gateway/Waker") {
  static readonly layer = Layer.effect(
    Waker,
    Effect.gen(function* () {
      const log = yield* MessageLog;
      const config = yield* GatewayConfig;
      const wakeSpans = yield* WakeSpans;
      const telemetry = yield* Telemetry;
      const attachments = yield* Attachments;
      const channels = yield* Channels;
      const batches = new Map<string, Batch>();
      /** Per place, the decision of its last group. */
      const lastDecision = new Map<string, Fiber.Fiber<void>>();
      const timers = yield* FiberMap.make<string>();
      const deciding = yield* FiberSet.make();
      let target: WakeTarget | undefined;
      let stopped = false;
      const hooks: WakerHooks = {};

      /** Done when the waker stops: a hand-over waiting to try again gives up. */
      let stopping = Deferred.makeUnsafe<void>();

      /**
       * Hand a recorded wake to the bot, and forget it once the bot has it. When the bot does not take it, try again a
       * while with the same ID; the bot takes a wake ID once. The place's next group waits meanwhile. When the waker
       * stops, or the tries run out, the wake stays recorded and goes over again on the next start.
       */
      const handOver = (bot: WakeTarget, wake: PlaceWake) =>
        Effect.gen(function* () {
          const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
          const waits: number[] = [...DELIVER_RETRY_MS];
          let delivered;
          for (;;) {
            const result = yield* Effect.result(
              Effect.tryPromise({
                try: () => bot.deliver(wake, span && telemetry.view(span)),
                catch: (cause) => new DeliverError({ message: message(cause), cause }),
              }).pipe(Effect.withSpan("wake.deliver", { attributes: { wake: wake.id } })),
            );
            if (Result.isSuccess(result)) {
              delivered = result.success;
              break;
            }
            const wait = waits.shift();
            if (wait === undefined || stopped) return yield* Effect.fail(result.failure);
            config.print("the bot did not take a wake", { wake: wake.id, error: result.failure.message, again_in_ms: wait });
            yield* Effect.raceFirst(Effect.sleep(wait), Deferred.await(stopping));
            if (stopped) return yield* Effect.fail(result.failure);
          }
          const { submission, run } = delivered;
          hooks.afterDeliver?.(wake.id);
          yield* log.wakeDelivered(wake.id);
          if (span) wakeSpans.remember(submission, span, telemetry.spanOfCarrier(run));
          yield* Effect.annotateCurrentSpan({ reason: wake.reason, wake: wake.id, submission });
          config.print("wake", { reason: wake.reason, place: wake.place.address, events: wake.events.length });
        });

      const decide = (events: UndecidedEvent[], links: readonly Tracer.AnySpan[]) =>
        Effect.gen(function* () {
          if (!target) return yield* Effect.fail(new NoWakeTarget({ message: "no wake target" }));
          const bot = target;
          const first = events[0]!;
          const place: PlaceInfo = first.place
            ? { address: first.place, kind: first.place_kind ?? "channel", ...(first.place_name ? { name: first.place_name } : {}) }
            : { address: `${first.channel}:`, kind: "channel", name: first.channel };
          const ids = events.map((event) => event.id);
          const id = (reason: string) => `${reason}:${place.address}:${ids.at(-1)}`;
          yield* Effect.annotateCurrentSpan({ place: place.address, events: ids.join(",") });

          const deliver = (reason: PlaceWakeReason, decision: string, judged?: PlaceWake["judged"]) =>
            Effect.gen(function* () {
              const files = yield* Effect.forEach(events, (event) => attachments.files(event), { concurrency: "unbounded" });
              // The bot may have started working on this place while the files came.
              if (reason !== "steer" && bot.isWorkingOn(place.address)) {
                reason = "steer";
                decision = "steer";
                judged = undefined;
              }
              const wakeEvents = yield* withContent(events, files);
              const threads = [...new Set(wakeEvents.flatMap((event) => (event.thread ? [event.thread] : [])))];
              const receipts = first.place ? yield* log.receipts(first.channel, first.place, threads) : [];
              const wake: PlaceWake = { id: id(reason), reason, place, events: wakeEvents, ...(receipts.length ? { receipts } : {}), ...(judged ? { judged } : {}) };
              yield* log.recordWake(wake, ids, decision);
              yield* handOver(bot, wake);
            });

          if (bot.isWorkingOn(place.address)) return yield* deliver("steer", "steer");
          if (place.kind === "dm") return yield* deliver("dm", "dm");
          if (events.some((event) => event.mentions_me)) return yield* deliver("mention", "mention");
          if (events.some(answersMe)) return yield* deliver("interaction", "interaction");

          const judge = config.judge();
          if (!judge) return yield* deliver("heard", "heard");
          const settings = config.settings();
          const answer = yield* Effect.result(askJudge(judge, bot, place, events, settings));
          if (Result.isFailure(answer)) {
            // The judge could not decide. Nothing is dropped: the bot gets the events and decides itself.
            config.print("judge failed", { place: place.address, error: failureText(answer.failure) });
            return yield* deliver("relevant", "relevant", { error: failureText(answer.failure) });
          }
          const { related, respond } = answer.success;
          config.print("judge", { place: place.address, events: ids.length, related, respond });
          if (related >= settings.judgeThreshold && respond >= settings.judgeThreshold) return yield* deliver("relevant", "relevant", answer.success);
          // The bot may have started working on this place while the judge thought.
          if (bot.isWorkingOn(place.address)) return yield* deliver("steer", "steer");
          yield* log.setWake(ids, "judge_no");
          yield* Effect.annotateCurrentSpan({ reason: "judge_no" });
        }).pipe(
          // No wake gives the files of events the judge said no to, or of a decision that failed.
          Effect.ensuring(Effect.forEach(events, (event) => attachments.drop(event), { discard: true })),
          Effect.withSpan("wake", { root: true, links: links.map((span) => ({ span, attributes: { [LINK]: "event" } })) }),
        );

      const askJudge = (judge: Judge, bot: WakeTarget, place: PlaceInfo, events: UndecidedEvent[], settings: WakerSettings) =>
        Effect.gen(function* () {
          const describeAll = Effect.forEach(events, describe);
          // The images first; then the log is read, so the judge sees the place as it is once they came: a message
          // deleted or edited meanwhile shows as it is now, with only the images it still has.
          const waited = yield* judgeImages(judge, events, yield* describeAll);
          const latest: NewEvent[] = yield* describeAll;
          const images = stillThere(waited, latest);
          const limit = settings.judgeContextMessages;
          const forum = place.kind === "forum";
          // The view ends at the newest event: its message's place in the log breaks ties of time.
          const newest = latest.reduce((a, b) => (b.at > a.at || (b.at === a.at && (b.message?.seq ?? 0) > (a.message?.seq ?? 0)) ? b : a));
          const end = { at: newest.at, seq: newest.kind === "message" && newest.message ? newest.message.seq : Number.MAX_SAFE_INTEGER };
          // What a person sees of the place: its own messages and threads, each thread's replies, and the open thread.
          const recent = yield* log.placeMessages(place.address, end, limit, forum);
          const recentRootless = yield* log.rootlessThreads(place.address, end, limit, forum);
          const open = openThread(latest);
          // Always the messages the events are, or are about, and the first messages of the threads they are in, also
          // when they are older than the last `limit`.
          const targets = latest.flatMap((event) => (event.message ? [event.message] : []));
          const eventThreads = [...new Set(latest.flatMap((event) => (event.thread ? [event.thread] : [])))];
          const have = new Set(recent.map((m) => m.address));
          const older = yield* log.messages([...new Set([...targets.filter(inPlaceView).map((m) => m.address), ...eventThreads])].filter((address) => !have.has(address)));
          const top = [...recent, ...older.filter((m) => m.place === place.address && inPlaceView(m))];
          const root = open ? top.find((m) => m.address === open) : undefined;
          const threads = [...new Set([...top.flatMap((m) => (m.thread === m.address ? [m.address] : [])), ...recentRootless.map((t) => t.thread), ...eventThreads])];
          const replies = yield* log.replies(threads, end);
          // The threads of the events whose first message the log does not have.
          const rootless: RootlessThread[] = [...recentRootless];
          for (const thread of eventThreads) {
            if (top.some((m) => m.address === thread) || rootless.some((t) => t.thread === thread)) continue;
            const of = replies.filter((m) => m.thread === thread);
            const times = of.length ? of.map((m) => m.at) : latest.filter((event) => event.thread === thread).map((event) => event.at);
            const live = of.filter((m) => m.deleted_at === null).map((m) => m.at);
            rootless.push({ thread, first: Math.min(...times), last: live.length ? Math.max(...live) : Math.min(...times) });
          }
          const shown = [...top, ...replies];
          const needed = answeredNeeded(shown);
          const answered = yield* log.messages(needed);
          const deleted = new Set(yield* log.deletedMessages(needed.filter((address) => !answered.some((m) => m.address === address))));
          const firstAt = Math.min(...top.map((m) => m.at), ...rootless.map((t) => t.first), newest.at);
          const notices = yield* log.notices(place.address, firstAt, newest.at, events.map((event) => event.id));
          const order = events.map((event) => ({ at: event.at, id: event.id })).sort((a, b) => a.at - b.at || a.id - b.id);
          const unread = new Set(yield* log.unseen(place.address, order[0]!, order.at(-1)!));
          const all = [...shown, ...answered];
          const reactions = yield* log.reactions(all.filter((m) => m.deleted_at === null).map((m) => m.address));
          const people = new Map((yield* log.people(mentionedPeople(all))).map((person) => [person.address, person]));
          const threadNames = yield* log.threadNames([...threads, ...shown.flatMap((m) => (m.thread ? [m.thread] : []))]);
          const responsibilities = yield* Effect.promise(() => bot.responsibilities());
          const now = yield* Clock.currentTimeMillis;
          const build = (history: number, withImages: boolean) =>
            judgeInput({
              bot: { name: bot.name, responsibilities, me: channels.running(events[0]!.channel)?.me?.address },
              now,
              place: { name: place.name ?? place.address, kind: place.kind, description: events[0]!.place_description },
              limit: history,
              top,
              rootless,
              replies,
              root,
              answered,
              deleted,
              notices,
              events: latest,
              unread,
              reactions,
              people,
              threadNames,
              images: withImages ? images : [],
            });

          // As much of the place's history as fits the judge's model, with the images; then without them. When not even
          // the new events and their threads fit, the judge cannot decide.
          // More history than the place has items shows nothing more.
          let history = Math.min(limit, top.length + rootless.length);
          let withImages = images.length > 0;
          let input = build(history, withImages);
          if (judge.fits) {
            const fits = (candidate: ReturnType<typeof build>) => Effect.promise(() => judge.fits!(candidate).catch(() => true));
            if (!(yield* fits(input))) {
              let found = false;
              for (const images of withImages ? [true, false] : [false]) {
                if (!(yield* fits(build(0, images)))) continue;
                // The largest history that fits: low fits, high does not.
                let low = 0;
                let high = history + 1;
                if (!images && (yield* fits(build(history, false)))) low = history;
                while (high - low > 1) {
                  const middle = Math.floor((low + high) / 2);
                  if (yield* fits(build(middle, images))) low = middle;
                  else high = middle;
                }
                history = low;
                withImages = images;
                found = true;
                break;
              }
              if (!found) return yield* Effect.fail(new JudgeError({ message: "the new events alone are longer than the judge's model takes", cause: undefined }));
              config.print("judge input too long", { place: place.address, history, images: withImages ? images.length : 0 });
              input = build(history, withImages);
            }
          }
          const waits: number[] = [...JUDGE_RETRY_MS];
          for (;;) {
            const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
            const judged = input;
            const result = yield* Effect.result(Effect.tryPromise({ try: () => judge.judge(judged, span && telemetry.view(span)), catch: (cause) => cause }));
            if (Result.isSuccess(result)) {
              yield* Effect.annotateCurrentSpan({ related: result.success.related, respond: result.success.respond, history, images: withImages ? images.length : 0 });
              return result.success;
            }
            const failure = result.failure;
            // Too long for the judge's model after all: asked again at once with half the history, then without images;
            // only with an input that is shorter, not the same again (what the events need stays at any history).
            if (failure instanceof JudgeRefused && failure.tooLong) {
              const before = JSON.stringify(input);
              let next = input;
              while ((history > 0 || withImages) && JSON.stringify(next) === before) {
                if (history > 0) history = Math.floor(history / 2);
                else withImages = false;
                next = build(history, withImages);
              }
              if (JSON.stringify(next) !== before) {
                config.print("judge input too long", { place: place.address, history, images: withImages ? images.length : 0 });
                input = next;
                continue;
              }
            }
            const wait = failure instanceof JudgeRefused ? undefined : waits.shift();
            if (wait === undefined) return yield* Effect.fail(new JudgeError({ message: String(failure), cause: failure }));
            yield* Effect.sleep(wait);
          }
        }).pipe(
          // Anything that goes wrong on the way is the judge failing: the events still go to the bot.
          Effect.catchDefect((defect) => Effect.fail(new JudgeError({ message: String(defect), cause: defect }))),
          Effect.withSpan("wake.judge"),
        );

      /**
       * The images the judge may look at, when its model takes images: of the messages the events are, or are about, as
       * they are now (not deleted), at most JUDGE_IMAGES. Each is found among the files an event of the message brought,
       * by which file it is, not by its place in the list. They are waited for all at once, each file once, at most
       * FILE_WAIT_MS (see files.ts): what did not come by then is left out. The wake gives what they came to.
       */
      const judgeImages = (judge: Judge, events: readonly UndecidedEvent[], latest: readonly NewEvent[]) =>
        Effect.gen(function* () {
          if (!judge.takesImages || !(yield* Effect.promise(() => judge.takesImages!().catch(() => false)))) return [];
          const wanted: { event: UndecidedEvent; index: number; info: FileInfo; message: Address; file: number }[] = [];
          const seen = new Set<Address>();
          for (const { message } of latest) {
            if (!message || message.deleted_at !== null || seen.has(message.address)) continue;
            seen.add(message.address);
            filesOf({ files: message.files, message: message.address, kind: "message" }).forEach((file, at) => {
              if (wanted.length >= JUDGE_IMAGES || !isImage(file)) return;
              for (const event of events) {
                if (event.message !== message.address) continue;
                const index = filesOf(event).findIndex((each) => sameFile(each, file));
                if (index < 0) continue;
                wanted.push({ event, index, info: file, message: message.address, file: at });
                return;
              }
            });
          }
          // Per event, its files at once, each once.
          const byEvent = [...new Set(wanted.map((each) => each.event))];
          const saved = yield* Effect.forEach(
            byEvent,
            (event) => {
              const indexes = [...new Set(wanted.filter((each) => each.event === event).map((each) => each.index))];
              return Effect.map(attachments.files(event, indexes), (files) => new Map(indexes.map((index, at) => [index, files[at]!])));
            },
            { concurrency: "unbounded" },
          );
          return wanted.flatMap(({ event, index, info, message, file }): WaitedImage[] => {
            const path = saved[byEvent.indexOf(event)]!.get(index)?.path;
            return path ? [{ info, image: { message, file, path, ...(info.type ? { type: info.type } : {}), ...(info.name ? { name: info.name } : {}) } }] : [];
          });
        });

      /** Of the images waited for, those the messages still have, where they still have them. */
      const stillThere = (waited: readonly WaitedImage[], latest: readonly NewEvent[]): NewImage[] =>
        waited.flatMap(({ info, image }) => {
          const message = latest.find((event) => event.message?.address === image.message)?.message;
          if (!message || message.deleted_at !== null) return [];
          const file = filesOf({ files: message.files, message: message.address, kind: "message" })[image.file];
          return file && sameFile(file, info) ? [image] : [];
        });

      /**
       * The events as the wake gives them, with their saved files: their text, the first message of their thread, the
       * thread's name and the message a reply answers, as they are now.
       */
      const withContent = (events: UndecidedEvent[], files: readonly (readonly WakeFile[])[]) =>
        Effect.gen(function* () {
          const addresses = new Set<string>();
          for (const event of events) if (event.message) addresses.add(event.message);
          const messages = new Map((yield* log.messages([...addresses])).map((logged) => [logged.address, logged]));
          for (const event of events) {
            if (event.thread && event.thread !== event.message) addresses.add(event.thread);
            const answered = event.message ? messages.get(event.message)?.reply_to : null;
            if (answered) addresses.add(answered);
          }
          for (const logged of yield* log.messages([...addresses].filter((address) => !messages.has(address)))) messages.set(logged.address, logged);
          const threadNames = yield* log.threadNames([...new Set(events.flatMap((event) => (event.thread ? [event.thread] : [])))]);
          return events.map((event, index): WakeEvent => toWakeEvent(event, messages, threadNames, files[index]!));
        });

      /** An event with the logged message it is, or is about, as it is now. */
      const describe = (event: UndecidedEvent): Effect.Effect<NewEvent, LogError> =>
        Effect.gen(function* () {
          const logged = event.message ? yield* log.message(event.message) : undefined;
          return {
            id: event.id,
            kind: event.kind,
            ...(event.platform_event ? { platformEvent: event.platform_event } : {}),
            at: event.at,
            person: event.person,
            personName: event.person_name,
            fromMe: event.from_me === 1,
            text: event.text,
            // A first message and its first reply in one group: the reply made it a thread's first after its event was logged.
            thread: event.thread ?? logged?.thread ?? null,
            ...(logged ? { message: logged } : {}),
          };
        });

      /** A decision that failed, in the gateway's output. */
      const reportFailure = (place: string) =>
        Effect.catchCause((cause: Cause.Cause<unknown>) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => config.print("wake decision failed", { place, error: failureText(Cause.squash(cause)) })),
        );

      // Take the whole group at once, so an event that comes now starts the next group.
      const flush = (key: string) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const batch = batches.get(key);
            if (!batch) return Effect.void;
            batches.delete(key);
            const previous = lastDecision.get(key);
            const decision = Effect.gen(function* () {
              if (previous) {
                yield* Fiber.await(previous);
                // Stopped while the group before waited: these events stay undecided for the next start.
                if (stopped) return;
              }
              yield* decide(batch.events, batch.spans);
            }).pipe(reportFailure(key));
            return Effect.map(FiberSet.run(deciding, decision), (fiber) => void lastDecision.set(key, fiber));
          }),
        );

      // In the place's order: a mention or a DM that comes after the start waits for the wakes from before it.
      const redeliver = Effect.gen(function* () {
        for (const wake of yield* log.pendingWakes) {
          const key = wake.place.address;
          const previous = lastDecision.get(key);
          const fiber = yield* FiberSet.run(
            deciding,
            Effect.gen(function* () {
              if (previous) yield* Fiber.await(previous);
              yield* Effect.sleep(config.settings().debounceMs);
              if (stopped) return;
              if (!target) return yield* Effect.fail(new NoWakeTarget({ message: "no wake target" }));
              yield* handOver(target, wake);
            }).pipe(
              Effect.withSpan("wake", { root: true, attributes: { place: wake.place.address, events: wake.events.map((event) => event.id).join(","), again: true } }),
              reportFailure(key),
            ),
          );
          lastDecision.set(key, fiber);
        }
      });

      return Waker.of({
        hooks,
        redeliver,
        setTarget: (next) => {
          target = next;
          if (stopped) stopping = Deferred.makeUnsafe<void>();
          stopped = false;
        },
        ownMessage: (place, at) =>
          Effect.sync(() => {
            try {
              target?.ownMessage?.(place, at);
            } catch (error) {
              config.print("the bot could not take its own message", { place, error: message(error) });
            }
          }),
        add: (event) =>
          Effect.gen(function* () {
            if (stopped) return;
            const key = event.place ?? `${event.channel}:`;
            const now = yield* Clock.currentTimeMillis;
            const span = yield* Effect.currentSpan.pipe(Effect.option);
            let batch = batches.get(key);
            if (batch?.ids.has(event.id)) return;
            yield* attachments.start(event);
            if (!batch) batches.set(key, (batch = { events: [], ids: new Set(), spans: [], first: now }));
            batch.events.push(event);
            batch.ids.add(event.id);
            if (Option.isSome(span)) batch.spans.push(span.value);
            // A mention, a DM or an answer to the bot: someone waits for the bot, so the group is decided now, with this
            // event in it. What comes after starts the next group, and reaches the bot while it works on the place
            // (steer). Before the event's channel runs, as for events from before a start, the group waits as others do,
            // so its files can be saved.
            if (atOnce(event) && channels.running(event.channel)) {
              yield* FiberMap.remove(timers, key);
              return yield* flush(key);
            }
            const wait = debounceWait(config.settings(), batch.first, now);
            yield* FiberMap.run(timers, key, Effect.andThen(Effect.sleep(wait), flush(key)));
          }),
        stop: Effect.gen(function* () {
          stopped = true;
          yield* Deferred.succeed(stopping, undefined);
          yield* FiberMap.clear(timers);
          batches.clear();
          // A decision that waits for files gives up; its events come back on the next start, and so do the downloads.
          yield* attachments.stop;
          yield* FiberSet.awaitEmpty(deciding);
          lastDecision.clear();
        }),
      });
    }),
  );
}

const MESSAGE_KINDS = new Set(["message", "edit", "update"]);

/** Image files by their name, when the platform gives no type. */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i;

/** A file that is an image, by its type, or by its name when it has no type. */
function isImage(file: { readonly type?: string; readonly name?: string }): boolean {
  return file.type ? file.type.startsWith("image/") : IMAGE_NAME.test(file.name ?? "");
}

/** A message as the wake shows it beside an event: who wrote it and its text, as it is now. */
function shownMessage(m: LoggedMessage): MessageShown {
  return {
    fromMe: m.from_me === 1,
    text: m.text,
    ...(m.person ? { person: { address: m.person, ...(m.person_name ? { name: m.person_name } : {}) } } : {}),
    ...(m.deleted_at !== null ? { deleted: true } : {}),
  };
}

function toWakeEvent(event: UndecidedEvent, messages: ReadonlyMap<string, LoggedMessage>, threadNames: ReadonlyMap<string, string>, files: readonly WakeFile[]): WakeEvent {
  const logged = event.message ? messages.get(event.message) : undefined;
  const root = event.thread && event.thread !== event.message ? messages.get(event.thread) : undefined;
  const answered = logged?.reply_to ? messages.get(logged.reply_to) : undefined;
  const threadName = event.thread ? threadNames.get(event.thread) : undefined;
  // A message or an edit: the message's text as it is now. An update does not change the text. Other events: their own
  // text, such as a reaction's emoji.
  const text = event.kind === "message" || event.kind === "edit" ? (logged?.text ?? event.text) : event.kind === "update" ? null : event.text;
  return {
    id: event.id,
    kind: event.kind,
    ...(event.platform_event ? { platformEvent: event.platform_event } : {}),
    at: event.at,
    mentionsMe: event.mentions_me === 1,
    ...(event.message ? { message: event.message } : {}),
    ...(event.thread ? { thread: event.thread } : {}),
    ...(threadName !== undefined ? { threadName } : {}),
    ...(event.person ? { person: { address: event.person, ...(event.person_name ? { name: event.person_name } : {}) } } : {}),
    ...(text ? { text } : {}),
    ...(event.kind === "message" && logged?.edited_at != null ? { edited: true } : {}),
    ...(MESSAGE_KINDS.has(event.kind) && logged?.deleted_at != null ? { deleted: true } : {}),
    ...(root ? { threadStart: shownMessage(root) } : {}),
    ...(logged?.reply_to ? { replyTo: { message: logged.reply_to, ...(answered ? shownMessage(answered) : {}) } } : {}),
    ...(files.length ? { files } : {}),
  };
}
