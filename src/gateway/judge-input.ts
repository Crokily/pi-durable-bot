// The judge's view of a place: its messages as a person in the chat app sees them now, and the new events. Facts from
// the log only: who wrote what and when, where it is (the place or a thread), what it answers where the platform marks
// a reply, its mentions, files, reactions and whether it was edited. Nothing is guessed.
import type { Address } from "../core/channel.ts";
import type { AuthorKind, JudgeEvent, JudgeInput, JudgeMessage, JudgePerson } from "../core/judge.ts";
import { localDayTime, localTime } from "../core/time.ts";
import type { Colleague, Work } from "../core/wake.ts";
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

/** What each kind of event is, in plain words. Other kinds are given as they are. */
const WHAT: Readonly<Record<string, string>> = {
  message: "new message",
  edit: "edited the message",
  delete: "deleted the message",
  reaction_added: "added a reaction",
  reaction_removed: "removed a reaction",
  join: "joined the place",
  leave: "left the place",
  update: "a change to the message that is not its text, such as a link preview",
  system: "a notice from the platform",
};

/** At most this many timed wakes, the soonest, and this many characters of a note or a task. */
const REMINDERS = 10;
const NOTE_CHARS = 200;

/**
 * Of an event in a thread that is not the thread's first message (a new message, an edit, a reaction): the thread, and
 * where in the log it is. The thread's earlier messages are shown with it.
 */
export function judgeInputThreads(events: readonly NewEvent[]): { thread: Address; at: number; seq: number | undefined }[] {
  return events.flatMap((event) =>
    event.thread && event.thread !== event.message?.address ? [{ thread: event.thread, at: event.at, seq: event.kind === "message" ? event.message?.seq : undefined }] : [],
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

/** The people in the messages (who wrote them, who they mention), the reactions and the events, by address. */
export function judgeInputPeople(messages: readonly LoggedMessage[], reactions: readonly LoggedReaction[], events: readonly NewEvent[]): Address[] {
  const people = [
    ...messages.flatMap((m) => [...(m.person ? [m.person] : []), ...addressList(m.mentions)]),
    ...reactions.flatMap((reaction) => (reaction.person ? [reaction.person] : [])),
    ...events.flatMap((event) => (event.person ? [event.person] : [])),
  ];
  return [...new Set(people)];
}

/**
 * The judge's input. messages: the messages to show (the place's last ones, the earlier ones of a thread an event is in,
 * those the events are about, and what judgeInputNeeds asked for), in any order and each once. A deleted one is shown only
 * where a person still sees a mark of it: as the first message of a thread, as a message a reply answers, or as one of
 * the events' own; then as deleted, with no author or text. bot.me: the bot's own person in the place's channel account;
 * bot.alsoCalled: the other names it has there. people: those judgeInputPeople gave, as the log knows them. colleagues:
 * the other bots of this Pots. work: the bot's children that work now and its timed wakes to come; places: the names of
 * the places they are for.
 */
export function judgeInput(args: {
  readonly bot: { readonly name: string; readonly responsibilities: string; readonly me?: Address | undefined; readonly alsoCalled?: readonly string[] };
  readonly now: number;
  readonly place: { readonly address: Address; readonly name: string; readonly kind: string; readonly description?: string | null };
  readonly messages: readonly LoggedMessage[];
  readonly events: readonly NewEvent[];
  readonly reactions: readonly LoggedReaction[];
  readonly people: ReadonlyMap<Address, LoggedPerson>;
  readonly threadNames: ReadonlyMap<Address, string>;
  readonly colleagues?: readonly Colleague[];
  readonly work?: Work;
  readonly places?: ReadonlyMap<Address, { readonly name: string | null; readonly kind: string | null }>;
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
      what: WHAT[event.kind] ?? event.kind,
      ...(id ? { message: id } : {}),
      ...(thread ? { thread: threadId(thread), ...(args.threadNames.has(thread) ? { threadName: args.threadNames.get(thread)! } : {}) } : {}),
      by: nameOf(event.person, event.fromMe, event.personName),
      time: localTime(event.at),
      ...(reaction && event.text ? { emoji: event.text } : {}),
      ...(!reaction && event.kind !== "message" && event.kind !== "edit" && event.text ? { text: event.text } : {}),
    };
  });

  // Who is who: the bot first, then everyone else in the order they appear.
  const colleagueOf = new Map((args.colleagues ?? []).flatMap((colleague) => colleague.people.map((person) => [person, colleague] as const)));
  const alsoCalled = unique((bot.alsoCalled ?? []).filter((name) => !sameName(name, bot.name)));
  const people = new Map<string, JudgePerson>([["me", { name: bot.name, is: "me", ...(alsoCalled.length ? { alsoCalled } : {}) }]]);
  const meet = (address: Address | null, fromMe: boolean, name: string | null | undefined, botMark: number | null | undefined) => {
    if (fromMe || (address !== null && address === bot.me)) return;
    const shownName = nameOf(address, false, name);
    const key = address ?? `name:${shownName}`;
    if (people.has(key)) return;
    const logged = address !== null ? args.people.get(address) : undefined;
    const colleague = address !== null ? colleagueOf.get(address) : undefined;
    const isBot = colleague ? 1 : (logged?.bot ?? botMark);
    const realName = logged?.real_name;
    people.set(key, {
      name: shownName,
      ...(isBot === 1 ? { is: "bot" as const } : isBot === 0 ? { is: "person" as const } : {}),
      ...(realName && !sameName(realName, shownName) ? { realName } : {}),
      ...(colleague?.responsibilities ? { responsibilities: colleague.responsibilities } : {}),
    });
  };
  for (const m of shown) {
    if (m.deleted_at === null) meet(m.person, m.from_me === 1, m.person_name, m.person_bot);
    for (const mentioned of m.deleted_at === null ? addressList(m.mentions) : []) meet(mentioned, false, undefined, undefined);
  }
  for (const reaction of args.reactions) meet(reaction.person, reaction.from_me === 1, reaction.person_name, undefined);
  for (const event of events) meet(event.person, event.fromMe, event.personName, undefined);

  const work = args.work ?? { children: [], wakes: [] };
  const tasks = work.children.map((child) => {
    const other = child.place !== undefined && child.place !== place.address ? args.places?.get(child.place) : undefined;
    const where = child.place === undefined ? undefined : child.place === place.address ? "this place" : `${other?.name ?? child.place} (${other?.kind ?? "place"})`;
    const at = child.place === place.address && child.at !== undefined ? ids.get(child.at) : undefined;
    return { task: cut(child.title), ...(where ? { place: where } : {}), ...(at ? { message: at } : {}) };
  });
  const reminders = [...work.wakes]
    .sort((a, b) => a.due - b.due)
    .slice(0, REMINDERS)
    .map((wake) => ({ due: localTime(wake.due), note: cut(wake.note) }));

  return {
    name: bot.name,
    responsibilities: bot.responsibilities,
    now: localDayTime(args.now),
    place: { name: place.name, kind: place.kind, ...(place.description ? { description: place.description } : {}) },
    people: [...people.values()],
    work: { tasks, reminders },
    conversation,
    events: judged,
  };
}

/** The same name, but for case and spaces at the ends. */
function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Names once each, as sameName compares them. */
function unique(names: readonly string[]): string[] {
  const kept: string[] = [];
  for (const name of names) if (name.trim() && !kept.some((each) => sameName(each, name))) kept.push(name.trim());
  return kept;
}

/** A note or a title on one line, cut at NOTE_CHARS. */
function cut(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > NOTE_CHARS ? `${line.slice(0, NOTE_CHARS - 1)}…` : line;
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
