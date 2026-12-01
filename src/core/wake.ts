// The interface between the gateway core and the bot. Common words only.
import type { TelemetryCarrier, TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { Address, PersonInfo, PlaceInfo } from "./channel.ts";
import type { JudgeAnswer } from "./judge.ts";

/** A file of a message, as a wake gives it. */
export interface WakeFile {
  readonly name?: string;
  readonly type?: string;
  /** In bytes, when the platform says. */
  readonly size?: number;
  /** Where the gateway saved it on this computer. */
  readonly path?: string;
  /** Where the platform has it, when it was not saved. */
  readonly url?: string;
  /** Why it was not saved. */
  readonly error?: string;
}

/** A message the wake shows beside an event: the first message of its thread, or the message it answers. */
export interface MessageShown {
  readonly person?: PersonInfo;
  readonly fromMe: boolean;
  readonly text: string;
  readonly deleted?: boolean;
}

/**
 * One logged event the gateway tells the bot about, with what it says: the text, the first message of its thread, the
 * message it answers and its files. Earlier messages and other details are in the log.
 */
export interface WakeEvent {
  /** Row ID in the log's event table. */
  readonly id: number;
  readonly kind: string;
  readonly at: number;
  readonly message?: Address;
  readonly thread?: Address;
  /** The thread's name, for a thread that has one of its own. */
  readonly threadName?: string;
  readonly person?: PersonInfo;
  readonly mentionsMe: boolean;
  /** The message's current text for a message or an edit; the emoji for a reaction. */
  readonly text?: string;
  /** A message whose text was edited after it came: the text is the edited one. */
  readonly edited?: boolean;
  /** The message was deleted since. */
  readonly deleted?: boolean;
  /** When the message is a reply in a thread: the thread's first message, as it is now. */
  readonly threadStart?: MessageShown;
  /** Where the platform marks the message a reply: the message it answers, as it is now, when the log has it. */
  readonly replyTo?: { readonly message: Address } & Partial<MessageShown>;
  readonly files?: readonly WakeFile[];
}

/**
 * Why the gateway wakes the bot:
 * - "mention": someone @-mentioned the bot;
 * - "dm": a one-to-one DM;
 * - "relevant": the judge found it related and needing a response, or could not judge;
 * - "heard": no mention, and the bot has no judge, so every event comes to it;
 * - "interaction": someone used a button, a menu, a command or a form of the bot's (or one of its forms did not open);
 *   the platform sends these only to the bot that made them, so not through the judge, and without waiting for people
 *   to stop;
 * - "steer": new events in a place the bot works on now.
 */
export type PlaceWakeReason = "mention" | "dm" | "relevant" | "heard" | "interaction" | "steer";

export interface PlaceWake {
  /** Stable for the same events, so a repeated delivery is one wake. */
  readonly id: string;
  readonly reason: PlaceWakeReason;
  readonly place: PlaceInfo;
  readonly events: readonly WakeEvent[];
  /** The judge's answers, for "relevant", or why it failed. */
  readonly judged?: JudgeAnswer | { readonly error: string };
}

/** What the bot answers when it took a wake. */
export interface Delivered {
  /** The agent's submission for the wake. The same wake ID gives the same submission. */
  readonly submission: string;
  /** The trace context of the agent's run for it, as pi-durable stored it, also when the wake came before. */
  readonly run?: TelemetryCarrier | undefined;
}

/** What the bot works on now, for the judge. */
export interface Work {
  /** Its children that work now: each one's title, the place it works for and where in it (a message or a thread). */
  readonly children: readonly { readonly title: string; readonly place?: Address; readonly at?: Address }[];
  /** Its timed wakes to come: when (Unix ms), and the note. */
  readonly wakes: readonly { readonly due: number; readonly note: string }[];
}

/** Another bot of the same Pots home, for the judge. */
export interface Colleague {
  readonly name: string;
  /** What it is responsible for. */
  readonly responsibilities: string;
  /** Its own person in each of its channel accounts that runs. */
  readonly people: readonly Address[];
}

/** The bot, as the gateway's waker sees it. */
export interface WakeTarget {
  /** True while the bot's current work is about this place. */
  isWorkingOn(place: Address): boolean;
  /**
   * Hand the wake to the bot. Durable once it resolves. caller: the wake's span, for the agent's telemetry to link its
   * run to.
   */
  deliver(wake: PlaceWake, caller?: TelemetrySpan): Promise<Delivered>;
  /**
   * A message of the bot's own came into the log, sent by whatever way (a send, a platform call), or found again: in
   * this place, at this time (Unix ms, the platform's).
   */
  ownMessage?(place: Address, at: number): void;
  /** The bot is about to post a message in this place (see ChannelSink.sending). */
  beforeSend?(place: Address): Promise<void>;
  /** What the bot is responsible for, for the judge. */
  responsibilities(): Promise<string>;
  /** What the bot works on now, for the judge. */
  work?(): Promise<Work>;
  /** The other bots of this Pots home that run, for the judge. */
  colleagues?(): Promise<readonly Colleague[]>;
  /** The bot's name, for the judge. */
  readonly name: string;
}
