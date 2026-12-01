import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { openDatabase } from "../src/agent/agent.ts";
import { judgeRequest } from "../src/agent/judge.ts";
import { localDayTime, localTime } from "../src/core/time.ts";
import type { Colleague, Work } from "../src/core/wake.ts";
import {
  ANSWERED_NOT_AVAILABLE,
  judgeInput,
  judgeInputNeeds,
  judgeInputPeople,
  judgeInputThreadList,
  judgeInputThreads,
  type NewEvent,
} from "../src/gateway/judge-input.ts";
import { type LoggedMessage, type LoggedPerson, type LoggedReaction, MessageLog } from "../src/gateway/log.ts";

// The judge's view of a place: its messages as a person sees them now, with ids, and the new events. Facts only.

const BOT = { name: "Probe", responsibilities: "Pots development", me: "p:@probe" };
const PEOPLE: Record<string, { name: string; real_name: string | null; bot: number }> = {
  "p:@colin": { name: "Colin", real_name: "Colin", bot: 0 },
  "p:@bloom": { name: "Bloom", real_name: null, bot: 1 },
  "p:@probe": { name: "probe-app", real_name: null, bot: 1 },
  "p:@carol": { name: "Carol", real_name: null, bot: 0 },
};
const PLACE = { address: "p:#dev", name: "dev", kind: "channel" };
const NOW = 30 * 60_000;

let seq = 0;
/** A logged message at minute `at`, by a person ("probe" is the bot itself), logged in call order. */
function logged(
  address: string,
  by: string,
  at: number,
  text: string,
  options: { thread?: string; replyTo?: string; deleted?: boolean; edited?: boolean; alsoInPlace?: boolean; mentions?: string[]; files?: object[] } = {},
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

const input = (
  messages: LoggedMessage[],
  events: NewEvent[],
  more: {
    reactions?: LoggedReaction[];
    threadNames?: Map<string, string>;
    description?: string;
    people?: Map<string, LoggedPerson>;
    alsoCalled?: string[];
    colleagues?: Colleague[];
    work?: Work;
    places?: Map<string, { name: string | null; kind: string | null }>;
  } = {},
) =>
  judgeInput({
    bot: { ...BOT, ...(more.alsoCalled ? { alsoCalled: more.alsoCalled } : {}) },
    now: NOW,
    place: { ...PLACE, description: more.description ?? null },
    messages,
    events,
    reactions: more.reactions ?? [],
    people: more.people ?? new Map(Object.entries(PEOPLE).map(([address, person]) => [address, { address, ...person }])),
    threadNames: more.threadNames ?? new Map(),
    ...(more.colleagues ? { colleagues: more.colleagues } : {}),
    ...(more.work ? { work: more.work } : {}),
    ...(more.places ? { places: more.places } : {}),
  });

const t = (minute: number) => localTime(minute * 60_000);

describe("the judge's input", () => {
  // Two bots in a channel: Colin answers Bloom in his own thread, while Probe's thread was the last before it.
  const draft = logged("p:#dev/1", "probe", 1, "@Bloom the draft", { thread: "p:#dev/1", mentions: ["p:@bloom"] });
  const add = logged("p:#dev/2", "bloom", 2, "add a line", { thread: "p:#dev/1" });
  const ask = logged("p:#dev/3", "colin", 3, "is it too strong?", { thread: "p:#dev/3" });
  const yes = logged("p:#dev/4", "bloom", 4, "yes, a new draft", { thread: "p:#dev/3" });
  const mine = logged("p:#dev/5", "probe", 5, "new draft too", { thread: "p:#dev/1" });
  const reply = logged("p:#dev/6", "colin", 6, "I would keep 'with'", { thread: "p:#dev/3" });

  it("gives every message an id in time order, where it is, who wrote it, and marks the new one", () => {
    const judged = input([mine, ask, draft, yes, add], [event(reply)]);
    assert.deepStrictEqual(judged, {
      name: "Probe",
      responsibilities: "Pots development",
      now: localDayTime(NOW),
      place: { name: "dev", kind: "channel" },
      people: [
        { name: "Probe", is: "me" },
        { name: "Bloom", is: "bot" },
        { name: "Colin", is: "person" },
      ],
      work: { tasks: [], reminders: [] },
      conversation: [
        { id: "m1", time: t(1), author: "Probe", authorIs: "me", in: "channel", text: "@Bloom the draft", mentions: ["Bloom"] },
        { id: "m2", time: t(2), author: "Bloom", authorIs: "bot", thread: "m1", text: "add a line" },
        { id: "m3", time: t(3), author: "Colin", authorIs: "person", in: "channel", text: "is it too strong?" },
        { id: "m4", time: t(4), author: "Bloom", authorIs: "bot", thread: "m3", text: "yes, a new draft" },
        { id: "m5", time: t(5), author: "Probe", authorIs: "me", thread: "m1", text: "new draft too" },
        { id: "m6", new: true, time: t(6), author: "Colin", authorIs: "person", thread: "m3", text: "I would keep 'with'" },
      ],
      events: [{ what: "new message", message: "m6", by: "Colin", time: t(6) }],
    });
  });

  it("is given to both judges with these names, and the place's description when it has one", () => {
    const request = judgeRequest(input([ask, yes], [event(reply)], { description: "Pots development and marketing" }));
    assert.deepStrictEqual(request.state, {
      team_member: "Probe",
      what_this_team_member_is_responsible_for: "Pots development",
      now: localDayTime(NOW),
      place: { name: "dev", kind: "channel", description: "Pots development and marketing" },
      people: [
        { name: "Probe", is: "me" },
        { name: "Colin", is: "person" },
        { name: "Bloom", is: "bot" },
      ],
      conversation: [
        { id: "m1", time: t(3), author: "Colin", author_is: "person", in: "channel", text: "is it too strong?" },
        { id: "m2", time: t(4), author: "Bloom", author_is: "bot", thread: "m1", text: "yes, a new draft" },
        { id: "m3", new: true, time: t(6), author: "Colin", author_is: "person", thread: "m1", text: "I would keep 'with'" },
      ],
      new_events: [{ what: "new message", message: "m3", by: "Colin", time: t(6) }],
    });
    assert.deepStrictEqual(Object.keys(request.questions), ["related", "respond"]);
  });

  it("gives a thread whose first message is not shown an id of its own, with the thread's name", () => {
    const topic = "p:#dev/topic";
    const first = logged("p:#dev/7", "carol", 7, "deploy failed", { thread: topic });
    const second = logged("p:#dev/8", "colin", 8, "which step?", { thread: topic });
    const other = logged("p:#dev/9", "colin", 9, "elsewhere", { thread: "p:#dev/gone" });
    const judged = input([first, other], [event(second)], { threadNames: new Map([[topic, "Deploys"]]) });
    assert.deepStrictEqual(
      judged.conversation.map(({ id, thread, threadName, in: where }) => ({ id, thread, threadName, in: where })),
      [
        { id: "m1", thread: "t1", threadName: "Deploys", in: undefined },
        { id: "m2", thread: "t1", threadName: "Deploys", in: undefined },
        { id: "m3", thread: "t2", threadName: undefined, in: undefined },
      ],
    );
  });

  it("leaves out deleted messages, but keeps a thread's first one and a message a reply answers as deleted, as people see a mark of them", () => {
    const root = logged("p:#dev/10", "carol", 10, "old plan", { thread: "p:#dev/10", deleted: true });
    const gone = logged("p:#dev/11", "carol", 11, "a typo", { deleted: true });
    const inThread = logged("p:#dev/12", "colin", 12, "still here", { thread: "p:#dev/10" });
    const answered = logged("p:#dev/13", "bloom", 13, "a question", { deleted: true });
    const reply = logged("p:#dev/14", "colin", 14, "an answer", { replyTo: "p:#dev/13" });
    const judged = input([root, gone, inThread, answered], [event(reply)]);
    assert.deepStrictEqual(judged.conversation, [
      { id: "m1", deleted: true, time: t(10), in: "channel" },
      { id: "m2", time: t(12), author: "Colin", authorIs: "person", thread: "m1", text: "still here" },
      { id: "m3", deleted: true, time: t(13), in: "channel" },
      { id: "m4", new: true, time: t(14), author: "Colin", authorIs: "person", in: "channel", replyTo: "m3", text: "an answer" },
    ]);
    // A new message that is deleted by now is still one of the events.
    const quick = logged("p:#dev/15", "carol", 15, "oops", { deleted: true });
    assert.deepStrictEqual(input([], [event(quick)]).conversation, [{ id: "m1", new: true, deleted: true, time: t(15), in: "channel" }]);
  });

  it("says a reply answers a message that is not available when the log does not have it", () => {
    const reply = logged("p:#dev/16", "colin", 16, "agreed", { replyTo: "p:#dev/0" });
    assert.strictEqual(input([], [event(reply)]).conversation[0]!.replyTo, ANSWERED_NOT_AVAILABLE);
  });

  it("gives mentions by name, files by name and type, reactions now with who, edited, and a reply also sent to the place", () => {
    const post = logged("p:#dev/17", "carol", 17, "@probe @Colin the report", {
      mentions: ["p:@probe", "p:@colin", "p:@nobody"],
      files: [{ name: "report.pdf", type: "application/pdf", url: "https://files.example/report.pdf", size: 10 }, { url: "https://files.example/x" }],
      edited: true,
    });
    const broadcast = logged("p:#dev/18", "colin", 18, "for everyone", { thread: "p:#dev/17", alsoInPlace: true });
    const reactions: LoggedReaction[] = [
      { message: "p:#dev/17", emoji: ":eyes:", person: "p:@colin", person_name: "Colin", from_me: 0 },
      { message: "p:#dev/17", emoji: ":eyes:", person: "p:@probe", person_name: "probe-app", from_me: 1 },
      { message: "p:#dev/17", emoji: ":+1:", person: "p:@bloom", person_name: "Bloom", from_me: 0 },
    ];
    const [shown, also] = input([post], [event(broadcast)], { reactions }).conversation;
    assert.deepStrictEqual(shown, {
      id: "m1",
      time: t(17),
      author: "Carol",
      authorIs: "person",
      in: "channel",
      text: "@probe @Colin the report",
      mentions: ["Probe", "Colin", "p:@nobody"],
      files: [{ name: "report.pdf", type: "application/pdf" }, {}],
      reactions: { ":eyes:": ["Colin", "Probe"], ":+1:": ["Bloom"] },
      edited: true,
    });
    assert.deepStrictEqual(also, { id: "m2", new: true, time: t(18), author: "Colin", authorIs: "person", thread: "m1", alsoIn: "channel", text: "for everyone" });
  });

  it("names the message an event is about, and gives a reaction's emoji and a notice's text", () => {
    const post = logged("p:#dev/19", "probe", 19, "shipped");
    const edited = logged("p:#dev/20", "carol", 20, "lunch at 1pm?", { edited: true });
    const judged = input(
      [post, edited],
      [
        event(post, "reaction_added", { at: 21 * 60_000, person: "p:@colin", personName: "Colin", text: ":tada:" }),
        event(edited, "edit", { at: 22 * 60_000 }),
        event(undefined, "join", { at: 23 * 60_000, person: "p:@carol", personName: "Carol", text: "invited by Colin" }),
      ],
    );
    assert.deepStrictEqual(judged.events, [
      { what: "added a reaction", message: "m1", by: "Colin", time: t(21), emoji: ":tada:" },
      { what: "edited the message", message: "m2", by: "Carol", time: t(22) },
      { what: "joined the place", by: "Carol", time: t(23), text: "invited by Colin" },
    ]);
    // The edited message is not new; it is marked edited.
    assert.deepStrictEqual(
      judged.conversation.map((m) => [m.id, m.new, m.edited]),
      [
        ["m1", undefined, undefined],
        ["m2", undefined, true],
      ],
    );
  });

  it("says which thread an event about no message shown is in, with the thread's name", () => {
    const topic = "p:#dev/topic";
    const inTopic = logged("p:#dev/26", "carol", 26, "deploy failed", { thread: topic });
    const closed = event(undefined, "system", { at: 27 * 60_000, person: "p:@colin", personName: "Colin", text: "closed the topic", thread: topic });
    const other = event(undefined, "system", { at: 28 * 60_000, person: "p:@colin", personName: "Colin", text: "closed the topic", thread: "p:#dev/other" });
    const started = event(undefined, "system", { at: 29 * 60_000, person: "p:@colin", personName: "Colin", text: 'started the thread "Plan"', thread: draft.address });
    const judged = input([inTopic, draft], [closed, other, started], { threadNames: new Map([[topic, "Deploys"]]) });
    const notice = "a notice from the platform";
    assert.deepStrictEqual(judged.events, [
      { what: notice, thread: "t1", threadName: "Deploys", by: "Colin", time: t(27), text: "closed the topic" },
      { what: notice, thread: "t2", by: "Colin", time: t(28), text: "closed the topic" },
      // A thread whose first message is shown: that message's id.
      { what: notice, thread: "m1", by: "Colin", time: t(29), text: 'started the thread "Plan"' },
    ]);
    assert.deepStrictEqual(judgeRequest(judged).state.new_events, [
      { what: notice, thread: "t1", by: "Colin", time: t(27), text: "closed the topic", thread_name: "Deploys" },
      { what: notice, thread: "t2", by: "Colin", time: t(28), text: "closed the topic" },
      { what: notice, thread: "m1", by: "Colin", time: t(29), text: 'started the thread "Plan"' },
    ]);
  });

  it("says who each person is: the bot first with its other names, a real name that is another, and another bot of this Pots with what it is responsible for", () => {
    const people = new Map<string, LoggedPerson>([
      ["p:@colin", { address: "p:@colin", name: "Colin", real_name: "Colin Zheng", bot: 0 }],
      ["p:@bloom", { address: "p:@bloom", name: "Bloom", real_name: null, bot: null }],
      ["p:@gh", { address: "p:@gh", name: "GitHub", real_name: null, bot: 1 }],
      ["p:@dave", { address: "p:@dave", name: "dave", real_name: "Dave Li", bot: 0 }],
    ]);
    const post = logged("p:#dev/30", "colin", 30, "@Bloom and @GitHub", { mentions: ["p:@bloom", "p:@gh"] });
    const gone = logged("p:#dev/31", "carol", 31, "deleted words", { deleted: true });
    const reactions: LoggedReaction[] = [{ message: "p:#dev/30", emoji: ":eyes:", person: "p:@dave", person_name: "dave", from_me: 0 }];
    const colleagues: Colleague[] = [
      { name: "Bloom", responsibilities: "Marketing", people: ["p:@bloom", "q:@bloom"] },
      { name: "Kit", responsibilities: "Logistics", people: ["q:@kit"] },
    ];
    const judged = input([post, gone], [event(undefined, "join", { at: 32 * 60_000, person: "p:@erin", personName: "Erin" })], {
      people,
      reactions,
      colleagues,
      alsoCalled: ["probe", "Probe the dev", "probe the Dev", " "],
    });
    assert.deepStrictEqual(judged.people, [
      { name: "Probe", is: "me", alsoCalled: ["Probe the dev"] },
      { name: "Colin", is: "person", realName: "Colin Zheng" },
      // Bloom is a bot of this Pots, also where the platform did not say it is a bot.
      { name: "Bloom", is: "bot", responsibilities: "Marketing" },
      { name: "GitHub", is: "bot" },
      { name: "dave", is: "person", realName: "Dave Li" },
      // Not known to the log: as the event names them.
      { name: "Erin" },
    ]);
    assert.deepStrictEqual(judgeRequest(judged).state.people, [
      { name: "Probe", is: "me", also_called: ["Probe the dev"] },
      { name: "Colin", is: "person", real_name: "Colin Zheng" },
      { name: "Bloom", is: "bot", what_this_team_member_is_responsible_for: "Marketing" },
      { name: "GitHub", is: "bot" },
      { name: "dave", is: "person", real_name: "Dave Li" },
      { name: "Erin" },
    ]);
  });

  it("gives what the bot works on now: its children with the place each works for, and its timed wakes, soonest first", () => {
    const thread = logged("p:#dev/40", "colin", 40, "can you fix the login?", { thread: "p:#dev/40" });
    const answer = logged("p:#dev/41", "probe", 41, "on it", { thread: "p:#dev/40" });
    const work: Work = {
      children: [
        { title: "fix the login", place: "p:#dev", at: "p:#dev/40" },
        { title: "write the\nrelease notes", place: "p:#dev", at: "p:#dev/0" },
        { title: "answer Colin", place: "p:#D1", at: "p:#D1/5" },
        { title: "look around", place: "p:#gone" },
        { title: "a routine's look" },
      ],
      wakes: [
        ...Array.from({ length: 11 }, (_, i) => ({ due: (100 + i) * 60_000, note: `check ${i}` })),
        { due: 50 * 60_000, note: `look in on the login fix ${"x".repeat(300)}` },
      ],
    };
    const judged = input([thread, answer], [event(logged("p:#dev/42", "colin", 42, "thanks"))], { work, places: new Map([["p:#D1", { name: "Colin", kind: "dm" }]]) });
    assert.deepStrictEqual(judged.work.tasks, [
      { task: "fix the login", place: "this place", message: "m1" },
      { task: "write the release notes", place: "this place" },
      { task: "answer Colin", place: "Colin (dm)" },
      { task: "look around", place: "p:#gone (place)" },
      { task: "a routine's look" },
    ]);
    assert.strictEqual(judged.work.reminders.length, 10);
    assert.deepStrictEqual(judged.work.reminders[0], { due: t(50), note: `look in on the login fix ${"x".repeat(174)}…` });
    assert.strictEqual(judged.work.reminders[0]!.note.length, 200);
    assert.deepStrictEqual(judged.work.reminders.at(-1), { due: t(108), note: "check 8" });
    const state = judgeRequest(judged).state;
    assert.deepStrictEqual(state.what_this_team_member_is_working_on_now, judged.work.tasks);
    assert.deepStrictEqual(state.reminders_this_team_member_set, judged.work.reminders);
    assert.deepStrictEqual(Object.keys(state), [
      "team_member",
      "what_this_team_member_is_responsible_for",
      "now",
      "place",
      "people",
      "what_this_team_member_is_working_on_now",
      "reminders_this_team_member_set",
      "conversation",
      "new_events",
    ]);
  });

  it("orders messages at the same time as the log logged them, and shows each once", () => {
    const a = logged("p:#dev/21", "colin", 24, "first");
    const b = logged("p:#dev/22", "probe", 24, "second");
    const c = logged("p:#dev/23", "colin", 24, "third");
    // c is among the earlier messages too, as after a backfill.
    assert.deepStrictEqual(
      input([c, b, a], [event(c)]).conversation.map((m) => [m.id, m.text, m.new]),
      [
        ["m1", "first", undefined],
        ["m2", "second", undefined],
        ["m3", "third", true],
      ],
    );
  });

  it("asks the log for each thread's first message and each message answered, the thread of an event in one, and the people", () => {
    assert.deepStrictEqual(judgeInputNeeds([add, mine, logged("p:#dev/24", "colin", 25, "re", { replyTo: "p:#dev/0" })]), ["p:#dev/1", "p:#dev/0"]);
    assert.deepStrictEqual(judgeInputNeeds([draft, add]), []);
    assert.deepStrictEqual(judgeInputNeeds([draft], [event(undefined, "system", { thread: "p:#dev/3" }), event(add)]), ["p:#dev/3"]);
    assert.deepStrictEqual(judgeInputThreadList([draft, ask], [event(undefined, "system", { thread: "p:#dev/topic" })]), ["p:#dev/1", "p:#dev/3", "p:#dev/topic"]);
    // An edit or a reaction in a thread shows the thread too, up to its time; a thread's first message has no thread to show.
    const later = { at: 40 * 60_000, person: "p:@carol" };
    assert.deepStrictEqual(judgeInputThreads([event(reply), event(draft), event(add, "edit", later), event(yes, "reaction_added", later), event(draft, "reaction_added", later)]), [
      { thread: "p:#dev/3", at: reply.at, seq: reply.seq },
      { thread: "p:#dev/1", at: later.at, seq: undefined },
      { thread: "p:#dev/3", at: later.at, seq: undefined },
    ]);
    const reaction: LoggedReaction = { message: "p:#dev/1", emoji: ":+1:", person: "p:@dave", person_name: "Dave", from_me: 0 };
    assert.deepStrictEqual(
      judgeInputPeople([draft, logged("p:#dev/25", "colin", 26, "x", { mentions: ["p:@bloom", "p:@carol"] })], [reaction], [event(undefined, "join", { person: "p:@erin" })]),
      ["p:@probe", "p:@bloom", "p:@colin", "p:@carol", "p:@dave", "p:@erin"],
    );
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
  it.effect("gives the last messages of a place and of a thread that are not deleted, and counts one at the same time as before an event's message when it logged it first", () =>
    Effect.gen(function* () {
      const log = yield* memoryLog();
      const thread = { thread: "mem:#dev/1", threadRoot: "mem:#dev/1" };
      yield* log.apply("mem", "e1", [{ kind: "message", at: 1000, place, message: "mem:#dev/1", fromMe: false, ...by("bloom"), text: "a topic" }]);
      yield* log.apply("mem", "e2", [{ kind: "message", at: 2000, place, message: "mem:#dev/2", fromMe: true, ...by("bot"), ...thread, text: "done" }]);
      yield* log.apply("mem", "e3", [{ kind: "message", at: 2000, place, message: "mem:#dev/3", fromMe: false, ...by("colin"), ...thread, text: "thanks" }]);
      yield* log.apply("mem", "e4", [{ kind: "message", at: 1500, place, message: "mem:#dev/4", fromMe: false, ...by("carol"), ...thread, text: "typo" }]);
      yield* log.apply("mem", "e5", [{ kind: "delete", at: 1600, place, message: "mem:#dev/4", fromMe: false }]);
      const colin = (yield* log.message("mem:#dev/3"))!;
      assert.deepStrictEqual((yield* log.messagesBefore("mem:#dev", colin.at, 10, colin.seq)).map((m) => m.text), ["a topic", "done"]);
      assert.deepStrictEqual((yield* log.messagesBefore("mem:#dev", colin.at, 10)).map((m) => m.text), ["a topic"]);
      assert.deepStrictEqual((yield* log.messagesBefore("mem:#dev", colin.at, 1, colin.seq)).map((m) => m.text), ["done"]);
      // A thread's messages, without its first one.
      assert.deepStrictEqual((yield* log.threadBefore("mem:#dev/1", colin.at, 10, colin.seq)).map((m) => m.text), ["done"]);
      assert.deepStrictEqual((yield* log.threadBefore("mem:#dev/1", 3000, 10)).map((m) => m.text), ["done", "thanks"]);
      // The deleted one is still in the log, for a placeholder.
      assert.notStrictEqual((yield* log.message("mem:#dev/4"))!.deleted_at, null);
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
        { address: "mem:@bloom", name: "bloom", real_name: null, bot: 1 },
        { address: "mem:@colin", name: "colin", real_name: null, bot: 0 },
      ]);
      assert.deepStrictEqual(yield* log.placeList(["mem:#dev", "mem:#nowhere"]), [{ address: "mem:#dev", name: "dev", kind: "channel" }]);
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
      const [first, second, third] = yield* log.messagesBefore("mem:#dev", 4, 10);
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
