// The judge's view of a place: its messages as a person in the chat app sees them now, and the new events. Facts from
// the log only: who wrote what and when, where it is (the place or a thread), what it answers where the platform marks
// a reply, its mentions, files, reactions and whether it was edited. Nothing is guessed.
import type { Address } from "../core/channel.ts";
import type { AuthorKind, JudgeEvent, JudgeInput, JudgeMessage } from "../core/judge.ts";
import { localTime } from "../core/time.ts";
import type { LoggedMessage, LoggedPerson, LoggedReaction } from "./log.ts";

/** A new event, with the logged message it is, or is about, as it is now. */
export interface NewEvent {
  readonly kind: string;
  readonly at: number;
  readonly person: string | null;
  readonly personName: string | null;
  readonly fromMe: boolean;
  readonly text: string | null;
  readonly thread: string | null;
  readonly message?: LoggedMessage;
}

/** What reply_to says when the log does not have the message a reply answers. */
export const ANSWERED_NOT_AVAILABLE = "a message that is not available";

/** Of a new message in a thread: the thread, and where in the log it is. Its earlier messages are shown with it. */
export function judgeInputThreads(events: readonly NewEvent[]): { thread: Address; at: number; seq: number | undefined }[] {
  return events.flatMap((event) =>
    event.kind === "message" && event.thread && event.thread !== event.message?.address ? [{ thread: event.thread, at: event.at, seq: event.message?.seq }] : [],
  );
}

/**
 * The addresses the input needs beyond the messages it has: the first message of each thread a message or an event is
 * in, and each message a reply answers.
 */
export function judgeInputNeeds(messages: readonly LoggedMessage[], events: readonly NewEvent[] = []): Address[] {
  const have = new Set(messages.map((m) => m.address));
  const need = new Set<Address>();
  for (const m of messages) {
    if (m.thread && m.thread !== m.address) need.add(m.thread);
    if (m.reply_to) need.add(m.reply_to);
  }
  for (const event of events) if (event.thread) need.add(event.thread);
  return [...need].filter((address) => !have.has(address));
}

/** The threads the messages and the events are in, for their names. */
export function judgeInputThreadList(messages: readonly LoggedMessage[], events: readonly NewEvent[]): Address[] {
  return [...new Set([...messages.map((m) => m.thread), ...events.map((event) => event.thread)].filter((thread): thread is Address => thread !== null))];
}

/** The people the messages mention, by address. */
export function judgeInputMentions(messages: readonly LoggedMessage[]): Address[] {
  return [...new Set(messages.flatMap((m) => addressList(m.mentions)))];
}

/**
 * The judge's input. messages: the messages to show (the place's last ones, the earlier ones of a new message's thread,
 * those the events are about, and what judgeInputNeeds asked for), in any order and each once. A deleted one is shown only
 * where a person still sees a mark of it: as the first message of a thread, as a message a reply answers, or as one of
 * the events' own; then as deleted, with no author or text. me: the bot's own person in the place's channel account.
 */
export function judgeInput(args: {
  readonly bot: { readonly name: string; readonly responsibilities: string; readonly me?: Address | undefined };
  readonly now: number;
  readonly place: { readonly name: string; readonly kind: string; readonly description?: string | null };
  readonly messages: readonly LoggedMessage[];
  readonly events: readonly NewEvent[];
  readonly reactions: readonly LoggedReaction[];
  readonly people: ReadonlyMap<Address, LoggedPerson>;
  readonly threadNames: ReadonlyMap<Address, string>;
}): JudgeInput {
  const { bot, place, events } = args;
  const byAddress = new Map(args.messages.map((m) => [m.address, m]));
  const ofEvents = new Set(events.flatMap((event) => (event.message ? [event.message.address] : [])));
  const isNew = new Set(events.flatMap((event) => (event.kind === "message" && event.message ? [event.message.address] : [])));
  for (const event of events) if (event.message && !byAddress.has(event.message.address)) byAddress.set(event.message.address, event.message);

  // What a person sees of a deleted message: the place a thread's first message or an answered message keeps, or one of
  // the events' own. Others are gone.
  const marked = new Set<Address>();
  for (const m of byAddress.values()) {
    if (m.deleted_at !== null) continue;
    if (m.thread && m.thread !== m.address) marked.add(m.thread);
    if (m.reply_to) marked.add(m.reply_to);
  }
  const shown = [...byAddress.values()]
    .filter((m) => m.deleted_at === null || marked.has(m.address) || ofEvents.has(m.address))
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
  const ids = new Map(shown.map((m, i) => [m.address, `m${i + 1}`]));
  // A thread whose first message is not shown has an id of its own.
  const threadIds = new Map<Address, string>();
  const threadId = (thread: Address) => {
    const id = ids.get(thread) ?? threadIds.get(thread);
    if (id !== undefined) return id;
    const own = `t${threadIds.size + 1}`;
    threadIds.set(thread, own);
    return own;
  };

  const nameOf = (address: Address | null, fromMe: boolean, name?: string | null) =>
    fromMe || (address !== null && address === bot.me) ? bot.name : (name ?? (address !== null ? args.people.get(address)?.name : undefined) ?? address ?? "unknown");
  const reactions = new Map<Address, Record<string, string[]>>();
  for (const reaction of args.reactions) {
    let of = reactions.get(reaction.message);
    if (!of) reactions.set(reaction.message, (of = {}));
    (of[reaction.emoji] ??= []).push(nameOf(reaction.person, reaction.from_me === 1, reaction.person_name));
  }

  const conversation = shown.map((m): JudgeMessage => {
    const id = ids.get(m.address)!;
    const where =
      m.thread && m.thread !== m.address
        ? {
            thread: threadId(m.thread),
            ...(args.threadNames.has(m.thread) ? { threadName: args.threadNames.get(m.thread)! } : {}),
            ...(m.also_in_place ? { alsoIn: place.kind } : {}),
          }
        : { in: place.kind };
    if (m.deleted_at !== null) return { id, ...(isNew.has(m.address) ? { new: true as const } : {}), deleted: true, time: localTime(m.at), ...where };
    const authorIs: AuthorKind | undefined = m.from_me ? "me" : m.person_bot === 1 ? "bot" : m.person_bot === 0 ? "person" : undefined;
    const mentions = addressList(m.mentions).map((address) => nameOf(address, false));
    const files = fileList(m.files);
    const reacted = reactions.get(m.address);
    return {
      id,
      ...(isNew.has(m.address) ? { new: true as const } : {}),
      time: localTime(m.at),
      author: nameOf(m.person, m.from_me === 1, m.person_name),
      ...(authorIs ? { authorIs } : {}),
      ...where,
      ...(m.reply_to ? { replyTo: ids.get(m.reply_to) ?? ANSWERED_NOT_AVAILABLE } : {}),
      text: m.text,
      ...(mentions.length ? { mentions } : {}),
      ...(files.length ? { files } : {}),
      ...(reacted ? { reactions: reacted } : {}),
      ...(m.edited_at !== null ? { edited: true as const } : {}),
    };
  });

  const judged = events.map((event): JudgeEvent => {
    const id = event.message ? ids.get(event.message.address) : undefined;
    const reaction = event.kind === "reaction_added" || event.kind === "reaction_removed";
    // An event about no message shown, such as a topic that was closed, still says which thread it is in.
    const thread = !id && event.thread ? event.thread : undefined;
    return {
      what: event.kind,
      ...(id ? { message: id } : {}),
      ...(thread ? { thread: threadId(thread), ...(args.threadNames.has(thread) ? { threadName: args.threadNames.get(thread)! } : {}) } : {}),
      author: nameOf(event.person, event.fromMe, event.personName),
      time: localTime(event.at),
      ...(reaction && event.text ? { emoji: event.text } : {}),
      ...(!reaction && event.kind !== "message" && event.kind !== "edit" && event.text ? { text: event.text } : {}),
    };
  });

  return {
    name: bot.name,
    responsibilities: bot.responsibilities,
    now: localTime(args.now),
    place: { name: place.name, kind: place.kind, ...(place.description ? { description: place.description } : {}) },
    conversation,
    events: judged,
  };
}

/**
 * The input with its oldest messages left out, for a judge whose model said the input is longer than it takes, as a
 * person sees the latest messages and scrolls up for earlier ones. At least a quarter of the conversation's size goes.
 * The new events' messages stay, and the first message of the thread an event about no message shown is in, and so does
 * each message that a message that stays is in (the first message of its thread) or answers. Undefined when no message can go.
 */
export function withFewerMessages(input: JudgeInput): JudgeInput | undefined {
  const size = (m: JudgeMessage) => JSON.stringify(m).length;
  const total = input.conversation.reduce((sum, m) => sum + size(m), 0);
  const ofEvents = input.events.flatMap((event) => [event.message, event.thread].filter((id): id is string => id !== undefined));
  const kept = [...input.conversation];
  let removed = 0;
  while (removed < total / 4) {
    const needed = new Set([...ofEvents, ...kept.flatMap((m) => [m.thread, m.replyTo].filter((id): id is string => id !== undefined))]);
    const oldest = kept.findIndex((m) => !m.new && !needed.has(m.id));
    if (oldest < 0) break;
    removed += size(kept[oldest]!);
    kept.splice(oldest, 1);
  }
  return removed > 0 ? { ...input, conversation: kept } : undefined;
}

/** A JSON list of addresses from the log, such as mentions. */
function addressList(json: string | null): Address[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json) as unknown;
    return Array.isArray(list) ? list.filter((each): each is string => typeof each === "string") : [];
  } catch {
    return [];
  }
}

/** The name and type of each file, from the log's JSON. */
function fileList(json: string | null): { name?: string; type?: string }[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json) as unknown;
    if (!Array.isArray(list)) return [];
    return list.map((file: { name?: unknown; type?: unknown }) => ({
      ...(typeof file?.name === "string" ? { name: file.name } : {}),
      ...(typeof file?.type === "string" ? { type: file.type } : {}),
    }));
  } catch {
    return [];
  }
}
