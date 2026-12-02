// The interface between the gateway's waker and the judge of events that do not mention the bot. Common words only.
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";

/** Who wrote a message: the bot itself, another bot or app, or a person. */
export type AuthorKind = "me" | "bot" | "person";

/**
 * A message of the place as a person in the chat app sees it now: facts only, nothing guessed. Messages are known by
 * the ids the input gives them (m1, m2, …), in time order.
 */
export interface JudgeMessage {
  readonly id: string;
  /** One of the new events. */
  readonly new?: true;
  /** Deleted: only the first message of a thread, or a message a reply answers, is kept, as the platform keeps a place for it. */
  readonly deleted?: true;
  /** Local time, to the second, with its offset. */
  readonly time: string;
  readonly author?: string;
  readonly authorIs?: AuthorKind;
  /** In the place itself: the place's kind (channel, group, dm). */
  readonly in?: string;
  /** In a thread: the id of the thread's first message, or a thread's own id (t1, …) when that message is not shown. */
  readonly thread?: string;
  readonly threadName?: string;
  /** A message in a thread that the place shows too: the place's kind. */
  readonly alsoIn?: string;
  /** The message it answers, where the platform marks a reply: its id, or why it is not shown. */
  readonly replyTo?: string;
  readonly text?: string;
  /** Names of the people it mentions. */
  readonly mentions?: readonly string[];
  readonly files?: readonly { readonly name?: string; readonly type?: string }[];
  /** Each emoji, with who put it there. */
  readonly reactions?: Readonly<Record<string, readonly string[]>>;
  readonly edited?: true;
}

/** A new event: what happened, who did it and when; the message it is, or is about, by its id. */
export interface JudgeEvent {
  readonly what: string;
  readonly message?: string;
  readonly author: string;
  readonly time: string;
  /** The emoji of a reaction. */
  readonly emoji?: string;
  /** For an event that is about no message shown, such as a closed topic: the thread it is in, as messages give it. */
  readonly thread?: string;
  readonly threadName?: string;
  /** What the platform said, for an event that is not about a message's text (a notice, someone who joined). */
  readonly text?: string;
}

export interface JudgeInput {
  readonly name: string;
  readonly responsibilities: string;
  /** Local time, to the second, with its offset. */
  readonly now: string;
  readonly place: { readonly name: string; readonly kind: string; readonly description?: string };
  /** The place's messages a person would see around the new events, in time order, the new ones among them. */
  readonly conversation: readonly JudgeMessage[];
  readonly events: readonly JudgeEvent[];
}

export interface JudgeAnswer {
  /** Probability that the events are about what the bot is responsible for. */
  readonly related: number;
  /** Probability that the bot should respond. */
  readonly respond: number;
}

/**
 * A judgment that asking again cannot change: the judge's model refused the request as it is. tooLong: the input is
 * longer than the model takes, so the judge can be asked again with fewer messages.
 */
export class JudgeRefused extends Error {
  readonly tooLong: boolean;

  constructor(message: string, tooLong: boolean) {
    super(message);
    this.tooLong = tooLong;
  }
}

/**
 * Asks only two questions: is this about me, and do I need to respond. No urgency.
 * The judge sees what the bot is responsible for, so it knows what "about me" means.
 */
export interface Judge {
  /**
   * trace: the gateway's span for this judgment; a model request of the judge is recorded under it. Throws
   * JudgeRefused when asking again cannot change the answer.
   */
  judge(input: JudgeInput, trace?: TelemetrySpan): Promise<JudgeAnswer>;
}
