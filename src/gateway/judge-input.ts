import type { Address } from "../core/channel.ts";
import type { AuthorKind, JudgeEvent, JudgeFile, JudgeImageFile, JudgeInput, JudgeItem, JudgeMessage, JudgeNotice, JudgePreview, JudgeThread } from "../core/judge.ts";
import { localMinute } from "../core/time.ts";
import type { LoggedMessage, LoggedNotice, LoggedPerson, LoggedReaction, RootlessThread } from "./log.ts";

export interface NewEvent {
  readonly id?: number;
  readonly kind: string;
  readonly at: number;
  readonly person: string | null;
  readonly personName: string | null;
  readonly fromMe: boolean;
  readonly text: string | null;
  readonly data?: string;
  readonly thread: string | null;
  readonly message?: LoggedMessage;
}

export interface NewImage extends JudgeImageFile {
  readonly message: Address;
  readonly file: number;
}

const QUOTE_CHARS = 80;

export function openThread(events: readonly NewEvent[]): Address | undefined {
  return [...events].sort((a, b) => b.at - a.at || (b.id ?? 0) - (a.id ?? 0)).find((event) => event.thread !== null)?.thread ?? undefined;
}

export function inPlaceView(m: LoggedMessage): boolean {
  return m.thread === null || m.thread === m.address || m.also_in_place === 1;
}

export function answeredNeeded(messages: readonly LoggedMessage[]): Address[] {
  const have = new Set(messages.map((m) => m.address));
  return [...new Set(messages.flatMap((m) => (m.reply_to && !have.has(m.reply_to) ? [m.reply_to] : [])))];
}

export function mentionedPeople(messages: readonly LoggedMessage[]): Address[] {
  return [...new Set(messages.flatMap((m) => addressList(m.mentions)))];
}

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
  readonly deleted?: ReadonlySet<Address>;
  readonly notices: readonly LoggedNotice[];
  readonly events: readonly NewEvent[];
  readonly unread: ReadonlySet<Address>;
  readonly reactions: readonly LoggedReaction[];
  readonly people: ReadonlyMap<Address, LoggedPerson>;
  readonly threadNames: ReadonlyMap<Address, string>;
  readonly images?: readonly NewImage[];
  readonly threadReplies?: number;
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
  const openReplies = open ? (repliesOf.get(open) ?? []) : [];
  const aboutEvent = openReplies.findIndex((r) => events.some((event) => event.message?.address === r.address));
  const notShown = Math.min(Math.max(0, openReplies.length - (args.threadReplies ?? openReplies.length)), aboutEvent < 0 ? openReplies.length : aboutEvent);
  const lastActivity = (m: LoggedMessage) => Math.max(m.at, ...(m.thread === m.address ? live(m.address).map((r) => r.at) : []));
  const visible = (m: LoggedMessage) => m.deleted_at === null || m.deleted_text !== null || (m.thread === m.address && live(m.address).length > 0);

  type Top = { readonly kind: "message"; readonly m: LoggedMessage; readonly at: number } | { readonly kind: "thread"; readonly t: RootlessThread; readonly at: number };
  const topMessages = new Map<Address, LoggedMessage>();
  for (const m of args.top) if (visible(m) && !topMessages.has(m.address)) topMessages.set(m.address, m);
  const rootlessThreads = new Map(args.rootless.filter((t) => !topMessages.has(t.thread)).map((t) => [t.thread, t]));
  const keyOf = (top: Top) => (top.kind === "message" ? top.m.address : top.t.thread);
  const needed = new Set<Address>();
  for (const event of events) {
    const m = event.message;
    if (m && inPlaceView(m)) needed.add(m.address);
    const thread = m ? (m.thread !== m.address ? m.thread : null) : event.thread;
    if (thread && thread !== open) needed.add(thread);
  }
  const sorted = [
    ...[...topMessages.values()].map((m): Top => ({ kind: "message", m, at: forum ? lastActivity(m) : m.at })),
    ...[...rootlessThreads.values()].map((t): Top => ({ kind: "thread", t, at: forum ? t.last : t.first })),
  ].sort((a, b) => a.at - b.at || (a.kind === "message" && b.kind === "message" ? a.m.seq - b.m.seq : 0));
  const tops = sorted.filter((top, index) => index >= sorted.length - args.limit || needed.has(keyOf(top)));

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
    for (const r of openReplies.slice(notShown)) idOf(r);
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
  const images: NewImage[] = [];
  const imageOf = (message: Address, file: number) => {
    const image = (args.images ?? []).find((each) => each.message === message && each.file === file);
    if (!image) return undefined;
    if (!images.includes(image)) images.push(image);
    return images.indexOf(image);
  };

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
  const threadLines = (thread: Address, skip = 0): JudgeItem[] => {
    const replies = (repliesOf.get(thread) ?? []).slice(skip);
    const from = skip ? (replies[0]?.at ?? Infinity) : -Infinity;
    return [
      ...replies.map((r) => ({ at: r.at, item: view(r, true) })),
      ...args.notices.filter((n) => n.thread === thread && n.at >= from).map((n) => ({ at: n.at, item: noticeOf(n) as JudgeItem })),
    ]
      .sort((a, b) => a.at - b.at)
      .map((line) => line.item);
  };

  function view(m: LoggedMessage, inThread: boolean): JudgeMessage {
    const id = idOf(m);
    const marks = { ...(isNew.has(m.address) ? { new: true as const } : args.unread.has(m.address) ? { unread: true as const } : {}) };
    const starts = !inThread && m.thread === m.address;
    const replies = starts ? summary(m.address, m.address === open) : undefined;
    const expanded = starts && m.address !== open ? threadLines(m.address) : undefined;
    const thread = {
      ...(replies ? { replies } : {}),
      ...(expanded?.length ? { threadReplies: expanded } : {}),
    };
    if (m.deleted_at !== null) {
      const line = m.deleted_text ? { author: nameOf(m.person, m.from_me === 1, m.person_name), notice: m.deleted_text } : {};
      return { id, ...marks, deleted: true, time: localMinute(m.at), ...line, ...thread };
    }
    const authorIs: AuthorKind | undefined = m.from_me ? "me" : m.person_bot === 1 ? "bot" : m.person_bot === 0 ? "person" : undefined;
    const threadName = m.thread === m.address && !inThread ? args.threadNames.get(m.address) : undefined;
    const quote = m.reply_to || m.quote ? quoteLine(m) : undefined;
    const mentions = addressList(m.mentions).map((address) => nameOf(address, false));
    const files = fileList(m.files).map((file, index): JudgeFile => {
      const image = imageOf(m.address, index);
      return { ...file, ...(image !== undefined ? { image } : {}) };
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

  function quoteLine(m: LoggedMessage): NonNullable<JudgeMessage["quote"]> {
    const answer = m.reply_to ? answered.get(m.reply_to) : undefined;
    const shown = m.reply_to ? ids.get(m.reply_to) : undefined;
    const id = shown ? { id: shown } : {};
    const carried = parseQuote(m.quote);
    if (carried?.deleted || (answer && answer.deleted_at !== null) || (!answer && m.reply_to !== null && args.deleted?.has(m.reply_to))) return { ...id, deleted: true };
    const { part, ...line } = carried ?? {};
    const author = answer ? { author: line.author ?? nameOf(answer.person, answer.from_me === 1, answer.person_name) } : {};
    if (answer && !(part && line.text !== undefined)) return { ...id, ...author, text: start(answer.text) };
    if (carried) return { ...id, ...line, ...author };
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
  const first = placeLines.findIndex((line) => !("notice" in line.item) || "id" in line.item);
  const placeView = first < 0 ? [] : placeLines.slice(first).map((line) => line.item);

  const threadPane = open
    ? {
        firstMessage: root ? view(root, true) : rootless(open, true, openReplies[0]?.at ?? events[0]!.at),
        ...(notShown ? { earlierRepliesNotShown: notShown } : {}),
        replies: threadLines(open, notShown),
      }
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
      ...(event.data !== undefined ? { data: event.data } : {}),
    };
  });

  return {
    name: bot.name,
    ...(bot.me !== undefined && judged.some((event) => event.data !== undefined) ? { account: bot.me } : {}),
    responsibilities: bot.responsibilities,
    now: localMinute(args.now),
    place: { name: place.name, kind: place.kind, ...(place.description ? { description: place.description } : {}) },
    placeView,
    ...(threadPane ? { threadPane } : {}),
    events: judged,
    ...(images.length ? { images } : {}),
  };
}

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

function noticeText(n: LoggedNotice, who: string): string {
  const text = n.text?.replace(/ \([\w.-]+:[^\s()]*\)/g, "").trim();
  if (n.kind === "join" || n.kind === "leave") return `${who} ${n.kind === "join" ? "joined" : "left"}${text ? ` (${text})` : ""}`;
  return n.person ? `${who}: ${text ?? ""}` : (text ?? "");
}

function start(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS)}…` : flat;
}

function parseQuote(json: string | null): { author?: string; text?: string; deleted?: true; part?: true } | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as { author?: unknown; text?: unknown; deleted?: unknown; part?: unknown };
    return {
      ...(typeof value.author === "string" ? { author: value.author } : {}),
      ...(typeof value.text === "string" ? { text: start(value.text) } : {}),
      ...(value.deleted === true ? { deleted: true as const } : {}),
      ...(value.part === true ? { part: true as const } : {}),
    };
  } catch {
    return undefined;
  }
}

function addressList(json: string | null): Address[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json) as unknown;
    return Array.isArray(list) ? list.filter((each): each is string => typeof each === "string") : [];
  } catch {
    return [];
  }
}

function sizeWords(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`;
}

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
