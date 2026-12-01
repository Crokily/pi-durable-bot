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

/** A new event: what happened, in plain words, who did it and when; the message it is, or is about, by its id. */
export interface JudgeEvent {
  readonly what: string;
  readonly message?: string;
  /** Who did it: who wrote the message, reacted, joined… */
  readonly by: string;
  readonly time: string;
  /** The emoji of a reaction. */
  readonly emoji?: string;
  /** For an event that is about no message shown, such as a closed topic: the thread it is in, as messages give it. */
  readonly thread?: string;
  readonly threadName?: string;
  /** What the platform said, for an event that is not about a message's text (a notice, someone who joined). */
  readonly text?: string;
}

/** Someone in the conversation or the new events: who they are, as the platform and this Pots know them. */
export interface JudgePerson {
  /** As the conversation names them. */
  readonly name: string;
  readonly is?: AuthorKind;
  /** The name the platform gives as their real name, where it is another. */
  readonly realName?: string;
  /** For the bot itself: the other names its platforms give it, which people may call it by. */
  readonly alsoCalled?: readonly string[];
  /** For another bot of this Pots: what it is responsible for. */
  readonly responsibilities?: string;
}

/** What the bot works on now. */
export interface JudgeWork {
  /** Its children that work now: the task, the place it is for ("this place" or another place's name and kind), and the message it is about, by its id. */
  readonly tasks: readonly { readonly task: string; readonly place?: string; readonly message?: string }[];
  /** Its timed wakes to come, soonest first: when, and its note to itself. */
  readonly reminders: readonly { readonly due: string; readonly note: string }[];
}

export interface JudgeInput {
  readonly name: string;
  readonly responsibilities: string;
  /** Local time, to the second, with its offset and the day of the week. */
  readonly now: string;
  readonly place: { readonly name: string; readonly kind: string; readonly description?: string };
  /** Everyone in the conversation and the new events, the bot first. */
  readonly people: readonly JudgePerson[];
  readonly work: JudgeWork;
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
 * Asks only two questions: is this about me, and do I need to respond. No urgency.
 * The judge sees what the bot is responsible for, so it knows what "about me" means.
 */
export interface Judge {
  /** trace: the gateway's span for this judgment; a model request of the judge is recorded under it. */
  judge(input: JudgeInput, trace?: TelemetrySpan): Promise<JudgeAnswer>;
}
