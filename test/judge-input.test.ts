import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { openDatabase } from "../src/agent/agent.ts";
import { judgeRequest } from "../src/agent/judge.ts";
import type { JudgeInput, JudgeMessage } from "../src/core/judge.ts";
import { localMinute } from "../src/core/time.ts";
import { answeredNeeded, judgeInput, mentionedPeople, type NewEvent, type NewImage, openThread, quoteParts } from "../src/gateway/judge-input.ts";
import { type LoggedMessage, type LoggedNotice, type LoggedPerson, type LoggedReaction, MessageLog, type RootlessThread } from "../src/gateway/log.ts";

// The judge's view of a place, as a person sees it in the chat app: the place's main view with each thread's replies
// under its first message, the open thread as the app's thread pane, the new and unread marks. Facts only.

const BOT = { name: "Probe", responsibilities: "Pots development", me: "p:@probe" };
const PEOPLE: Record<string, { name: string; bot: number }> = {
  "p:@colin": { name: "Colin", bot: 0 },
  "p:@bloom": { name: "Bloom", bot: 1 },
  "p:@probe": { name: "probe-app", bot: 1 },
  "p:@carol": { name: "Carol", bot: 0 },
};
const PLACE = { name: "dev", kind: "channel" };
const NOW = 90 * 60_000;

let seq = 0;
/** A logged message at minute `at`, by a person ("probe" is the bot itself), logged in call order. */
function logged(
  address: string,
  by: string,
  at: number,
  text: string,
  options: {
    thread?: string;
    replyTo?: string;
    deleted?: boolean | string;
    edited?: boolean;
    alsoInPlace?: boolean;
    mentions?: string[];
    files?: object[];
    quote?: object;
    forwardedFrom?: string;
    previews?: object[];
  } = {},
): LoggedMessage {
  const person = `p:@${by}`;
  return {
    address,
    place: "p:#dev",
    thread: options.thread ?? null,
    person,
    person_name: PEOPLE[person]?.name ?? null,
    person_bot: PEOPLE[person]?.bot ?? null,
    from_me: by === "probe" ? 1 : 0,
    text,
    at: at * 60_000,
    edited_at: options.edited ? at * 60_000 + 1 : null,
    deleted_at: options.deleted ? NOW - 1 : null,
    reply_to: options.replyTo ?? null,
    also_in_place: options.alsoInPlace ? 1 : 0,
    mentions: options.mentions ? JSON.stringify(options.mentions) : null,
    files: options.files ? JSON.stringify(options.files) : null,
    quote: options.quote ? JSON.stringify(options.quote) : null,
    forwarded_from: options.forwardedFrom ?? null,
    previews: options.previews ? JSON.stringify(options.previews) : null,
    deleted_text: typeof options.deleted === "string" ? options.deleted : null,
    seq: ++seq,
  };
}

/** A new event about a logged message (a new message by default), as the waker describes it. */
function event(message: LoggedMessage | undefined, kind = "message", fields: Partial<NewEvent> = {}): NewEvent {
  const person = fields.person ?? message?.person ?? null;
  return {
    kind,
    at: message?.at ?? 0,
    person,
    personName: person ? (PEOPLE[person]?.name ?? null) : null,
    fromMe: false,
    text: kind === "message" ? (message?.text ?? null) : null,
    thread: message?.thread ?? null,
    ...(message ? { message } : {}),
    ...fields,
  };
}

const notice = (kind: string, at: number, who: string | null, text: string | null, thread: string | null = null): LoggedNotice => ({
  id: at,
  kind,
  at: at * 60_000,
  thread,
  person: who ? `p:@${who}` : null,
  person_name: who ? (PEOPLE[`p:@${who}`]?.name ?? who) : null,
  from_me: 0,
  text,
});

/** The input from what the log gave: the place's messages and its threads' replies split as the log's reads give them. */
const input = (
  messages: LoggedMessage[],
  events: NewEvent[],
  more: {
    reactions?: LoggedReaction[];
    threadNames?: Map<string, string>;
    description?: string;
    kind?: string;
    limit?: number;
    rootless?: RootlessThread[];
    notices?: LoggedNotice[];
    unread?: string[];
    answered?: LoggedMessage[];
    deleted?: string[];
    images?: NewImage[];
  } = {},
): JudgeInput => {
  const all = [...messages, ...events.flatMap((e) => (e.message ? [e.message] : []))];
  const unique = [...new Map(all.map((m) => [m.address, m])).values()].sort((a, b) => a.at - b.at || a.seq - b.seq);
  const top = unique.filter((m) => m.thread === null || m.thread === m.address || m.also_in_place === 1);
  const replies = unique.filter((m) => m.thread !== null && m.thread !== m.address);
  const open = openThread(events);
  return judgeInput({
    bot: BOT,
    now: NOW,
    place: { ...PLACE, ...(more.kind ? { kind: more.kind } : {}), description: more.description ?? null },
    limit: more.limit ?? 20,
    top,
    rootless: more.rootless ?? [],
    replies,
    root: open ? unique.find((m) => m.address === open) : undefined,
    answered: more.answered ?? [],
    ...(more.deleted ? { deleted: new Set(more.deleted) } : {}),
    notices: more.notices ?? [],
    events,
    unread: new Set(more.unread ?? []),
    reactions: more.reactions ?? [],
    people: new Map(Object.entries(PEOPLE).map(([address, person]) => [address, { address, ...person }] as [string, LoggedPerson])),
    threadNames: more.threadNames ?? new Map(),
    ...(more.images ? { images: more.images } : {}),
  });
};

const t = (minute: number) => localMinute(minute * 60_000);
const writer = (author: string, authorIs: "me" | "bot" | "person") => ({ author, authorIs });
const COLIN = writer("Colin", "person");
const BLOOM = writer("Bloom", "bot");
const PROBE = writer("Probe", "me");
const CAROL = writer("Carol", "person");

describe("the judge's input", () => {
  // Two threads in a channel, as on Slack: Probe's draft (Bloom answered in it), and Colin's question, which Bloom
  // answered and Colin answers now. Between them, a message with no replies.
  const draft = logged("p:#dev/1", "probe", 1, "@Bloom the draft", { thread: "p:#dev/1", mentions: ["p:@bloom"] });
  const add = logged("p:#dev/2", "bloom", 2, "add a line", { thread: "p:#dev/1" });
  const lunch = logged("p:#dev/3", "carol", 3, "lunch?");
  const ask = logged("p:#dev/4", "colin", 4, "is it too strong?", { thread: "p:#dev/4" });
  const yes = logged("p:#dev/5", "bloom", 5, "yes, a new draft", { thread: "p:#dev/4" });
  const mine = logged("p:#dev/6", "probe", 6, "new draft too", { thread: "p:#dev/1" });
  const reply = logged("p:#dev/7", "colin", 7, "I would keep 'with'", { thread: "p:#dev/4" });

  it("shows the place as the app does: its own messages in order, other threads under their first message, the open thread in its pane, the new one marked", () => {
    const judged = input([draft, add, lunch, ask, yes, mine], [event(reply)]);
    assert.deepStrictEqual(judged, {
      name: "Probe",
      responsibilities: "Pots development",
      now: t(90),
      place: { name: "dev", kind: "channel" },
      placeView: [
        {
          id: "m1",
          time: t(1),
          ...PROBE,
          text: "@Bloom the draft",
          mentions: ["Bloom"],
          replies: { count: 2, by: ["Bloom", "Probe"], last: t(6) },
          threadReplies: [
            { id: "m2", time: t(2), ...BLOOM, text: "add a line" },
            { id: "m3", time: t(6), ...PROBE, text: "new draft too" },
          ],
        },
        { id: "m4", time: t(3), ...CAROL, text: "lunch?" },
        // The open thread's first message only says so; its replies are in the pane.
        { id: "m5", time: t(4), ...COLIN, text: "is it too strong?", replies: { count: 2, by: ["Bloom", "Colin"], last: t(7), open: true } },
      ],
      threadPane: {
        firstMessage: { id: "m5", time: t(4), ...COLIN, text: "is it too strong?" },
        replies: [
          { id: "m6", time: t(5), ...BLOOM, text: "yes, a new draft" },
          { id: "m7", new: true, time: t(7), ...COLIN, text: "I would keep 'with'" },
        ],
      },
      events: [{ what: "message", message: "m7", where: "thread pane (thread of m5)", author: "Colin", time: t(7) }],
    });
  });

  it("is given to both judges in these names, the questions as Jev was tested with them", () => {
    const request = judgeRequest(input([ask, yes], [event(reply)], { description: "Pots development and marketing", unread: ["p:#dev/5"] }));
    assert.deepStrictEqual(request.state, {
      team_member: "Probe",
      what_this_team_member_is_responsible_for: "Pots development",
      now: t(90),
      place: { name: "dev", kind: "channel", description: "Pots development and marketing" },
      place_view: [
        {
          id: "m1",
          time: t(4),
          author: "Colin",
          author_is: "person",
          text: "is it too strong?",
          replies: { count: 2, by: ["Bloom", "Colin"], last: t(7), open_in_thread_pane: true },
        },
      ],
      thread_pane: {
        first_message: { id: "m1", time: t(4), author: "Colin", author_is: "person", text: "is it too strong?" },
        replies: [
          { id: "m2", unread: true, time: t(5), author: "Bloom", author_is: "bot", text: "yes, a new draft" },
          { id: "m3", new: true, time: t(7), author: "Colin", author_is: "person", text: "I would keep 'with'" },
        ],
      },
      new_events: [{ what: "message", message: "m3", where: "thread pane (thread of m1)", author: "Colin", time: t(7) }],
    });
    assert.deepStrictEqual(request.questions, {
      related: {
        type: "bool",
        instructions: "Are the new events about something Probe is responsible for, or addressed to Probe?",
        criteria: { true: "About Probe's responsibilities, or addressed to Probe", false: "Not about Probe" },
      },
      respond: {
        type: "bool",
        instructions: "Does Probe need to respond to or act on the new events? A message that replies to another team member is for that team member to answer, unless it also asks Probe.",
        criteria: {
          true: "Probe should respond or act: the events are addressed to Probe or reply to Probe, or no one else is the one to answer",
          false: "Probe does not need to respond or act: the events reply to someone else, or need nothing from Probe",
        },
      },
    });
  });

  it("marks as unread the messages that came after the bot last saw the place, and the new ones as new only", () => {
    const judged = input([draft, add, lunch], [event(mine)], { unread: ["p:#dev/2", "p:#dev/3", "p:#dev/6"] });
    const marks = (m: JudgeMessage) => [m.id, m.new, m.unread];
    assert.deepStrictEqual(marks(judged.placeView[1] as JudgeMessage), ["m2", undefined, true]);
    assert.deepStrictEqual(marks(judged.threadPane!.replies[0] as JudgeMessage), ["m3", undefined, true]);
    assert.deepStrictEqual(marks(judged.threadPane!.replies[1] as JudgeMessage), ["m4", true, undefined]);
    assert.deepStrictEqual(marks(judged.threadPane!.firstMessage as JudgeMessage), ["m1", undefined, undefined]);
  });

  it("shows a new message in the place itself in the place view, and no pane when no event is in a thread", () => {
    const now = logged("p:#dev/8", "colin", 8, "anyone?");
    const judged = input([draft, add, lunch], [event(now)]);
    assert.strictEqual(judged.threadPane, undefined);
    assert.deepStrictEqual(judged.placeView.at(-1), { id: "m4", new: true, time: t(8), ...COLIN, text: "anyone?" });
    assert.deepStrictEqual(judged.events, [{ what: "message", message: "m4", where: "place view", author: "Colin", time: t(8) }]);
    // A reaction in a thread that is not open says which thread it is in.
    const react = event(add, "reaction_added", { at: 9 * 60_000, person: "p:@colin", personName: "Colin", text: ":+1:", thread: null });
    assert.deepStrictEqual(input([draft, add, lunch], [{ ...react, thread: "p:#dev/1" }, event(now)]).events[0], {
      what: "reaction_added",
      // The newest event's thread is open: its replies come after the place view.
      message: "m4",
      where: "thread pane (thread of m1)",
      author: "Colin",
      time: t(9),
      emoji: ":+1:",
    });
  });

  it("shows nothing of the place's main view when no item of it is left: not its notices alone", () => {
    const root = logged("p:#dev/1", "colin", 1, "a topic", { thread: "p:#dev/1" });
    const reply = logged("p:#dev/2", "carol", 50, "in the thread", { thread: "p:#dev/1" });
    const notices = [1, 2, 3].map((n) => notice("system", 10 + n, "colin", `changed the topic ${n}`));
    const judged = input([root], [event(reply)], { limit: 0, notices });
    // The open thread's first message is in its pane; the place view has no item, so no line between items either.
    assert.deepStrictEqual(judged.placeView, []);
    assert.strictEqual((judged.threadPane!.firstMessage as JudgeMessage).text, "a topic");
  });

  it("draws the line above a reply as the reply shows it: a message the log has no row of but saw deleted is gone, and the author by the name the reply gives", () => {
    const toGone = logged("p:#dev/20", "colin", 20, "?", { replyTo: "p:#dev/0", quote: { author: "Ann", text: "a cached copy" } });
    const quoted = (judged: JudgeInput) => (judged.placeView.at(-1) as JudgeMessage).quote;
    assert.deepStrictEqual(quoted(input([], [event(toGone)], { deleted: ["p:#dev/0"] })), { deleted: true });
    // A nickname in this place, carried by the reply, also when the log has the answered message.
    const question = logged("p:#dev/10", "bloom", 10, "the question");
    const nick = logged("p:#dev/21", "colin", 21, "yes", { replyTo: "p:#dev/10", quote: { author: "Bloomy", text: "the question" } });
    assert.deepStrictEqual(quoted(input([], [event(nick)], { answered: [question] })), { author: "Bloomy", text: "the question" });
  });

  it("splits quoted lines from the author's own words, every word kept, as Markdown apps show a quote", () => {
    assert.deepStrictEqual(quoteParts("> is it ready?\n>\n> and tested?\n\nyes, both\n> one more\nok"), [
      { quote: "is it ready?\n\nand tested?" },
      { text: "yes, both" },
      { quote: "one more" },
      { text: "ok" },
    ]);
    // Not in code, and not without the space.
    assert.strictEqual(quoteParts("```\n> not a quote\n```\n>also not"), undefined);
    const quoting = logged("p:#dev/9", "colin", 9, "> the draft\nlooks good");
    assert.deepStrictEqual((input([], [event(quoting)]).placeView[0] as JudgeMessage).parts, [{ quote: "the draft" }, { text: "looks good" }]);
    assert.strictEqual((input([], [event(quoting)]).placeView[0] as JudgeMessage).text, undefined);
  });

  it("draws the line above a reply that answers a message: its author and the start of its text, as the reply carries it, or that it is gone", () => {
    const question = logged("p:#dev/10", "bloom", 10, `${"a long question ".repeat(8)}end`);
    const answer = logged("p:#dev/11", "colin", 11, "yes", { replyTo: "p:#dev/10" });
    const quoted = (judged: JudgeInput) => (judged.placeView.at(-1) as JudgeMessage).quote;
    assert.deepStrictEqual(quoted(input([question], [event(answer)])), { id: "m1", author: "Bloom", text: `${"a long question ".repeat(5)}…` });
    // Answered message not in the view, but in the log.
    assert.deepStrictEqual(quoted(input([], [event(answer)], { answered: [question] })), { author: "Bloom", text: `${"a long question ".repeat(5)}…` });
    // Not in the log: as the reply carries it (a partial quote is its own text).
    const carried = logged("p:#dev/12", "colin", 12, "yes", { replyTo: "p:#dev/0", quote: { author: "Ann", text: "only this part" } });
    assert.deepStrictEqual(quoted(input([], [event(carried)])), { author: "Ann", text: "only this part" });
    // A part the author chose to quote is kept even when the answered message is in the log.
    const partial = logged("p:#dev/13", "colin", 13, "yes", { replyTo: "p:#dev/10", quote: { author: "Bloom", text: "end", part: true } });
    assert.deepStrictEqual(quoted(input([question], [event(partial)])), { id: "m1", author: "Bloom", text: "end" });
    // A preview of the whole message follows the message as the log has it now, edits included.
    const preview = logged("p:#dev/17", "colin", 17, "yes", { replyTo: "p:#dev/10", quote: { author: "Bloom", text: "the text before an edit" } });
    assert.deepStrictEqual(quoted(input([question], [event(preview)])), { id: "m1", author: "Bloom", text: `${"a long question ".repeat(5)}…` });
    const gone = logged("p:#dev/14", "carol", 14, "deleted", { deleted: true });
    const toGone = logged("p:#dev/15", "colin", 15, "?", { replyTo: "p:#dev/14", quote: { author: "Carol", text: "a cached copy" } });
    assert.deepStrictEqual(quoted(input([], [event(toGone)], { answered: [gone] })), { deleted: true });
    // The platform said it was deleted: so it is, whatever copy the log still has.
    const saidGone = logged("p:#dev/18", "colin", 18, "?", { replyTo: "p:#dev/10", quote: { deleted: true } });
    assert.deepStrictEqual(quoted(input([], [event(saidGone)], { answered: [question] })), { deleted: true });
    const unknown = logged("p:#dev/16", "colin", 16, "?", { replyTo: "p:#dev/0" });
    assert.deepStrictEqual(quoted(input([], [event(unknown)])), { notInLog: true });
    assert.deepStrictEqual((judgeRequest(input([], [event(unknown)])).state.place_view as { quote: unknown }[])[0]!.quote, { not_in_the_log: true });
    assert.deepStrictEqual(answeredNeeded([answer, question, unknown]), ["p:#dev/0"]);
  });

  it("lists a forum's threads by their last message, with their names, and a thread whose first message the log does not have", () => {
    const post = logged("p:#dev/20", "carol", 20, "Release notes", { thread: "p:#dev/20" });
    const busy = logged("p:#dev/21", "colin", 21, "Design", { thread: "p:#dev/21" });
    const late = logged("p:#dev/22", "bloom", 25, "notes look fine", { thread: "p:#dev/20" });
    const inTopic = logged("p:#dev/23", "colin", 23, "build is red", { thread: "p:#dev/topic" });
    const now = logged("p:#dev/24", "colin", 30, "fixed?", { thread: "p:#dev/topic" });
    const judged = input([post, busy, late, inTopic], [event(now)], {
      kind: "forum",
      threadNames: new Map([
        ["p:#dev/20", "Release 0.9"],
        ["p:#dev/topic", "CI"],
      ]),
      rootless: [{ thread: "p:#dev/topic", first: 23 * 60_000, last: 30 * 60_000 }],
    });
    assert.deepStrictEqual(judged.placeView, [
      { id: "m1", time: t(21), ...COLIN, text: "Design" },
      {
        id: "m2",
        time: t(20),
        ...CAROL,
        threadName: "Release 0.9",
        text: "Release notes",
        replies: { count: 1, by: ["Bloom"], last: t(25) },
        threadReplies: [{ id: "m3", time: t(25), ...BLOOM, text: "notes look fine" }],
      },
      { id: "t1", time: t(23), threadName: "CI", firstMessage: "not in the log", replies: { count: 2, by: ["Colin"], last: t(30), open: true } },
    ]);
    assert.deepStrictEqual(judged.threadPane, {
      firstMessage: { id: "t1", time: t(23), threadName: "CI", firstMessage: "not in the log", replies: { count: 2, by: ["Colin"], last: t(30), open: true } },
      replies: [
        { id: "m4", time: t(23), ...COLIN, text: "build is red" },
        { id: "m5", new: true, time: t(30), ...COLIN, text: "fixed?" },
      ],
    });
    assert.strictEqual(judged.events[0]!.where, "thread pane (thread of t1)");
    // Outside a forum, in the order of their first messages.
    const channel = input([post, busy, late, inTopic], [event(now)], { rootless: [{ thread: "p:#dev/topic", first: 23 * 60_000, last: 30 * 60_000 }] });
    assert.deepStrictEqual(channel.placeView.map((item) => ("id" in item ? item.id : undefined)), ["m1", "m3", "t1"]);
  });

  it("shows at most the last `limit` items of the place, threads without a first message among them", () => {
    const judged = input([draft, add, lunch, ask, yes, mine], [event(reply)], { limit: 2 });
    assert.deepStrictEqual(judged.placeView.map((item) => ("id" in item ? item.id : undefined)), ["m1", "m2"]);
    assert.strictEqual((judged.placeView[1] as JudgeMessage).text, "is it too strong?");
  });

  it("puts the lines between messages where they came, a thread's lines in the thread, without the platform's addresses", () => {
    const judged = input([draft, add, lunch, ask, yes, mine], [event(reply)], {
      notices: [
        notice("join", 0.5, "carol", "added by Colin (p:@colin)"),
        notice("join", 2, "carol", "added by Colin (p:@colin)"),
        notice("system", 3.5, "colin", "pinned a message"),
        notice("leave", 4.5, "bloom", null),
        notice("system", 5.5, null, "the thread was renamed", "p:#dev/4"),
        notice("system", 2.5, "colin", "closed the thread", "p:#dev/1"),
      ],
    });
    assert.deepStrictEqual(
      judged.placeView.map((item) => ("notice" in item && !("id" in item) ? item.notice : (item as JudgeMessage).id)),
      // The line before the first message shown is of a part not shown.
      ["m1", "Carol joined (added by Colin)", "m4", "Colin: pinned a message", "m5", "Bloom left"],
    );
    assert.deepStrictEqual((judged.placeView[0] as JudgeMessage).threadReplies!.map((item) => ("id" in item ? item.id : item.notice)), [
      "m2",
      "Colin: closed the thread",
      "m3",
    ]);
    assert.deepStrictEqual(judged.threadPane!.replies.map((item) => ("id" in item ? item.id : item.notice)), ["m6", "the thread was renamed", "m7"]);
  });

  it("keeps a deleted message where the app keeps a mark of it: a first message with replies, or the line in its place", () => {
    const root = logged("p:#dev/30", "carol", 30, "old plan", { thread: "p:#dev/30", deleted: true });
    const inThread = logged("p:#dev/31", "colin", 31, "still here", { thread: "p:#dev/30" });
    const recalled = logged("p:#dev/32", "bloom", 32, "a typo", { deleted: "recalled a message" });
    const now = logged("p:#dev/33", "colin", 33, "ok");
    assert.deepStrictEqual(input([root, inThread, recalled], [event(now)]).placeView, [
      { id: "m1", deleted: true, time: t(30), replies: { count: 1, by: ["Colin"], last: t(31) }, threadReplies: [{ id: "m2", time: t(31), ...COLIN, text: "still here" }] },
      { id: "m3", deleted: true, time: t(32), author: "Bloom", notice: "recalled a message" },
      { id: "m4", new: true, time: t(33), ...COLIN, text: "ok" },
    ]);
  });

  it("gives mentions by name, files by name, type and size, link previews, forwards, reactions now with who, edited, and a reply also sent to the place in both", () => {
    const post = logged("p:#dev/40", "carol", 40, "@probe @Colin the report", {
      thread: "p:#dev/40",
      mentions: ["p:@probe", "p:@colin", "p:@nobody"],
      files: [{ name: "report.pdf", type: "application/pdf", url: "https://files.example/report.pdf", size: 120_000 }, { url: "https://files.example/x", size: 10 }],
      previews: [{ site: "GitHub", title: "PR #170", text: "Fix the thing", url: "https://github.com/x/y/pull/170" }, { image: "x" }],
      edited: true,
    });
    const forwarded = logged("p:#dev/41", "bloom", 41, "the plan", { forwardedFrom: "" });
    const broadcast = logged("p:#dev/42", "colin", 42, "for everyone", { thread: "p:#dev/40", alsoInPlace: true });
    const reactions: LoggedReaction[] = [
      { message: "p:#dev/40", emoji: ":eyes:", person: "p:@colin", person_name: "Colin", from_me: 0 },
      { message: "p:#dev/40", emoji: ":eyes:", person: "p:@probe", person_name: "probe-app", from_me: 1 },
      { message: "p:#dev/40", emoji: ":+1:", person: "p:@bloom", person_name: "Bloom", from_me: 0 },
    ];
    const judged = input([post, forwarded], [event(broadcast)], { reactions });
    assert.deepStrictEqual(judged.placeView, [
      {
        id: "m1",
        time: t(40),
        ...CAROL,
        text: "@probe @Colin the report",
        mentions: ["Probe", "Colin", "p:@nobody"],
        files: [{ name: "report.pdf", type: "application/pdf", size: "117 KB" }, { size: "10 bytes" }],
        previews: [{ site: "GitHub", title: "PR #170", text: "Fix the thing", url: "https://github.com/x/y/pull/170" }],
        reactions: { ":eyes:": ["Colin", "Probe"], ":+1:": ["Bloom"] },
        edited: true,
        replies: { count: 1, by: ["Colin"], last: t(42), open: true },
      },
      { id: "m2", time: t(41), ...BLOOM, forwardedFrom: "", text: "the plan" },
      { id: "m3", new: true, time: t(42), ...COLIN, replyInThreadOf: "m1", text: "for everyone" },
    ]);
    assert.deepStrictEqual(judged.threadPane!.replies, [{ id: "m3", new: true, time: t(42), ...COLIN, alsoSentToPlace: true, text: "for everyone" }]);
    const state = judgeRequest(judged).state as { place_view: Record<string, unknown>[] };
    assert.strictEqual(state.place_view[1]!.forwarded, true);
    assert.deepStrictEqual(mentionedPeople([post, broadcast]), ["p:@probe", "p:@colin", "p:@nobody"]);
  });

  it("points a file to the image the judge is given, by its number among the images the model takes", () => {
    const shot = logged("p:#dev/50", "colin", 50, "see", {
      files: [
        { name: "a.png", type: "image/png" },
        { name: "notes.txt", type: "text/plain" },
        { name: "b.tiff", type: "image/tiff" },
      ],
    });
    const images: NewImage[] = [
      { message: "p:#dev/50", file: 0, path: "/f/a.png", type: "image/png", name: "a.png" },
      { message: "p:#dev/50", file: 2, path: "/f/b.tiff", type: "image/tiff", name: "b.tiff" },
    ];
    const judged = input([], [event(shot)], { images });
    assert.deepStrictEqual(judged.images, images);
    assert.deepStrictEqual((judged.placeView[0] as JudgeMessage).files, [
      { name: "a.png", type: "image/png", image: 0 },
      { name: "notes.txt", type: "text/plain" },
      { name: "b.tiff", type: "image/tiff", image: 1 },
    ]);
    // The model takes only the second: it is image 1, and the first is a file only.
    const state = judgeRequest(judged, new Map([[1, 1]])).state as { place_view: { files: unknown[] }[] };
    assert.deepStrictEqual(state.place_view[0]!.files, [
      { name: "a.png", type: "image/png" },
      { name: "notes.txt", type: "text/plain" },
      { name: "b.tiff", type: "image/tiff", shown_as_image: 1 },
    ]);
  });

  it("always shows the messages the events are, or are about, and their threads, whatever the limit; and the last `limit`", () => {
    const texts = (judged: JudgeInput) => judged.placeView.map((item) => ("text" in item ? item.text : "notice" in item ? item.notice : item.id));
    // No history at all: the new message still.
    assert.deepStrictEqual(texts(input([draft, add, lunch], [event(lunch)], { limit: 0 })), ["lunch?"]);
    // An edit of an old message, and a reply in a thread that is not the open one: both stay, with that thread's replies.
    const edit = event(lunch, "edit", { at: 8 * 60_000 });
    const judged = input([draft, add, lunch, ask, yes, mine], [event(mine), edit, event(reply)], { limit: 0 });
    assert.deepStrictEqual(texts(judged), ["@Bloom the draft", "lunch?"]);
    assert.deepStrictEqual(((judged.placeView[0] as JudgeMessage).threadReplies as JudgeMessage[]).map((r) => [r.text, r.new]), [
      ["add a line", undefined],
      ["new draft too", true],
    ]);
    assert.strictEqual((judged.threadPane!.firstMessage as JudgeMessage).text, "is it too strong?");
    assert.deepStrictEqual(judged.events.map((e) => e.message), ["m3", "m4", "m7"]);
    // 21 new messages and a limit of 20: every one.
    const many = Array.from({ length: 21 }, (_, i) => logged(`p:#dev/many${i}`, "colin", 10 + i, i === 0 ? "Probe, please look at the build" : `chat ${i}`));
    const all = input(many, many.map((m) => event(m)), { limit: 20 });
    assert.strictEqual(all.placeView.length, 21);
    assert.strictEqual((all.placeView[0] as JudgeMessage).text, "Probe, please look at the build");
    // And the last one.
    assert.deepStrictEqual(texts(input([draft, add, lunch, ask, yes], [edit], { limit: 1 })), ["lunch?", "is it too strong?"]);
  });

  it("gives only the images of files the view shows: none of a message deleted since", () => {
    const shot = logged("p:#dev/61", "colin", 8, "see", { files: [{ name: "a.png", type: "image/png" }], deleted: true });
    const kept = logged("p:#dev/62", "colin", 9, "and", { files: [{ name: "b.png", type: "image/png" }] });
    const images: NewImage[] = [
      { message: "p:#dev/61", file: 0, path: "/f/a.png" },
      { message: "p:#dev/62", file: 0, path: "/f/b.png" },
    ];
    const judged = input([shot, kept], [event(shot), event(kept)], { images });
    assert.deepStrictEqual(judged.images, [images[1]]);
    assert.deepStrictEqual((judged.placeView.at(-1) as JudgeMessage).files, [{ name: "b.png", type: "image/png", image: 0 }]);
  });

  it("shows a thread's recall lines also when no reply is left", () => {
    const root = logged("p:#dev/80", "colin", 80, "topic", { thread: "p:#dev/80" });
    const gone = logged("p:#dev/81", "carol", 81, "oops", { thread: "p:#dev/80", deleted: "Carol recalled a message" });
    const now = logged("p:#dev/82", "colin", 82, "next");
    const judged = input([root, gone, now], [event(now)]);
    assert.deepStrictEqual((judged.placeView[0] as JudgeMessage).threadReplies, [{ id: "m2", deleted: true, time: t(81), author: "Carol", notice: "Carol recalled a message" }]);
  });

  it("orders messages at the same time as the log logged them, and shows each once", () => {
    const a = logged("p:#dev/70", "colin", 70, "first");
    const b = logged("p:#dev/71", "probe", 70, "second");
    const c = logged("p:#dev/72", "colin", 70, "third");
    assert.deepStrictEqual(
      input([c, b, a], [event(c)]).placeView.map((m) => [(m as JudgeMessage).id, (m as JudgeMessage).text, (m as JudgeMessage).new]),
      [
        ["m1", "first", undefined],
        ["m2", "second", undefined],
        ["m3", "third", true],
      ],
    );
  });

  it("opens the thread of the newest event that is in one", () => {
    assert.strictEqual(openThread([event(reply), event(lunch, "message", { at: 99 * 60_000 })]), "p:#dev/4");
    assert.strictEqual(openThread([event(add), event(reply)]), "p:#dev/4");
    assert.strictEqual(openThread([event(lunch)]), undefined);
    // Two in the same second: the later event by the log's order.
    const same = { at: 50 * 60_000 };
    assert.strictEqual(openThread([event(add, "message", { ...same, id: 2 }), event(reply, "message", { ...same, id: 1 })]), "p:#dev/1");
    assert.strictEqual(openThread([event(add, "message", { ...same, id: 1 }), event(reply, "message", { ...same, id: 2 })]), "p:#dev/4");
  });
});

/** The log's tables as an earlier version made them, before the columns the judge reads. */
const OLD_TABLES = `CREATE TABLE gw_messages (address TEXT PRIMARY KEY, channel TEXT NOT NULL, place TEXT, thread TEXT, person TEXT,
  from_me INTEGER NOT NULL DEFAULT 0, mentions_me INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', mentions TEXT, files TEXT,
  at INTEGER NOT NULL, edited_at INTEGER, deleted_at INTEGER, send_id TEXT, raw TEXT);
CREATE TABLE gw_places (address TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT, kind TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE gw_people (address TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT, real_name TEXT, updated_at INTEGER NOT NULL);`;

const memoryLog = (before?: string) =>
  Effect.gen(function* () {
    const sql = yield* Effect.acquireRelease(
      Effect.promise(() => openDatabase(":memory:")),
      (db) => Effect.promise(() => db.close()),
    );
    if (before) yield* Effect.promise(() => sql.exec(before));
    return yield* MessageLog.pipe(Effect.provide(MessageLog.layer(sql)));
  });

const place = { address: "mem:#dev", kind: "channel" as const, name: "dev" };
const by = (who: string, bot?: boolean) => ({ person: { address: `mem:@${who}`, name: who, ...(bot !== undefined ? { bot } : {}) } });

describe("the log, for the judge", () => {
  it.effect("gives a place's own messages as its main view shows them, the last ones up to the end, and each thread's replies", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const thread = { thread: "mem:#dev/1", threadRoot: "mem:#dev/1" };
      yield* log.apply("mem", "e1", [{ kind: "message", at: 1000, place, message: "mem:#dev/1", fromMe: false, ...by("bloom"), text: "a topic" }]);
      yield* log.apply("mem", "e2", [{ kind: "message", at: 2000, place, message: "mem:#dev/2", fromMe: true, ...by("bot"), ...thread, text: "done" }]);
      yield* log.apply("mem", "e3", [{ kind: "message", at: 2000, place, message: "mem:#dev/3", fromMe: false, ...by("colin"), ...thread, alsoInPlace: true, text: "thanks" }]);
      yield* log.apply("mem", "e4", [{ kind: "message", at: 1500, place, message: "mem:#dev/4", fromMe: false, ...by("carol"), ...thread, text: "typo" }]);
      yield* log.apply("mem", "e5", [{ kind: "delete", at: 1600, place, message: "mem:#dev/4", fromMe: false }]);
      yield* log.apply("mem", "e6", [{ kind: "message", at: 2500, place, message: "mem:#dev/5", fromMe: false, ...by("carol"), text: "lunch?" }]);
      yield* log.apply("mem", "e7", [{ kind: "message", at: 2600, place, message: "mem:#dev/6", fromMe: false, ...by("carol"), text: "gone" }]);
      yield* log.apply("mem", "e8", [{ kind: "delete", at: 2700, place, message: "mem:#dev/6", fromMe: false }]);
      yield* log.apply("mem", "e9", [{ kind: "message", at: 2800, place, message: "mem:#dev/7", fromMe: false, ...by("bloom"), text: "recalled" }]);
      yield* log.apply("mem", "e10", [{ kind: "delete", at: 2900, place, message: "mem:#dev/7", fromMe: false, placeholder: "bloom recalled a message" }]);
      const colin = (yield* log.message("mem:#dev/3"))!;
      const texts = (rows: LoggedMessage[]) => rows.map((m) => m.text);
      const all = { at: 9000, seq: Number.MAX_SAFE_INTEGER };
      // Not the deleted one, nor a reply that is not also sent to the place; the recalled one with its line.
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", all, 10, false)), ["a topic", "thanks", "lunch?", "recalled"]);
      assert.strictEqual((yield* log.message("mem:#dev/7"))!.deleted_text, "bloom recalled a message");
      // Up to the end: one at the same time as the end's message counts when the log has it from before.
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", { at: colin.at, seq: colin.seq }, 10, false)), ["a topic", "thanks"]);
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", { at: colin.at, seq: colin.seq - 1 }, 10, false)), ["a topic"]);
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", all, 2, false)), ["lunch?", "recalled"]);
      // By last activity, a forum's list: the topic's last reply is after "lunch?".
      yield* log.apply("mem", "e11", [{ kind: "message", at: 3000, place, message: "mem:#dev/8", fromMe: false, ...by("colin"), ...thread, text: "later" }]);
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", all, 2, true)), ["recalled", "a topic"]);
      // A thread's replies, without its first message and the deleted one; up to the end.
      assert.deepStrictEqual(texts(yield* log.replies(["mem:#dev/1"], all)), ["done", "thanks", "later"]);
      assert.deepStrictEqual(texts(yield* log.replies(["mem:#dev/1"], { at: colin.at, seq: colin.seq })), ["done", "thanks"]);
      // A deleted first message stays while it has replies.
      yield* log.apply("mem", "e12", [{ kind: "delete", at: 3100, place, message: "mem:#dev/1", fromMe: false }]);
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", all, 10, false)), ["a topic", "thanks", "lunch?", "recalled"]);
      // A place that was a group stays one when a message of it goes to one person only (an email conversation).
      const mail = (kind: "dm" | "group") => ({ kind: "message" as const, at: 4000, place: { address: "mem:#mail", kind }, fromMe: false, ...by("colin"), text: kind });
      yield* log.apply("mem", "e13", [{ ...mail("dm"), message: "mem:#mail/1" }]);
      yield* log.apply("mem", "e14", [{ ...mail("group"), message: "mem:#mail/2" }]);
      yield* log.apply("mem", "e15", [{ ...mail("dm"), message: "mem:#mail/3" }]);
      assert.deepStrictEqual(
        (yield* log.undecided).filter((e) => e.place === "mem:#mail").map((e) => e.place_kind),
        ["group", "group", "group"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("ranks a forum's posts by their live replies, keeps replies that came before their first message with it, a thread of recall lines only, and no unlisted notice", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const all = { at: 9000, seq: Number.MAX_SAFE_INTEGER };
      const texts = (rows: LoggedMessage[]) => rows.map((m) => m.text);
      const say = (id: string, at: number, text: string, more: object = {}) => ({ kind: "message", at, place, message: `mem:#dev/${id}`, fromMe: false, ...by("carol"), text, ...more });
      const inThread = (root: string) => ({ thread: `mem:#dev/${root}`, threadRoot: `mem:#dev/${root}` });
      yield* log.apply("mem", "f1", [say("a", 1000, "old post", { thread: "mem:#dev/a" })]);
      yield* log.apply("mem", "f2", [say("b", 2000, "newer post", { thread: "mem:#dev/b" })]);
      // A reply to the old post that is deleted later does not make it the most active.
      yield* log.apply("mem", "f3", [say("a1", 3000, "deleted reply", inThread("a"))]);
      yield* log.apply("mem", "f4", [{ kind: "delete", at: 3100, place, message: "mem:#dev/a1", fromMe: false }]);
      assert.deepStrictEqual(texts(yield* log.placeMessages("mem:#dev", all, 1, true)), ["newer post"]);
      // A reply that came before its first message: the first message, logged without a thread, starts it.
      yield* log.apply("mem", "f5", [say("c1", 4000, "early reply", { thread: "mem:#dev/c" })]);
      yield* log.apply("mem", "f6", [say("c", 3900, "late root")]);
      assert.strictEqual((yield* log.message("mem:#dev/c"))!.thread, "mem:#dev/c");
      assert.deepStrictEqual(yield* log.rootlessThreads("mem:#dev", all, 10, false), []);
      // A thread whose first message the log does not have, and whose replies were all recalled: their lines stay.
      yield* log.apply("mem", "f7", [say("d1", 5000, "recalled", { thread: "mem:#dev/d" })]);
      yield* log.apply("mem", "f8", [{ kind: "delete", at: 5100, place, message: "mem:#dev/d1", fromMe: false, placeholder: "carol recalled a message" }]);
      assert.deepStrictEqual(yield* log.rootlessThreads("mem:#dev", all, 10, false), [{ thread: "mem:#dev/d", first: 5000, last: 5000 }]);
      // Someone not on the list joins: logged, and no notice for the judge.
      yield* log.apply("mem", "f9", [{ kind: "join", at: 6000, place, fromMe: false, ...by("eve"), text: "joined" }], new Set(["mem:@carol"]));
      assert.deepStrictEqual(yield* log.notices("mem:#dev", 0, 9000, []), []);
    }).pipe(Effect.scoped),
  );

  it.effect("a copy from history without the message's thread does not keep out the live copy in a listed thread; genuinely unlisted history stays out", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const listed = new Set(["mem:#dev/T"]);
      const say = (id: string, more: object = {}) => ({ kind: "message" as const, at: 1000, place, message: `mem:#dev/${id}`, fromMe: false, ...by("carol"), text: "@Coworker please check", ...more });
      const inT = { thread: "mem:#dev/T", threadRoot: "mem:#dev/T" };
      // History gives the reply without its thread: unlisted then. The live copy says the thread, and mentions the bot.
      assert.deepStrictEqual(yield* log.apply("mem", "h1", [say("1")], listed), []);
      const [live] = yield* log.apply("mem", "l1", [say("1", { ...inT, mentionsMe: true })], listed);
      assert.deepStrictEqual([live?.message, live?.mentions_me, live?.thread], ["mem:#dev/1", 1, "mem:#dev/T"]);
      assert.ok((yield* log.undecided).some((event) => event.message === "mem:#dev/1"));
      // A message in no thread, unlisted, brought again: stays out. One unlisted in another thread stays out too.
      yield* log.apply("mem", "h2", [say("2")], listed);
      assert.deepStrictEqual(yield* log.apply("mem", "l2", [say("2", { mentionsMe: true })], listed), []);
      yield* log.apply("mem", "h3", [say("3", { thread: "mem:#dev/U" })], listed);
      assert.deepStrictEqual(yield* log.apply("mem", "l3", [say("3", { thread: "mem:#dev/U", mentionsMe: true })], new Set([...listed, "mem:#dev/U"])), []);
      assert.strictEqual(yield* log.message("mem:#dev/2"), undefined);
    }).pipe(Effect.scoped),
  );

  it.effect("an edit or an update that gives no files takes the message's files out; one that does not give them keeps them", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const shot = { name: "shot.png", type: "image/png", url: "https://files.example/shot.png" };
      yield* log.apply("mem", "f1", [{ kind: "message", at: 1000, place, message: "mem:#dev/1", fromMe: false, ...by("carol"), text: "see", files: [shot] }]);
      yield* log.apply("mem", "f2", [{ kind: "edit", at: 2000, place, message: "mem:#dev/1", fromMe: false, ...by("carol"), text: "see!" }]);
      assert.strictEqual((yield* log.message("mem:#dev/1"))!.files, JSON.stringify([shot]));
      yield* log.apply("mem", "f3", [{ kind: "edit", at: 3000, place, message: "mem:#dev/1", fromMe: false, ...by("carol"), text: "never mind", files: [] }]);
      assert.strictEqual((yield* log.message("mem:#dev/1"))!.files, null);
      yield* log.apply("mem", "f4", [{ kind: "message", at: 1000, place, message: "mem:#dev/2", fromMe: false, ...by("carol"), text: "see", files: [shot] }]);
      yield* log.apply("mem", "f5", [{ kind: "update", at: 4000, place, message: "mem:#dev/2", fromMe: false, files: [], raw: {} }]);
      assert.strictEqual((yield* log.message("mem:#dev/2"))!.files, null);
    }).pipe(Effect.scoped),
  );

  it.effect("names a place by a message only when it keeps the message's text", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const mail = { address: "mem:#mail", kind: "group" as const };
      const list = new Set(["mem:@colin"]);
      yield* log.apply("mem", "g1", [{ kind: "message", at: 1000, place: mail, placeName: "Trip", message: "mem:#mail/1", fromMe: false, ...by("colin"), text: "Trip" }], list);
      yield* log.apply("mem", "g2", [{ kind: "message", at: 2000, place: mail, placeName: "SECRET", message: "mem:#mail/2", fromMe: false, ...by("eve"), text: "SECRET" }], list);
      const undecided = yield* log.undecided;
      assert.deepStrictEqual(undecided.map((e) => e.place_name), ["Trip"]);
    }).pipe(Effect.scoped),
  );

  it.effect("an email answer to an email the log keeps no text of: the judge sees the quote the answer keeps, and that the log does not have the email", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const mail = { address: "mem:#mail", kind: "group" as const };
      const list = new Set(["mem:@colin"]);
      // Ann is not on wakeFrom: the log keeps who, where and when of her email, not its text.
      yield* log.apply("mem", "a1", [{ kind: "message", at: 1000, place: mail, message: "mem:#mail/ann", fromMe: false, ...by("ann"), text: "Please send the invoice to our new address." }], list);
      // Colin's answer keeps its quote of it, as the email channel leaves the quote of an email the log does not keep.
      const text = "Subject: Re: Invoice\nTo: Juno <bot@example.com>\nCc: ann@acme.com\n\nJuno, please handle this.\n\nOn Tue, Dec 9, 2026 at 3:00 PM Ann <ann@acme.com> wrote:\n> Please send the invoice to our new address.";
      yield* log.apply("mem", "a2", [{ kind: "message", at: 2000, place: mail, message: "mem:#mail/colin", replyTo: "mem:#mail/ann", fromMe: false, ...by("colin"), text }], list);
      assert.strictEqual(yield* log.message("mem:#mail/ann"), undefined);
      const reply = (yield* log.message("mem:#mail/colin"))!;
      const answered = yield* log.messages(answeredNeeded([reply]));
      const shown = input([], [event(reply)], { answered }).placeView.at(-1) as JudgeMessage;
      assert.deepStrictEqual(shown.quote, { notInLog: true });
      assert.deepStrictEqual(shown.parts?.at(-1), { quote: "Please send the invoice to our new address." });
    }).pipe(Effect.scoped),
  );

  it.effect("gives the threads whose first message the log does not have, the lines between messages, and what came after the bot last saw the place", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const topic = { thread: "mem:#dev/topic", threadName: "CI" };
      yield* log.apply("mem", "e1", [{ kind: "system", at: 900, place, ...topic, fromMe: false, ...by("colin"), text: 'created the topic "CI"' }]);
      yield* log.apply("mem", "e2", [{ kind: "message", at: 1000, place, message: "mem:#dev/1", ...topic, fromMe: false, ...by("colin"), text: "red" }]);
      yield* log.apply("mem", "e3", [{ kind: "message", at: 2000, place, message: "mem:#dev/2", ...topic, fromMe: false, ...by("bloom"), text: "green" }]);
      yield* log.apply("mem", "e4", [{ kind: "join", at: 2100, place, fromMe: false, ...by("carol"), text: "added by colin" }]);
      yield* log.apply("mem", "e5", [{ kind: "system", at: 2200, place, fromMe: false, text: undefined as never }].map(({ text: _, ...h }) => h));
      const all = { at: 9000, seq: Number.MAX_SAFE_INTEGER };
      assert.deepStrictEqual(yield* log.rootlessThreads("mem:#dev", all, 10, false), [{ thread: "mem:#dev/topic", first: 1000, last: 2000 }]);
      const notices = yield* log.notices("mem:#dev", 0, 9000, [1]);
      // Not the events left out, nor a notice with no words.
      assert.deepStrictEqual(
        notices.map((n) => [n.kind, n.thread, n.person_name, n.text]),
        [["join", null, "carol", "added by colin"]],
      );
      // The bot saw the place when it was woken there, or when it did something there itself.
      yield* log.setWake([2], "relevant");
      yield* log.setWake([3], "judge_no");
      yield* log.apply("mem", "e6", [{ kind: "message", at: 3000, place, message: "mem:#dev/3", fromMe: false, ...by("carol"), text: "hi" }]);
      yield* log.apply("mem", "e7", [{ kind: "message", at: 4000, place, message: "mem:#dev/4", fromMe: false, ...by("carol"), text: "now" }]);
      const upTo = (at: number) => [{ at, id: 0 }, { at, id: Number.MAX_SAFE_INTEGER }] as const;
      assert.deepStrictEqual(yield* log.unseen("mem:#dev", ...upTo(4000)), ["mem:#dev/2", "mem:#dev/3", "mem:#dev/4"]);
      // A link preview on the bot's own message is not the bot looking.
      yield* log.apply("mem", "e8u", [{ kind: "update", at: 3500, place, message: "mem:#dev/3", fromMe: true, previews: [{ url: "https://x" }] }]);
      assert.deepStrictEqual(yield* log.unseen("mem:#dev", ...upTo(4000)), ["mem:#dev/2", "mem:#dev/3", "mem:#dev/4"]);
      yield* log.apply("mem", "e8", [{ kind: "reaction_added", at: 2500, place, message: "mem:#dev/2", fromMe: true, ...by("bot"), text: ":+1:" }]);
      assert.deepStrictEqual(yield* log.unseen("mem:#dev", ...upTo(4000)), ["mem:#dev/3", "mem:#dev/4"]);
      // In the same millisecond, the log's order decides: a message after the bot's own reaction is unread, one before it is not.
      const [before] = yield* log.apply("mem", "e9", [{ kind: "message", at: 5000, place, message: "mem:#dev/5", fromMe: false, ...by("carol"), text: "a" }]);
      yield* log.apply("mem", "e10", [{ kind: "reaction_added", at: 5000, place, message: "mem:#dev/5", fromMe: true, ...by("bot"), text: ":eyes:" }]);
      const [after] = yield* log.apply("mem", "e11", [{ kind: "message", at: 5000, place, message: "mem:#dev/6", fromMe: false, ...by("carol"), text: "b" }]);
      assert.deepStrictEqual(yield* log.unseen("mem:#dev", { at: 5000, id: after!.id }, { at: 5000, id: after!.id }), ["mem:#dev/6"]);
      assert.ok(before!.id < after!.id);
      // Pots' own line while the model cannot answer is not the bot seeing the place; the agent's own send is.
      yield* log.apply("mem", "e12", [{ kind: "message", at: 6000, place, message: "mem:#dev/7", fromMe: false, ...by("carol"), text: "still there?" }]);
      yield* log.outboxStart("stuck:1:mem:#dev", "mem:#dev", "The model does not answer; trying again.");
      yield* log.apply("mem", "sent:stuck:1:mem:#dev", [{ kind: "message", at: 6500, place, message: "mem:#dev/8", fromMe: true, ...by("bot"), text: "The model does not answer; trying again." }]);
      yield* log.outboxDone("stuck:1:mem:#dev", "mem:#dev/8");
      assert.deepStrictEqual(yield* log.unseen("mem:#dev", ...upTo(7000)), ["mem:#dev/6", "mem:#dev/7"]);
      yield* log.outboxStart("s1", "mem:#dev", "here");
      yield* log.apply("mem", "sent:s1", [{ kind: "message", at: 6800, place, message: "mem:#dev/9", fromMe: true, ...by("bot"), text: "here" }]);
      yield* log.outboxDone("s1", "mem:#dev/9");
      assert.deepStrictEqual(yield* log.unseen("mem:#dev", ...upTo(7000)), []);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the line above a reply, forwards and link previews; the quoted words only when the answered person may be kept", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      yield* log.apply("mem", "e1", [
        { kind: "message", at: 1, place, message: "mem:#dev/1", replyTo: "mem:#dev/0", quote: { author: "ann", text: "the plan" }, forwardedFrom: "", fromMe: false, ...by("colin"), text: "yes" },
      ]);
      let row = (yield* log.message("mem:#dev/1"))!;
      assert.deepStrictEqual([row.quote, row.forwarded_from, row.previews], ['{"author":"ann","text":"the plan"}', "", null]);
      // A preview comes later, as a change that is not the text; an edit that gives none leaves it.
      yield* log.apply("mem", "e2", [{ kind: "update", at: 2, place, message: "mem:#dev/1", fromMe: false, previews: [{ title: "Plan" }], raw: {} }]);
      yield* log.apply("mem", "e3", [{ kind: "edit", at: 3, place, message: "mem:#dev/1", fromMe: false, ...by("colin"), text: "yes!" }]);
      row = (yield* log.message("mem:#dev/1"))!;
      assert.deepStrictEqual([row.text, row.previews], ["yes!", '[{"title":"Plan"}]']);
      // On a channel with wakeFrom, a quote of an unlisted person's message keeps only who wrote it.
      const list = new Set(["mem:@colin"]);
      yield* log.apply(
        "mem",
        "e4",
        [{ kind: "message", at: 4, place, message: "mem:#dev/2", replyTo: "mem:#dev/9", quote: { author: "eve", text: "secret" }, nested: { person: "mem:@eve", raw: {} }, fromMe: false, ...by("colin"), text: "no", raw: {} }],
        list,
      );
      assert.strictEqual((yield* log.message("mem:#dev/2"))!.quote, '{"author":"eve"}');
    }).pipe(Effect.scoped),
  );

  it.effect("gives the reactions a message has now, the people and whether they are bots, thread names, and a place's description", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const message = "mem:#dev/1";
      yield* log.apply("mem", "e1", [{ kind: "message", at: 1, place: { ...place, description: "Where we build" }, message, fromMe: false, ...by("colin", false), text: "plan" }]);
      const react = (id: string, kind: string, who: string, emoji: string, fromMe = false) =>
        log.apply("mem", id, [{ kind, at: 2, place, message, fromMe, ...by(who, who === "bloom"), text: emoji }]);
      yield* react("e2", "reaction_added", "bloom", ":eyes:");
      yield* react("e3", "reaction_added", "colin", ":+1:");
      yield* react("e4", "reaction_added", "carol", ":+1:");
      yield* react("e5", "reaction_removed", "bloom", ":eyes:");
      yield* react("e6", "reaction_added", "bot", ":eyes:", true);
      assert.deepStrictEqual(
        (yield* log.reactions([message])).map((r) => [r.emoji, r.person, r.from_me]),
        [
          [":+1:", "mem:@colin", 0],
          [":+1:", "mem:@carol", 0],
          [":eyes:", "mem:@bot", 1],
        ],
      );
      assert.deepStrictEqual(yield* log.people(["mem:@bloom", "mem:@colin", "mem:@nobody"]), [
        { address: "mem:@bloom", name: "bloom", bot: 1 },
        { address: "mem:@colin", name: "colin", bot: 0 },
      ]);
      // A later event that does not say leaves it as it was.
      yield* log.apply("mem", "e7", [{ kind: "message", at: 3, place, message: "mem:#dev/2", fromMe: false, ...by("bloom"), text: "hi" }]);
      assert.strictEqual((yield* log.message("mem:#dev/2"))!.person_bot, 1);
      // Thread names, the last one given.
      yield* log.apply("mem", "e8", [{ kind: "system", at: 4, place, thread: "mem:#dev/t", threadName: "Deploys", fromMe: false, text: 'created the topic "Deploys"' }]);
      yield* log.apply("mem", "e9", [{ kind: "system", at: 5, place, thread: "mem:#dev/t", threadName: "Deploys, v2", fromMe: false, text: "renamed" }]);
      assert.deepStrictEqual(yield* log.threadNames(["mem:#dev/t", "mem:#dev/1"]), new Map([["mem:#dev/t", "Deploys, v2"]]));
      // The description stays until the adapter gives another one; an empty one removes it.
      const description = () => log.undecided.pipe(Effect.map((events) => events.at(-1)!.place_description));
      assert.strictEqual(yield* description(), "Where we build");
      yield* log.apply("mem", "e10", [{ kind: "message", at: 6, place: { ...place, description: "" }, message: "mem:#dev/3", fromMe: false, ...by("colin"), text: "x" }]);
      assert.strictEqual(yield* description(), null);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps what a reply answers and a reply also sent to the place, and adds the columns to a log from before them", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog(OLD_TABLES);
      yield* log.apply("mem", "e1", [{ kind: "message", at: 1, place: { ...place, description: "Where we build" }, message: "mem:#dev/1", fromMe: false, ...by("colin", false), text: "a question" }]);
      yield* log.apply("mem", "e2", [{ kind: "message", at: 2, place, message: "mem:#dev/2", replyTo: "mem:#dev/1", fromMe: false, ...by("bloom", true), text: "an answer" }]);
      yield* log.apply("mem", "e3", [{ kind: "message", at: 3, place, message: "mem:#dev/3", thread: "mem:#dev/1", threadRoot: "mem:#dev/1", alsoInPlace: true, fromMe: false, text: "for all" }]);
      const [first, second, third] = yield* log.placeMessages("mem:#dev", { at: 4, seq: 100 }, 10, false);
      assert.deepStrictEqual([first!.reply_to, first!.person_bot, first!.also_in_place], [null, 0, 0]);
      assert.deepStrictEqual([second!.reply_to, second!.person_bot], ["mem:#dev/1", 1]);
      assert.deepStrictEqual([third!.thread, third!.also_in_place], ["mem:#dev/1", 1]);
      // The same message again (from a backfill) fills in what the first copy did not have.
      yield* log.apply("mem", "e4", [{ kind: "message", at: 1, place, message: "mem:#dev/1", replyTo: "mem:#dev/0", fromMe: false, text: "a question" }]);
      assert.strictEqual((yield* log.message("mem:#dev/1"))!.reply_to, "mem:#dev/0");
    }).pipe(Effect.scoped),
  );

  it("adds the new columns once when another process opens the old log while this one adds them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pots-log-"));
    try {
      const path = join(dir, "log.db");
      const old = await openDatabase(path);
      await old.exec(OLD_TABLES);
      await old.close();
      const opener = fileURLToPath(new URL("./support/open-log.ts", import.meta.url));
      const run = (...args: string[]) => {
        const child = spawn(process.execPath, [opener, path, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        let err = "";
        child.stderr.on("data", (chunk) => (err += chunk));
        const read = new Promise<void>((resolve) => child.stdout.on("data", (chunk) => String(chunk).includes("read") && resolve()));
        const exit = new Promise<string>((resolve) => child.on("close", (code) => resolve(`${code} ${err.trim()}`.trim())));
        return { read, exit };
      };
      // The first reads the columns and waits; the second opens the log in that time.
      const first = run("1000");
      await first.read;
      const second = run();
      assert.deepStrictEqual(await Promise.all([first.exit, second.exit]), ["0", "0"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
