// The interface between the gateway's waker and the judge of events that do not mention the bot. Common words only.
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";

/** Who wrote a message: the bot itself, another bot or app, or a person. */
export type AuthorKind = "me" | "bot" | "person";

/** A file of a message, as the app shows it: its name, type and size, and the image itself when the judge is given it. */
export interface JudgeFile {
  readonly name?: string;
  readonly type?: string;
  /** In words, such as "120 KB". */
  readonly size?: string;
  /** The image's index in JudgeInput.images, when the judge is given the image itself. */
  readonly image?: number;
}

/** A link preview, as the app shows it under a message. */
export interface JudgePreview {
  readonly site?: string;
  readonly title?: string;
  readonly text?: string;
  readonly url?: string;
}

/**
 * A message as a person in the chat app sees it now: facts only, nothing guessed. Messages are known by the ids the input
 * gives them (m1, m2, …).
 */
export interface JudgeMessage {
  readonly id: string;
  /** One of the new events: the app's "new" mark, wherever the message is. */
  readonly new?: true;
  /** Came after the bot last saw the place (its last wake there, or its own last message, reaction or edit there). */
  readonly unread?: true;
  /** Deleted, where the app keeps a mark of it: a thread's first message with replies left, or the line the platform shows in its place. */
  readonly deleted?: true;
  /** The local date and time, to the minute, as the app shows it. */
  readonly time: string;
  readonly author?: string;
  readonly authorIs?: AuthorKind;
  /** For a deleted message: the line the platform shows in its place after the author's name, such as "recalled a message". */
  readonly notice?: string;
  /** The thread's name, on the first message of a thread that has one (a forum post, a named thread). */
  readonly threadName?: string;
  /** In the place view: a reply in a thread that is also sent to the place, with the id of the thread's first message. */
  readonly replyInThreadOf?: string;
  /** In a thread: a reply that is also sent to the place. */
  readonly alsoSentToPlace?: true;
  /** The line the app draws above a reply that answers another message: its id when shown, author and start of its text. */
  readonly quote?: { readonly id?: string; readonly author?: string; readonly text?: string; readonly deleted?: true; readonly notInLog?: true };
  /** Forwarded from elsewhere: where from, when the platform says ("" when it does not). */
  readonly forwardedFrom?: string;
  /** The text: either whole, or, when it quotes lines ("> "), its own words and the quotes in order, every word kept. */
  readonly text?: string;
  readonly parts?: readonly ({ readonly text: string } | { readonly quote: string })[];
  /** Names of the people it mentions. */
  readonly mentions?: readonly string[];
  readonly files?: readonly JudgeFile[];
  readonly previews?: readonly JudgePreview[];
  /** Each emoji, with who put it there. */
  readonly reactions?: Readonly<Record<string, readonly string[]>>;
  readonly edited?: true;
  /** Under a message that starts a thread: how many replies, who wrote them, the last one's time; open: the thread is the open thread pane. */
  readonly replies?: { readonly count: number; readonly by: readonly string[]; readonly last: string; readonly open?: true };
  /** The thread's replies, expanded under its first message as a person who read them remembers them (not the open thread). */
  readonly threadReplies?: readonly JudgeItem[];
}

/** A line the app shows between messages: someone joined or left, a pin, a new name, a thread that started. */
export interface JudgeNotice {
  readonly time: string;
  readonly notice: string;
}

/** A thread whose first message the log does not have, such as a topic or a thread started without a message. */
export interface JudgeThread {
  /** Its own id (t1, …): what events and the pane call it. */
  readonly id: string;
  readonly time: string;
  readonly threadName?: string;
  readonly firstMessage: "not in the log";
  readonly replies: { readonly count: number; readonly by: readonly string[]; readonly last: string; readonly open?: true };
  readonly threadReplies?: readonly JudgeItem[];
}

export type JudgeItem = JudgeMessage | JudgeNotice | JudgeThread;

/** A new event: what happened, where, who did it and when; the message it is, or is about, by its id. */
export interface JudgeEvent {
  readonly what: string;
  readonly message?: string;
  /** "place view", "thread pane (thread of m5)", or "thread of m3" (expanded in the place view). */
  readonly where: string;
  readonly author: string;
  readonly time: string;
  /** The emoji of a reaction. */
  readonly emoji?: string;
  /** What the platform said, for an event that is not about a message's text (a notice, someone who joined). */
  readonly text?: string;
}

/** An image of a message, saved on this computer, that the judge may look at. */
export interface JudgeImageFile {
  readonly path: string;
  readonly type?: string;
  readonly name?: string;
}

export interface JudgeInput {
  readonly name: string;
  readonly responsibilities: string;
  /** The local date and time, to the minute. */
  readonly now: string;
  readonly place: { readonly name: string; readonly kind: string; readonly description?: string };
  /**
   * The place's main view, as the app shows it: its own messages in the order they were posted (in a forum, its threads by
   * last activity), the lines between them, and under each message that starts a thread its replies, expanded.
   */
  readonly placeView: readonly JudgeItem[];
  /** The open thread, as the app's thread pane: the thread of the newest event that is in one, its first message and all replies. */
  readonly threadPane?: { readonly firstMessage: JudgeMessage | JudgeThread; readonly replies: readonly JudgeItem[] };
  readonly events: readonly JudgeEvent[];
  /** Images of the new messages that the judge may look at; files point to them by index. */
  readonly images?: readonly JudgeImageFile[];
}

export interface JudgeAnswer {
  /** Probability that the events are about what the bot is responsible for. */
  readonly related: number;
  /** Probability that the bot should respond or act. */
  readonly respond: number;
}

/**
 * A judgment that asking again cannot change: the judge's model refused the request as it is. tooLong: the input is
 * longer than the model takes, so the judge can be asked again with less of it.
 */
export class JudgeRefused extends Error {
  readonly tooLong: boolean;

  constructor(message: string, tooLong: boolean) {
    super(message);
    this.tooLong = tooLong;
  }
}

/**
 * Asks only two questions: is this about me, and do I need to respond or act. No urgency.
 * The judge sees what the bot is responsible for, so it knows what "about me" means.
 */
export interface Judge {
  /**
   * trace: the gateway's span for this judgment; a model request of the judge is recorded under it. Throws
   * JudgeRefused when asking again cannot change the answer.
   */
  judge(input: JudgeInput, trace?: TelemetrySpan): Promise<JudgeAnswer>;
  /** Whether the judge's model takes images. Without this, the judge is given none. */
  takesImages?(): Promise<boolean>;
  /**
   * Whether the input, with its images as the model is given them, fits what the judge's model takes: estimated before it
   * is sent. Without this, every input is sent, and the judge says when one is too long (JudgeRefused).
   */
  fits?(input: JudgeInput): Promise<boolean>;
}
