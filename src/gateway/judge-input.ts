// The judge's view of a place, as a person sees it in the chat app when the new events come: the place's main view (its
// own messages in the order they were posted, each thread's replies expanded under its first message, the lines between
// them) and the open thread (the newest event's thread, its first message and all replies). Every new message carries the
// "new" mark wherever it is; messages that came after the bot last saw the place are unread. Facts from the log only:
// who wrote what and when, quotes, forwards, mentions, files, link previews, reactions, edits. Nothing is guessed.
import type { Address } from "../core/channel.ts";
import type { AuthorKind, JudgeEvent, JudgeFile, JudgeImageFile, JudgeInput, JudgeItem, JudgeMessage, JudgeNotice, JudgePreview, JudgeThread } from "../core/judge.ts";
import { localMinute } from "../core/time.ts";
import type { LoggedMessage, LoggedNotice, LoggedPerson, LoggedReaction, RootlessThread } from "./log.ts";

/** A new event, with the logged message it is, or is about, as it is now. */
export interface NewEvent {
  readonly id?: number;
  readonly kind: string;
  readonly at: number;
  readonly person: string | null;
  readonly personName: string | null;
  readonly fromMe: boolean;
  readonly text: string | null;
  readonly thread: string | null;
  readonly message?: LoggedMessage;
}

/** An image of a new message that the judge may look at: the message, which of its files, and where it is saved. */
export interface NewImage extends JudgeImageFile {
  readonly message: Address;
  readonly file: number;
}

/** How much of a quoted message's text the line above a reply shows. */
const QUOTE_CHARS = 80;

/** The open thread: the thread of the newest event that is in one. */
export function openThread(events: readonly NewEvent[]): Address | undefined {
  return [...events].sort((a, b) => b.at - a.at).find((event) => event.thread !== null)?.thread ?? undefined;
}

/** The messages replies answer, by address, that the input shows a quote line for and that are not among `have`. */
export function answeredNeeded(messages: readonly LoggedMessage[]): Address[] {
  const have = new Set(messages.map((m) => m.address));
  return [...new Set(messages.flatMap((m) => (m.reply_to && !have.has(m.reply_to) ? [m.reply_to] : [])))];
}

/** The people the messages mention, by address. */
export function mentionedPeople(messages: readonly LoggedMessage[]): Address[] {
  return [...new Set(messages.flatMap((m) => addressList(m.mentions)))];
}

/**
 * The judge's input. top: the place's own messages (LogService.placeMessages), rootless: its threads whose first message
 * the log does not have, together at most `limit` items; replies: the replies of every thread shown; root: the open
 * thread's first message when it is not among top; answered: the messages replies answer that are not shown; unread: the
 * messages that came after the bot last saw the place; images: images of the new messages the judge may look at.
 * me: the bot's own person in the place's channel account.
 */
export function judgeInput(args: {
  readonly bot: { readonly name: string; readonly responsibilities: string; readonly me?: Address | undefined };
  readonly now: number;
  readonly place: { readonly name: string; readonly kind: string; readonly description?: string | null };
  readonly limit: number;
  readonly top: readonly LoggedMessage[];
  readonly rootless: readonly RootlessThread[];
  readonly replies: readonly LoggedMessage[];
  readonly root?: LoggedMessage | undefined;
  readonly answered: readonly LoggedMessage[];
  readonly notices: readonly LoggedNotice[];
  readonly events: readonly NewEvent[];
  readonly unread: ReadonlySet<Address>;
  readonly reactions: readonly LoggedReaction[];
  readonly people: ReadonlyMap<Address, LoggedPerson>;
  readonly threadNames: ReadonlyMap<Address, string>;
  readonly images?: readonly NewImage[];
}): JudgeInput {
  const { bot, place, events } = args;
  const forum = place.kind === "forum";
  const open = openThread(events);
  const isNew = new Set(events.flatMap((event) => (event.kind === "message" && event.message ? [event.message.address] : [])));

  const repliesOf = new Map<Address, LoggedMessage[]>();
  const seen = new Set<Address>();
  for (const reply of args.replies) {
    if (!reply.thread || seen.has(reply.address)) continue;
    seen.add(reply.address);
    let list = repliesOf.get(reply.thread);
    if (!list) repliesOf.set(reply.thread, (list = []));
    list.push(reply);
  }
  const live = (thread: Address) => (repliesOf.get(thread) ?? []).filter((m) => m.deleted_at === null);
  const lastActivity = (m: LoggedMessage) => Math.max(m.at, ...(m.thread === m.address ? live(m.address).map((r) => r.at) : []));

  // The place view's items, at most `limit`: the place's messages and the threads that have no first message in the log,
  // in the order the app lists them.
  type Top = { readonly kind: "message"; readonly m: LoggedMessage; readonly at: number } | { readonly kind: "thread"; readonly t: RootlessThread; readonly at: number };
  const tops: Top[] = [
    ...args.top.map((m): Top => ({ kind: "message", m, at: forum ? lastActivity(m) : m.at })),
    ...args.rootless.map((t): Top => ({ kind: "thread", t, at: forum ? t.last : t.first })),
  ]
    .sort((a, b) => a.at - b.at || (a.kind === "message" && b.kind === "message" ? a.m.seq - b.m.seq : 0))
    .slice(-Math.max(1, args.limit));

  // Ids in reading order: each item, then the replies expanded under it; then the open thread.
  const ids = new Map<Address, string>();
  const threadIds = new Map<Address, string>();
  const idOf = (m: LoggedMessage) => {
    if (!ids.has(m.address)) ids.set(m.address, `m${ids.size + 1}`);
    return ids.get(m.address)!;
  };
  const threadId = (thread: Address) => {
    if (!threadIds.has(thread)) threadIds.set(thread, `t${threadIds.size + 1}`);
    return threadIds.get(thread)!;
  };
  for (const top of tops) {
    if (top.kind === "message") {
      idOf(top.m);
      if (top.m.thread === top.m.address && top.m.address !== open) for (const r of repliesOf.get(top.m.address) ?? []) idOf(r);
    } else {
      threadId(top.t.thread);
      if (top.t.thread !== open) for (const r of repliesOf.get(top.t.thread) ?? []) idOf(r);
    }
  }
  const root = open ? (args.top.find((m) => m.address === open) ?? args.root) : undefined;
  if (open) {
    if (root) idOf(root);
    else threadId(open);
    for (const r of repliesOf.get(open) ?? []) idOf(r);
  }
  const answered = new Map(args.answered.map((m) => [m.address, m]));
  for (const m of [...args.top, ...args.replies, ...(args.root ? [args.root] : [])]) answered.set(m.address, m);

  const nameOf = (address: Address | null, fromMe: boolean, name?: string | null) =>
    fromMe || (address !== null && address === bot.me) ? bot.name : (name ?? (address !== null ? args.people.get(address)?.name : undefined) ?? address ?? "unknown");
  const reactions = new Map<Address, Record<string, string[]>>();
  for (const reaction of args.reactions) {
    let of = reactions.get(reaction.message);
    if (!of) reactions.set(reaction.message, (of = {}));
    (of[reaction.emoji] ??= []).push(nameOf(reaction.person, reaction.from_me === 1, reaction.person_name));
  }
  const images = args.images ?? [];

  const summary = (thread: Address, isOpen: boolean) => {
    const replies = live(thread);
    if (replies.length === 0) return undefined;
    return {
      count: replies.length,
      by: [...new Set(replies.map((r) => nameOf(r.person, r.from_me === 1, r.person_name)))],
      last: localMinute(replies.at(-1)!.at),
      ...(isOpen ? { open: true as const } : {}),
    };
  };
  const noticeOf = (n: LoggedNotice): JudgeNotice => ({ time: localMinute(n.at), notice: noticeText(n, nameOf(n.person, n.from_me === 1, n.person_name)) });
  // A thread's lines in order: its replies and its notices.
  const threadLines = (thread: Address): JudgeItem[] =>
    [
      ...(repliesOf.get(thread) ?? []).map((r) => ({ at: r.at, item: view(r, true) })),
      ...args.notices.filter((n) => n.thread === thread).map((n) => ({ at: n.at, item: noticeOf(n) as JudgeItem })),
    ]
      .sort((a, b) => a.at - b.at)
      .map((line) => line.item);

  function view(m: LoggedMessage, inThread: boolean): JudgeMessage {
    const id = idOf(m);
    const marks = { ...(isNew.has(m.address) ? { new: true as const } : args.unread.has(m.address) ? { unread: true as const } : {}) };
    const starts = !inThread && m.thread === m.address;
    const replies = starts ? summary(m.address, m.address === open) : undefined;
    const expanded = replies && !replies.open ? threadLines(m.address) : undefined;
    const thread = {
      ...(replies ? { replies } : {}),
      ...(expanded?.length ? { threadReplies: expanded } : {}),
    };
    if (m.deleted_at !== null) {
      // Where the app draws a line in its place, it names who wrote it ("Alice recalled a message").
      const line = m.deleted_text ? { author: nameOf(m.person, m.from_me === 1, m.person_name), notice: m.deleted_text } : {};
      return { id, ...marks, deleted: true, time: localMinute(m.at), ...line, ...thread };
    }
    const authorIs: AuthorKind | undefined = m.from_me ? "me" : m.person_bot === 1 ? "bot" : m.person_bot === 0 ? "person" : undefined;
    const threadName = m.thread === m.address && !inThread ? args.threadNames.get(m.address) : undefined;
    const quote = m.reply_to || m.quote ? quoteLine(m) : undefined;
    const mentions = addressList(m.mentions).map((address) => nameOf(address, false));
    const files = fileList(m.files).map((file, index): JudgeFile => {
      const image = images.findIndex((each) => each.message === m.address && each.file === index);
      return { ...file, ...(image >= 0 ? { image } : {}) };
    });
    const previews = previewList(m.previews);
    const reacted = reactions.get(m.address);
    const parts = quoteParts(m.text);
    return {
      id,
      ...marks,
      time: localMinute(m.at),
      author: nameOf(m.person, m.from_me === 1, m.person_name),
      ...(authorIs ? { authorIs } : {}),
      ...(threadName !== undefined ? { threadName } : {}),
      ...(m.also_in_place && m.thread && m.thread !== m.address && !inThread ? { replyInThreadOf: ids.get(m.thread) ?? threadIds.get(m.thread) ?? "an earlier message" } : {}),
      ...(m.also_in_place && inThread ? { alsoSentToPlace: true as const } : {}),
      ...(quote ? { quote } : {}),
      ...(m.forwarded_from !== null ? { forwardedFrom: m.forwarded_from } : {}),
      ...(parts ? { parts } : { text: m.text }),
      ...(mentions.length ? { mentions } : {}),
      ...(files.length ? { files } : {}),
      ...(previews.length ? { previews } : {}),
      ...(reacted ? { reactions: reacted } : {}),
      ...(m.edited_at !== null ? { edited: true as const } : {}),
      ...thread,
    };
  }

  /** The line above a reply: as the reply carries it, else from the answered message the log has. */
  function quoteLine(m: LoggedMessage): NonNullable<JudgeMessage["quote"]> {
    const answer = m.reply_to ? answered.get(m.reply_to) : undefined;
    const shown = m.reply_to ? ids.get(m.reply_to) : undefined;
    const carried = parseQuote(m.quote);
    if (answer && answer.deleted_at === null && !carried?.text) {
      return { ...(shown ? { id: shown } : {}), author: nameOf(answer.person, answer.from_me === 1, answer.person_name), text: start(answer.text) };
    }
    if (carried) return { ...(shown ? { id: shown } : {}), ...carried, ...(carried.text !== undefined ? { text: carried.text } : {}) };
    if (answer) return { ...(shown ? { id: shown } : {}), deleted: true };
    return { notInLog: true };
  }

  function rootless(t: Address, isOpen: boolean, at: number): JudgeThread {
    const replies = summary(t, isOpen) ?? { count: 0, by: [], last: localMinute(at), ...(isOpen ? { open: true as const } : {}) };
    const expanded = !isOpen ? threadLines(t) : [];
    const name = args.threadNames.get(t);
    return {
      id: threadId(t),
      time: localMinute(at),
      ...(name !== undefined ? { threadName: name } : {}),
      firstMessage: "not in the log",
      replies,
      ...(expanded.length ? { threadReplies: expanded } : {}),
    };
  }

  const shownThreads = new Set([
    ...tops.flatMap((top) => (top.kind === "message" ? (top.m.thread === top.m.address ? [top.m.address] : []) : [top.t.thread])),
    ...(open ? [open] : []),
  ]);
  const placeLines = [
    ...tops.map((top) => (top.kind === "message" ? { at: top.at, item: view(top.m, false) as JudgeItem } : { at: top.at, item: rootless(top.t.thread, top.t.thread === open, top.t.first) as JudgeItem })),
    ...args.notices.filter((n) => n.thread === null || !shownThreads.has(n.thread)).map((n) => ({ at: n.at, item: noticeOf(n) as JudgeItem })),
  ].sort((a, b) => a.at - b.at);
  // The lines before the first item are of a part of the place that is not shown.
  const first = placeLines.findIndex((line) => !("notice" in line.item) || "id" in line.item);
  const placeView = placeLines.slice(Math.max(0, first)).map((line) => line.item);

  const threadPane = open
    ? { firstMessage: root ? view(root, true) : rootless(open, true, (repliesOf.get(open) ?? [])[0]?.at ?? events[0]!.at), replies: threadLines(open) }
    : undefined;

  const judged = events.map((event): JudgeEvent => {
    const id = event.message ? ids.get(event.message.address) : undefined;
    const reaction = event.kind === "reaction_added" || event.kind === "reaction_removed";
    const of = event.thread ? (ids.get(event.thread) ?? threadIds.get(event.thread) ?? "a message not shown") : undefined;
    return {
      what: event.kind,
      ...(id ? { message: id } : {}),
      where: event.thread ? (event.thread === open ? `thread pane (thread of ${of})` : `thread of ${of}`) : "place view",
      author: nameOf(event.person, event.fromMe, event.personName),
      time: localMinute(event.at),
      ...(reaction && event.text ? { emoji: event.text } : {}),
      ...(!reaction && event.kind !== "message" && event.kind !== "edit" && event.text ? { text: event.text } : {}),
    };
  });

  return {
    name: bot.name,
    responsibilities: bot.responsibilities,
    now: localMinute(args.now),
    place: { name: place.name, kind: place.kind, ...(place.description ? { description: place.description } : {}) },
    placeView,
    ...(threadPane ? { threadPane } : {}),
    events: judged,
    ...(images.length ? { images: images.map(({ path, type, name }) => ({ path, ...(type ? { type } : {}), ...(name ? { name } : {}) })) } : {}),
  };
}

/**
 * The input with its oldest place-view items left out, for a judge whose model said the input is longer than it takes, as
 * a person does not scroll that far up: each with the replies expanded under it, and the lines before the first item
 * left. At least an eighth of the place view's size goes. The open thread and its first message stay, and so do the new
 * messages and the threads they are in. When nothing more can go, the images go. Undefined when nothing can go.
 */
export function withFewerMessages(input: JudgeInput): JudgeInput | undefined {
  const size = (item: JudgeItem) => JSON.stringify(item).length;
  const total = input.placeView.reduce((sum, item) => sum + size(item), 0);
  const isLine = (item: JudgeItem) => "notice" in item && !("id" in item);
  const keeps = (item: JudgeItem) => {
    const shown = item as JudgeMessage | JudgeThread;
    return "new" in shown || shown.replies?.open === true || (shown.threadReplies ?? []).some((reply) => "new" in reply);
  };
  const kept = [...input.placeView];
  let removed = 0;
  while (removed < total / 8) {
    const oldest = kept.findIndex((item) => !isLine(item) && !keeps(item));
    if (oldest < 0) break;
    removed += size(kept.splice(oldest, 1)[0]!);
    // The lines above the first item left are of a part not shown.
    while (kept.length && isLine(kept[0]!)) removed += size(kept.shift()!);
  }
  if (removed > 0) return { ...input, placeView: kept };
  if (input.images?.length) {
    const { images: _, ...rest } = input;
    return withoutImageRefs(rest);
  }
  return undefined;
}

/** The input with no file pointing to an image. */
function withoutImageRefs(input: JudgeInput): JudgeInput {
  const strip = (item: JudgeItem): JudgeItem => {
    if (!("id" in item)) return item;
    if ("firstMessage" in item) return item.threadReplies ? { ...item, threadReplies: item.threadReplies.map(strip) } : item;
    const m = item as JudgeMessage;
    return {
      ...m,
      ...(m.files ? { files: m.files.map(({ image: _, ...file }) => file) } : {}),
      ...(m.threadReplies ? { threadReplies: m.threadReplies.map(strip) } : {}),
    };
  };
  return {
    ...input,
    placeView: input.placeView.map(strip),
    ...(input.threadPane ? { threadPane: { firstMessage: strip(input.threadPane.firstMessage) as JudgeMessage | JudgeThread, replies: input.threadPane.replies.map(strip) } } : {}),
  };
}

/**
 * Lines that start with "> " outside code are a quote in the apps that render Markdown: the text split into the author's
 * own words and the quotes, in order, every word kept. Undefined for a text that quotes nothing.
 */
export function quoteParts(text: string): ({ text: string } | { quote: string })[] | undefined {
  const lines = text.split("\n");
  const kinds: ("quote" | "blank" | "text")[] = [];
  let fence = false;
  for (const line of lines) {
    const isQuote = !fence && (line === ">" || line.startsWith("> "));
    kinds.push(isQuote ? "quote" : line.trim() === "" ? "blank" : "text");
    if ((line.match(/```/g) ?? []).length % 2 === 1) fence = !fence;
  }
  if (!kinds.includes("quote")) return undefined;
  // A blank line between two quote lines belongs to the quote.
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] !== "blank") continue;
    let a = i - 1;
    while (a >= 0 && kinds[a] === "blank") a--;
    let b = i + 1;
    while (b < kinds.length && kinds[b] === "blank") b++;
    kinds[i] = a >= 0 && b < kinds.length && kinds[a] === "quote" && kinds[b] === "quote" ? "quote" : "text";
  }
  const parts: { kind: "quote" | "text"; lines: string[] }[] = [];
  lines.forEach((line, i) => {
    const kind = kinds[i] === "quote" ? "quote" : "text";
    const own = kind === "quote" ? line.replace(/^> ?/, "") : line;
    if (parts.at(-1)?.kind === kind) parts.at(-1)!.lines.push(own);
    else parts.push({ kind, lines: [own] });
  });
  return parts
    .map((part) => ({ kind: part.kind, text: part.lines.join("\n").replace(/^\n+|\n+$/g, "") }))
    .filter((part) => part.text.trim() !== "")
    .map((part) => (part.kind === "quote" ? { quote: part.text } : { text: part.text }));
}

/** A notice's words: who did what. Addresses in the platform's words are left out, as the app shows names. */
function noticeText(n: LoggedNotice, who: string): string {
  const text = n.text?.replace(/ \([\w.-]+:[^\s()]*\)/g, "").trim();
  if (n.kind === "join" || n.kind === "leave") return `${who} ${n.kind === "join" ? "joined" : "left"}${text ? ` (${text})` : ""}`;
  return n.person ? `${who}: ${text ?? ""}` : (text ?? "");
}

/** The start of a quoted text, as the line above a reply shows it. */
function start(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS)}…` : flat;
}

function parseQuote(json: string | null): { author?: string; text?: string; deleted?: true } | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as { author?: unknown; text?: unknown; deleted?: unknown };
    return {
      ...(typeof value.author === "string" ? { author: value.author } : {}),
      ...(typeof value.text === "string" ? { text: start(value.text) } : {}),
      ...(value.deleted === true ? { deleted: true as const } : {}),
    };
  } catch {
    return undefined;
  }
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

/** A size in words, as the judge was tested with: "512 bytes", "40 KB", "1709 KB". */
function sizeWords(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`;
}

/** The name, type and size of each file, from the log's JSON. */
function fileList(json: string | null): JudgeFile[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json) as unknown;
    if (!Array.isArray(list)) return [];
    return list.map((file: { name?: unknown; type?: unknown; size?: unknown }) => ({
      ...(typeof file?.name === "string" ? { name: file.name } : {}),
      ...(typeof file?.type === "string" ? { type: file.type } : {}),
      ...(typeof file?.size === "number" && file.size > 0 ? { size: sizeWords(file.size) } : {}),
    }));
  } catch {
    return [];
  }
}

/** Link previews from the log's JSON. */
function previewList(json: string | null): JudgePreview[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json) as unknown;
    if (!Array.isArray(list)) return [];
    return list.flatMap((p: Record<string, unknown>) => {
      const preview = Object.fromEntries(["site", "title", "text", "url"].flatMap((key) => (typeof p?.[key] === "string" && p[key] ? [[key, p[key]]] : [])));
      return Object.keys(preview).length ? [preview as JudgePreview] : [];
    });
  } catch {
    return [];
  }
}
