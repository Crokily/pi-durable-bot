import { Cause, Clock, Context, Deferred, Effect, Fiber, FiberMap, FiberSet, Layer, Option, Result, type Tracer } from "effect";
import type { Address, FileInfo, Happening, Heard, LiveCalls, PlaceInfo, StoodBack, Words } from "../core/channel.ts";
import { type Judge, type JudgeAnswer, JudgeRefused } from "../core/judge.ts";
import type { MessageShown, OwnMessage, Happened, PlaceWake, PlaceWakeReason, Receipt, WakeEvent, WakeFile, WakeTarget } from "../core/wake.ts";
import { Channels } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { DeliverError, failureText, JudgeError, type LogError, message, NoWakeTarget } from "./errors.ts";
import { Attachments, filesOf, sameFile } from "./files.ts";
import { answeredNeeded, inPlaceView, judgeInput, mentionedPeople, type NewEvent, type NewImage, openThread } from "./judge-input.ts";
import { type LoggedMessage, MessageLog, onceFree, type RootlessThread, type UndecidedEvent } from "./log.ts";
import { LINK, Telemetry } from "./telemetry.ts";
import { WakeSpans } from "./tracing.ts";

export interface WakerSettings {
  readonly debounceMs: number;
  readonly debounceMaxMs: number;
  readonly judgeThreshold: number;
  readonly judgeContextMessages: number;
}

const JUDGE_IMAGES = 4;

const DATA_CHARS = 4_000;

const RECEIPT_MESSAGES = 5;

const JUDGE_RETRY_MS = [2_000, 8_000] as const;

const CALL_JUDGE_MS = 8_000;

const SINCE_IN_CALL = 200;

const CALL_CONTEXT_MESSAGES = 100;

const JUDGE_REST_MS = 30_000;

const SPEAKS_ON_MS = 10_000;

const LOOK_EVERY_MS = 200;

const LOOK_MS = 1_000;

const STOOD_BACK_THRESHOLD = 0.5;

export const DELIVER_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

export const ANSWER_KINDS: ReadonlySet<string> = new Set(["interaction", "command", "form"]);

function answersMe(event: UndecidedEvent): boolean {
  return ANSWER_KINDS.has(event.kind);
}

const within = ({ thread, message }: UndecidedEvent) => [thread, message].filter((address) => address !== null);

const known = (event: UndecidedEvent) => event.kind !== "other";

function atOnce(event: UndecidedEvent): boolean {
  return event.mentions_me === 1 || (event.place_kind === "dm" && known(event)) || answersMe(event);
}

function debounceWait(settings: Pick<WakerSettings, "debounceMs" | "debounceMaxMs">, first: number, now: number): number {
  return Math.max(0, Math.min(settings.debounceMs, first + settings.debounceMaxMs - now));
}

export interface WakerHooks {
  afterDeliver?: (wakeId: string) => void;
}

interface WaitedImage {
  readonly info: FileInfo;
  readonly image: NewImage;
}

interface AskAgain {
  readonly at: number;
  readonly stoodBackSince: number | undefined;
  readonly words: readonly string[];
}

interface Batch {
  readonly events: UndecidedEvent[];
  readonly ids: Set<number>;
  readonly spans: Tracer.AnySpan[];
  readonly first: number;
}

interface Verdict {
  readonly reason: PlaceWakeReason;
  readonly judged?: PlaceWake["judged"];
}

type Unwanted = "judge_no" | "log";

interface Held {
  readonly batch: Batch;
  readonly verdict: Verdict;
  readonly until: number;
}

export class Waker extends Context.Service<
  Waker,
  {
    setTarget(target: WakeTarget): void;
    add(event: UndecidedEvent): Effect.Effect<void>;
    ownMessage(place: Address, at: number): Effect.Effect<void>;
    readonly redeliver: Effect.Effect<void, LogError>;
    readonly hooks: WakerHooks;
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
      const lastDecision = new Map<string, Fiber.Fiber<void>>();
      const timers = yield* FiberMap.make<string>();
      const askAgain = new Map<string, AskAgain>();
      const held = new Map<string, Held>();
      const looks = yield* FiberMap.make<string>();
      let judgeFailed: { readonly at: number; readonly error: string } | undefined;
      const deciding = yield* FiberSet.make();
      let target: WakeTarget | undefined;
      let stopped = false;
      const hooks: WakerHooks = {};

      let stopping = Deferred.makeUnsafe<void>();

      const liveAt = (place: Address): LiveCalls | undefined => channels.list().find((channel) => channel.owns(place))?.live;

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
          const live = liveAt(wake.place.address);
          const back = wake.called && wake.scene?.stoodBack;
          if (live && back) yield* quietly("the bot did not come back in the call", () => live.comesBack(wake.place.address, back.since));
          live?.decided(heardIn(wake.events), true);
          yield* log.wakeDelivered(wake.id);
          if (span) wakeSpans.remember(submission, span, telemetry.spanOfCarrier(run));
          yield* Effect.annotateCurrentSpan({ reason: wake.reason, wake: wake.id, submission });
          config.print("wake", { reason: wake.reason, place: wake.place.address, events: wake.events.length });
        });

      const quietly = (what: string, work: () => Promise<void>) =>
        Effect.promise(() => work().catch((error: unknown) => config.print(what, { error: message(error) })));

      const speaksOn = (live: LiveCalls, { events }: Batch) => {
        const newest = new Map(wordsOf(events).flatMap((words) => (live.spokenAloud(words.message) ? [[words.person, words] as const] : [])));
        return Effect.promise(async () => (await Promise.all([...newest.values()].map((words) => live.speaksOn(words).catch(() => false)))).some(Boolean)).pipe(
          Effect.timeoutOrElse({ duration: LOOK_MS, orElse: () => Effect.succeed(false) }),
        );
      };

      const holdsUntil = (live: LiveCalls, { events }: Batch): number => {
        const words = wordsOf(events);
        if (!words.every(({ message }) => live.spokenAloud(message))) return -Infinity;
        return Math.min(...words.map(({ at }) => at)) + SPEAKS_ON_MS;
      };

      const takeHeld = (key: string) =>
        Effect.gen(function* () {
          const waits = held.get(key);
          held.delete(key);
          yield* FiberMap.remove(looks, key);
          return waits;
        });

      const hold = (key: string, waits: Held) =>
        Effect.gen(function* () {
          if (stopped) return;
          held.set(key, waits);
          yield* FiberMap.run(
            looks,
            key,
            Effect.gen(function* () {
              for (;;) {
                const left = waits.until - (yield* Clock.currentTimeMillis);
                if (left > 0) yield* Effect.sleep(Math.min(LOOK_EVERY_MS, left));
                const live = liveAt(key);
                if (left <= LOOK_EVERY_MS || !live || !(yield* speaksOn(live, waits.batch))) break;
              }
              yield* inTurn(
                key,
                Effect.gen(function* () {
                  const [live, next] = [liveAt(key), batches.get(key)];
                  if (stopped || held.get(key) !== waits || (live && next && hasWords(live, next))) return;
                  held.delete(key);
                  yield* decide(waits.batch, waits, true);
                }),
              );
            }),
          );
        });

      const nameSaid = (back: StoodBack | undefined, events: readonly UndecidedEvent[]) =>
        Effect.gen(function* () {
          if (!back) return false;
          for (const event of newestOfEach(events)) {
            if (event.message === null || !event.text || !back.names.some((name) => saysName(event.text!, name))) continue;
            if (((yield* log.message(event.message))?.at ?? event.at) >= back.since) return true;
          }
          return false;
        });

      const decide = (batch: Batch, before?: Held, over = false): Effect.Effect<void, NoWakeTarget | DeliverError | LogError> => {
        const all = batch.events;
        const call = all[0]!.place_kind === "call";
        const events = call ? newestOfEach(all) : all;
        return Effect.gen(function* () {
          if (!target) return yield* Effect.fail(new NoWakeTarget({ message: "no wake target" }));
          const bot = target;
          const first = events[0]!;
          const place: PlaceInfo = first.place
            ? { address: first.place, kind: first.place_kind ?? "channel", ...(first.place_name ? { name: first.place_name } : {}) }
            : { address: `${first.channel}:`, kind: "channel", name: first.channel };
          const ids = all.map((event) => event.id);
          const live = call ? liveAt(place.address) : undefined;
          yield* Effect.annotateCurrentSpan({ place: place.address, events: ids.join(",") });

          const deliver = (reason: PlaceWakeReason, decision: string, judged?: PlaceWake["judged"]) =>
            Effect.gen(function* () {
              const waits = call ? yield* takeHeld(place.address) : undefined;
              const shown = [...(waits?.batch.events ?? []), ...all];
              const came = call ? [...shown, ...takeWaitingWords(place.address, shown)] : shown;
              const events = call ? newestOfEach(came) : came;
              const ids = came.map((event) => event.id);
              const files = yield* Effect.forEach(events, (event) => attachments.files(event), { concurrency: "unbounded" });
              if (reason !== "steer" && bot.isWorkingOn(place.address)) {
                reason = "steer";
                decision = "steer";
                judged = undefined;
              }
              const [content, now] = yield* Effect.all([withContent(events, files), call ? callNow(place.address, ids) : Effect.succeed<Pick<PlaceWake, "scene" | "since">>({})], { concurrency: "unbounded" });
              const called = yield* nameSaid(now.scene?.stoodBack, came);
              const wake: PlaceWake = { id: `${reason}:${place.address}:${ids.at(-1)}`, reason, place, ...content, ...(judged ? { judged } : {}), ...now, ...(called ? { called } : {}) };
              yield* onceFree(log.recordWake(wake, ids, decision));
              yield* handOver(bot, wake);
            });

          if (before && over) return yield* deliver(before.verdict.reason, before.verdict.reason, before.verdict.judged);
          if (!call && bot.isWorkingOn(place.address)) return yield* deliver("steer", "steer");
          if (place.kind === "dm" && events.some(known)) return yield* deliver("dm", "dm");
          if (events.some((event) => event.mentions_me)) return yield* deliver("mention", "mention");
          if (events.some(answersMe)) return yield* deliver("interaction", "interaction");

          const settings = config.settings();
          const ask = (judge: Judge) =>
            askJudge(judge, bot, place, events, settings).pipe(
              Effect.tapError((failure) => Effect.sync(() => config.print("judge failed", { place: place.address, error: failureText(failure) }))),
              Effect.result,
            );
          const named = yield* nameSaid(live?.stoodBack(place.address), all);
          const unjudged = (verdict: Verdict): Verdict | Unwanted => (live?.stoodBack(place.address) ? "log" : verdict);
          const judging: Effect.Effect<Verdict | Unwanted, LogError> = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const set = config.judge();
            const judge = call && judgeFailed && now < judgeFailed.at + JUDGE_REST_MS ? undefined : set;
            let answer = judge && (yield* ask(judge));
            if (answer && Result.isSuccess(answer)) judgeFailed = undefined;
            else if (answer && call) judgeFailed = { at: now, error: failureText(answer.failure) };
            const own = call && (!answer || Result.isFailure(answer)) ? config.callJudge?.() : undefined;
            if (own) answer = yield* ask(own);
            const again = answer && Result.isSuccess(answer) ? answer.success.again : undefined;
            const back = live?.stoodBack(place.address);
            if (again) askAgain.set(place.address, { at: now + again.inMs, stoodBackSince: back?.since, words: again.words });
            else askAgain.delete(place.address);
            if (!answer) return unjudged({ reason: "heard" });
            if (Result.isFailure(answer)) return unjudged({ reason: "relevant", judged: { error: failureText(answer.failure) } });
            const { related, respond } = answer.success;
            config.print("judge", { place: place.address, events: ids.length, related, respond });
            const by = own ? { by: "own model" as const, ...(set && judgeFailed ? { judgeError: judgeFailed.error } : {}) } : {};
            const needed = back ? { ...settings, judgeThreshold: Math.max(STOOD_BACK_THRESHOLD, settings.judgeThreshold) } : settings;
            return wanted(answer.success, needed) ? { reason: "relevant", judged: { ...answer.success, ...by } } : "judge_no";
          });
          const waits = before ?? (call ? held.get(place.address) : undefined);
          const inTime = waits
            ? Effect.timeoutOrElse(judging, {
                duration: Math.max(0, waits.until - (yield* Clock.currentTimeMillis)),
                orElse: () => Effect.succeed(before?.verdict.reason === "mention" ? unjudged({ reason: "heard" }) : waits.verdict),
              })
            : judging;
          const verdict = named ? ({ reason: "mention" } as const) : yield* inTime;
          if (typeof verdict !== "string") {
            if (live) {
              const until = holdsUntil(live, batch);
              if ((yield* Clock.currentTimeMillis) < until && (yield* speaksOn(live, batch))) {
                yield* Effect.annotateCurrentSpan({ reason: "speaks on" });
                return yield* hold(place.address, { batch, verdict, until });
              }
            }
            return yield* deliver(verdict.reason, verdict.reason, verdict.judged);
          }
          if (!call && bot.isWorkingOn(place.address, events.flatMap(within))) return yield* deliver("steer", "steer");
          yield* log.setWake(ids, verdict);
          live?.decided(heardIn(events), false);
          yield* Effect.annotateCurrentSpan({ reason: verdict });
        }).pipe(
          Effect.ensuring(Effect.forEach(events, (event) => attachments.drop(event), { discard: true })),
          Effect.withSpan("wake", { root: true, links: batch.spans.map((span) => ({ span, attributes: { [LINK]: "event" } })) }),
        );
      };

      const takeWaitingWords = (key: string, shown: readonly UndecidedEvent[]): UndecidedEvent[] => {
        const batch = batches.get(key);
        if (!batch) return [];
        const live = liveAt(key);
        const aloud = ({ person, message }: UndecidedEvent) => person !== null && message !== null && live?.spokenAloud(message) === true;
        const speakers = new Set(shown.filter(aloud).map(({ person }) => person));
        const taken = batch.events.filter((event) => (event.kind === "edit" && shown.some(({ message }) => message === event.message)) || (aloud(event) && speakers.has(event.person)));
        const events = batch.events.filter((event) => !taken.includes(event));
        if (events.length) batches.set(key, { ...batch, events });
        else batches.delete(key);
        return taken;
      };

      const gathersFor = (key: string, batch: Batch, now: number): number => {
        const again = askAgain.get(key);
        if (!again || again.stoodBackSince !== liveAt(key)?.stoodBack(key)?.since) return 0;
        const said = (event: UndecidedEvent, word: string) => event.text?.toLowerCase().includes(word.toLowerCase());
        if (batch.events.some((event) => atOnce(event) || again.words.some((word) => said(event, word)))) return 0;
        return Math.max(0, again.at - now);
      };

      const callNow = (place: Address, ids: readonly number[]) =>
        Effect.gen(function* () {
          const [scene, { count, newest }] = yield* Effect.all(
            [Effect.promise(async () => liveAt(place)?.scene(place).catch(() => undefined)), log.sinceLastWake(place, ids, SINCE_IN_CALL)],
            { concurrency: "unbounded" },
          );
          const happened = newest.map((event): Happened => ({
            kind: event.kind,
            at: event.at,
            fromMe: event.from_me === 1,
            ...(event.person ? { person: { address: event.person, ...(event.person_name ? { name: event.person_name } : {}) } } : {}),
            ...(event.text !== null ? { text: event.text } : {}),
            ...(event.changed ? { changed: true as const } : {}),
          }));
          return { ...(scene ? { scene } : {}), ...(count ? { since: { count, newest: happened } } : {}) };
        });

      const askJudge = (judge: Judge, bot: WakeTarget, place: PlaceInfo, events: UndecidedEvent[], settings: WakerSettings) =>
        Effect.gen(function* () {
          const describeAll = Effect.forEach(events, describe);
          const waited = yield* judgeImages(judge, events, yield* describeAll);
          const latest: NewEvent[] = yield* describeAll;
          const images = stillThere(waited, latest);
          const limit = place.kind === "call" ? Math.max(CALL_CONTEXT_MESSAGES, settings.judgeContextMessages) : settings.judgeContextMessages;
          const forum = place.kind === "forum";
          const newest = latest.reduce((a, b) => (b.at > a.at || (b.at === a.at && (b.message?.seq ?? 0) > (a.message?.seq ?? 0)) ? b : a));
          const end = { at: newest.at, seq: newest.kind === "message" && newest.message ? newest.message.seq : Number.MAX_SAFE_INTEGER };
          const recent = yield* log.placeMessages(place.address, end, limit, forum);
          const recentRootless = yield* log.rootlessThreads(place.address, end, limit, forum);
          const open = openThread(latest);
          const targets = latest.flatMap((event) => (event.message ? [event.message] : []));
          const eventThreads = [...new Set(latest.flatMap((event) => (event.thread ? [event.thread] : [])))];
          const have = new Set(recent.map((m) => m.address));
          const older = yield* log.messages([...new Set([...targets.filter(inPlaceView).map((m) => m.address), ...eventThreads])].filter((address) => !have.has(address)));
          const top = [...recent, ...older.filter((m) => m.place === place.address && inPlaceView(m))];
          const root = open ? top.find((m) => m.address === open) : undefined;
          const threads = [...new Set([...top.flatMap((m) => (m.thread === m.address ? [m.address] : [])), ...recentRootless.map((t) => t.thread), ...eventThreads])];
          const replies = yield* log.replies(threads, end);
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
          const openReplies = replies.filter((m) => m.thread === open).length;
          const responsibilities = yield* Effect.promise(() => bot.responsibilities());
          const now = yield* Clock.currentTimeMillis;
          const build = (history: number, withImages: boolean, threadReplies = openReplies) =>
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
              threadReplies,
            });

          let history = Math.min(limit, top.length + rootless.length);
          let withImages = images.length > 0;
          let threadReplies = openReplies;
          let input = build(history, withImages);
          const shrunk = () => ({ place: place.address, history, images: withImages ? images.length : 0, ...(threadReplies < openReplies ? { thread_replies: threadReplies } : {}) });
          if (judge.fits) {
            const fits = (candidate: ReturnType<typeof build>) => Effect.promise(() => judge.fits!(candidate).catch(() => true));
            const most = (high: number, candidate: (n: number) => ReturnType<typeof build>) =>
              Effect.gen(function* () {
                if (!(yield* fits(candidate(0)))) return undefined;
                let low = 0;
                high += 1;
                while (high - low > 1) {
                  const middle = Math.floor((low + high) / 2);
                  if (yield* fits(candidate(middle))) low = middle;
                  else high = middle;
                }
                return low;
              });
            if (!(yield* fits(input))) {
              let found = false;
              for (const images of withImages ? [true, false] : [false]) {
                const fitting = yield* most(history, (n) => build(n, images));
                if (fitting === undefined) continue;
                history = fitting;
                withImages = images;
                found = true;
                break;
              }
              if (!found) {
                const fitting = yield* most(openReplies, (n) => build(0, false, n));
                if (fitting === undefined) return yield* Effect.fail(new JudgeError({ message: "the new events alone are longer than the judge's model takes", cause: undefined }));
                history = 0;
                withImages = false;
                threadReplies = fitting;
              }
              config.print("judge input too long", shrunk());
              input = build(history, withImages, threadReplies);
            }
          }
          const call = place.kind === "call";
          const waits: number[] = call ? [] : [...JUDGE_RETRY_MS];
          for (;;) {
            const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
            const judged = input;
            const ask = Effect.tryPromise({ try: () => judge.judge(judged, span && telemetry.view(span)), catch: (cause) => cause });
            const result = yield* Effect.result(
              call ? Effect.timeoutOrElse(ask, { duration: CALL_JUDGE_MS, orElse: () => Effect.fail<unknown>(new Error(`the judge did not answer within ${CALL_JUDGE_MS / 1_000} s`)) }) : ask,
            );
            if (Result.isSuccess(result)) {
              yield* Effect.annotateCurrentSpan({ related: result.success.related, respond: result.success.respond, history, images: withImages ? images.length : 0 });
              return result.success;
            }
            const failure = result.failure;
            if (failure instanceof JudgeRefused && failure.tooLong) {
              const before = JSON.stringify(input);
              let next = input;
              while ((history > 0 || withImages || threadReplies > 0) && JSON.stringify(next) === before) {
                if (history > 0) history = Math.floor(history / 2);
                else if (withImages) withImages = false;
                else threadReplies = Math.floor(threadReplies / 2);
                next = build(history, withImages, threadReplies);
              }
              if (JSON.stringify(next) !== before) {
                config.print("judge input too long", shrunk());
                input = next;
                continue;
              }
            }
            const wait = failure instanceof JudgeRefused ? undefined : waits.shift();
            if (wait === undefined) return yield* Effect.fail(new JudgeError({ message: String(failure), cause: failure }));
            yield* Effect.sleep(wait);
          }
        }).pipe(
          Effect.catchDefect((defect) => Effect.fail(new JudgeError({ message: String(defect), cause: defect }))),
          Effect.withSpan("wake.judge"),
        );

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

      const stillThere = (waited: readonly WaitedImage[], latest: readonly NewEvent[]): NewImage[] =>
        waited.flatMap(({ info, image }) => {
          const message = latest.find((event) => event.message?.address === image.message)?.message;
          if (!message || message.deleted_at !== null) return [];
          const file = filesOf({ files: message.files, message: message.address, kind: "message" })[image.file];
          return file && sameFile(file, info) ? [image] : [];
        });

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
          const place = events[0]!.place;
          const newReceipts = place ? yield* log.newReceipts(place, RECEIPT_MESSAGES) : [];
          for (const logged of yield* log.messages(newReceipts.filter((address) => !messages.has(address)))) messages.set(logged.address, logged);
          const receipts = new Map<Address, Receipt[]>();
          for (const { message, status, at } of yield* log.receipts([...new Set([...addresses, ...newReceipts])])) {
            receipts.set(message, [...(receipts.get(message) ?? []), { status, at }]);
          }
          const earlier = events[0]!.place_kind === "document" ? yield* earlierInThreads(events, messages) : new Map<number, LoggedMessage[]>();
          const wakeEvents = events.map((event, index): WakeEvent => toWakeEvent(event, messages, threadNames, receipts, files[index]!, earlier.get(event.id)));
          const quoted = new Set(wakeEvents.flatMap((event) => [event.replyTo?.message, event.threadStart && event.thread]));
          const own = newReceipts
            .filter((message) => !quoted.has(message))
            .map((message): OwnMessage => ({ message, ...(messages.get(message)?.text ? { text: messages.get(message)!.text } : {}), receipts: receipts.get(message)! }));
          return { events: wakeEvents, ...(own.length ? { receipts: own } : {}) };
        });

      const earlierInThreads = (events: readonly UndecidedEvent[], messages: ReadonlyMap<Address, LoggedMessage>) =>
        Effect.gen(function* () {
          const shown = new Set(events.map((event) => event.message));
          const earlier = new Map<number, LoggedMessage[]>();
          for (const event of events) {
            const logged = event.message ? messages.get(event.message) : undefined;
            if (!event.thread || !logged) continue;
            const before = (yield* log.replies([event.thread], logged)).filter((m) => m.deleted_at === null && !shown.has(m.address));
            for (const m of before) shown.add(m.address);
            earlier.set(event.id, before);
          }
          return earlier;
        });

      const describe = (event: UndecidedEvent): Effect.Effect<NewEvent, LogError> =>
        Effect.gen(function* () {
          const logged = event.message ? yield* log.message(event.message) : undefined;
          return {
            id: event.id,
            kind: event.kind,
            at: event.at,
            person: event.person,
            personName: event.person_name,
            fromMe: event.from_me === 1,
            text: event.text,
            ...platformData(event),
            thread: event.thread ?? logged?.thread ?? null,
            ...(logged ? { message: logged } : {}),
          };
        });

      const reportFailure = (place: string) =>
        Effect.catchCause((cause: Cause.Cause<unknown>) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => config.print("wake decision failed", { place, error: failureText(Cause.squash(cause)) })),
        );

      const inTurn = <E>(key: string, work: Effect.Effect<void, E>): Effect.Effect<void> =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const previous = lastDecision.get(key);
            const decision = Effect.gen(function* () {
              if (previous) {
                yield* Fiber.await(previous);
                if (stopped) return;
              }
              yield* work;
            }).pipe(reportFailure(key));
            return Effect.map(FiberSet.run(deciding, decision), (fiber) => void lastDecision.set(key, fiber));
          }),
        );

      const inCall = (key: string) =>
        Effect.gen(function* () {
          const newest = batches.get(key);
          if (!newest) return;
          const live = liveAt(key);
          const now = yield* Clock.currentTimeMillis;
          const wait = held.has(key) || (yield* nameSaid(live?.stoodBack(key), newest.events)) ? 0 : gathersFor(key, newest, now);
          if (wait > 0) return void (yield* FiberMap.run(timers, key, Effect.andThen(Effect.sleep(wait), flush(key))));
          yield* FiberMap.remove(timers, key);
          batches.delete(key);
          const before = live && hasWords(live, newest) ? yield* takeHeld(key) : undefined;
          yield* decide(before ? joined(before.batch, newest) : newest, before);
        });

      const flush = (key: string): Effect.Effect<void> =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const batch = batches.get(key);
            if (!batch) return Effect.void;
            if (batch.events[0]!.place_kind === "call") return inTurn(key, inCall(key));
            batches.delete(key);
            return inTurn(key, decide(batch));
          }),
        );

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
            askAgain.delete(place);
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
            if ((event.place_kind === "call" || atOnce(event)) && channels.running(event.channel)) {
              if (event.place_kind !== "call") yield* FiberMap.remove(timers, key);
              return yield* flush(key);
            }
            const wait = debounceWait(config.settings(), batch.first, now);
            yield* FiberMap.run(timers, key, Effect.andThen(Effect.sleep(wait), flush(key)));
          }),
        stop: Effect.gen(function* () {
          stopped = true;
          yield* Deferred.succeed(stopping, undefined);
          yield* FiberMap.clear(timers);
          yield* FiberMap.clear(looks);
          batches.clear();
          askAgain.clear();
          held.clear();
          yield* attachments.stop;
          yield* FiberSet.awaitEmpty(deciding);
          lastDecision.clear();
        }),
      });
    }),
  );
}

function newestOfEach(events: readonly UndecidedEvent[]): UndecidedEvent[] {
  return events.filter((event, index) => event.message === null || !events.some((other, at) => at > index && other.message === event.message));
}

const wanted = ({ related, respond }: JudgeAnswer, { judgeThreshold }: WakerSettings) => related >= judgeThreshold && respond >= judgeThreshold;

const wordsOf = (events: readonly UndecidedEvent[]): Words[] => events.flatMap(({ message, person, at }) => (message ? [{ message, at, ...(person ? { person } : {}) }] : []));

const heardIn = (events: readonly (UndecidedEvent | WakeEvent)[]): Heard[] => events.map(({ message, at }) => ({ at, ...(message ? { message } : {}) }));

const hasWords = (live: LiveCalls, { events }: Batch) => events.some(({ message }) => message !== null && live.spokenAloud(message));

const joined = (before: Batch, next: Batch): Batch => ({
  events: [...before.events, ...next.events],
  ids: new Set([...before.ids, ...next.ids]),
  spans: [...before.spans, ...next.spans],
  first: before.first,
});

const LETTER = String.raw`[[\p{L}\p{N}]--[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]]`;

const saysName = (text: string, name: string): boolean => {
  const [before, after] = [name.at(0)!, name.at(-1)!].map((edge) => new RegExp(LETTER, "v").test(edge));
  return new RegExp(`${before ? `(?<!${LETTER})` : ""}${name.replace(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`)}${after ? `(?!${LETTER})` : ""}`, "iv").test(text);
};

const MESSAGE_KINDS = new Set(["message", "edit", "update"]);

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i;

function isImage(file: { readonly type?: string; readonly name?: string }): boolean {
  return file.type ? file.type.startsWith("image/") : IMAGE_NAME.test(file.name ?? "");
}

function platformData({ data }: UndecidedEvent): { data?: string } {
  if (data === null) return {};
  return { data: data.length > DATA_CHARS ? `${data.slice(0, DATA_CHARS)}… (${data.length} characters in all)` : data };
}

function shownMessage(m: LoggedMessage, receipts: ReadonlyMap<Address, readonly Receipt[]>): MessageShown {
  const of = receipts.get(m.address);
  return {
    fromMe: m.from_me === 1,
    text: m.text,
    ...(m.person ? { person: { address: m.person, ...(m.person_name ? { name: m.person_name } : {}) } } : {}),
    ...(m.deleted_at !== null ? { deleted: true } : {}),
    ...(of ? { receipts: of } : {}),
  };
}

function toWakeEvent(
  event: UndecidedEvent,
  messages: ReadonlyMap<string, LoggedMessage>,
  threadNames: ReadonlyMap<string, string>,
  receipts: ReadonlyMap<Address, readonly Receipt[]>,
  files: readonly WakeFile[],
  earlier: readonly LoggedMessage[] = [],
): WakeEvent {
  const logged = event.message ? messages.get(event.message) : undefined;
  const root = event.thread && event.thread !== event.message ? messages.get(event.thread) : undefined;
  const answered = logged?.reply_to ? messages.get(logged.reply_to) : undefined;
  const threadName = event.thread ? threadNames.get(event.thread) : undefined;
  const quote = logged?.quote && !logged.reply_to ? (JSON.parse(logged.quote) as NonNullable<Happening["quote"]>).text : undefined;
  const text = event.kind === "message" || event.kind === "edit" ? (logged?.text ?? event.text) : event.kind === "update" ? null : event.text;
  return {
    id: event.id,
    kind: event.kind,
    at: event.at,
    mentionsMe: event.mentions_me === 1,
    ...(event.message ? { message: event.message } : {}),
    ...(event.thread ? { thread: event.thread } : {}),
    ...(threadName !== undefined ? { threadName } : {}),
    ...(event.person ? { person: { address: event.person, ...(event.person_name ? { name: event.person_name } : {}) } } : {}),
    ...(text ? { text } : {}),
    ...platformData(event),
    ...(event.kind === "message" && logged?.edited_at != null ? { edited: true } : {}),
    ...(MESSAGE_KINDS.has(event.kind) && logged?.deleted_at != null ? { deleted: true } : {}),
    ...(root ? { threadStart: shownMessage(root, receipts) } : {}),
    ...(earlier.length ? { earlier: earlier.map((m) => ({ ...shownMessage(m, receipts), at: m.at })) } : {}),
    ...(quote ? { quote } : {}),
    ...(logged?.reply_to ? { replyTo: { message: logged.reply_to, ...(answered ? shownMessage(answered, receipts) : {}) } } : {}),
    ...(files.length ? { files } : {}),
  };
}
