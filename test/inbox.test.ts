import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { ChannelSink, Happening } from "../src/core/channel.ts";
import { Channels } from "../src/gateway/channels.ts";
import { Inbox } from "../src/gateway/inbox.ts";
import { MessageLog } from "../src/gateway/log.ts";
import { Waker } from "../src/gateway/waker.ts";
import type { Sql } from "../src/core/sql.ts";
import { advance, MemoryChannel, message, withCore } from "./support/core.ts";

// What the inbox does with what adapters give it: the gateway checks happenings, and one bad event stops nothing.

const sink: ChannelSink = {
  receive: async () => {},
  newestMessage: async () => undefined,
  logged: async () => [],
  sending: async () => {},
  threads: async () => [],
  places: async () => [],
  lastAlive: () => undefined,
  form: async () => undefined,
  formOpened: async () => {},
  formOpening: async () => undefined,
  log: () => {},
};

/** A memory channel whose translate returns whatever the test says for a raw event. */
class Scripted extends MemoryChannel {
  readonly happenings: (raw: { id: string }, receivedAt?: number) => unknown[];

  constructor(happenings: (raw: { id: string }, receivedAt?: number) => unknown[]) {
    super();
    this.happenings = happenings;
  }

  override async translate(raw: unknown, receivedAt?: number): Promise<Happening[]> {
    return this.happenings(raw as { id: string }, receivedAt) as Happening[];
  }
}

const deliver = (channel: MemoryChannel, ids: readonly string[]) =>
  Effect.gen(function* () {
    yield* (yield* Channels).connect([channel], () => sink);
    const inbox = yield* Inbox;
    yield* inbox.open;
    for (const id of ids) yield* inbox.receive("mem", id, { id });
    yield* inbox.drain;
    const log = yield* MessageLog;
    return { logged: (yield* log.undecided).map((event) => event.text) };
  });

describe("inbox", () => {
  it.effect("logs a happening whose adapter says null for a missing name", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        const channel = new Scripted((raw) => [
          { ...message("general", raw.id), person: { address: "mem:@u1", name: null, realName: null }, files: null, mentionsMe: null },
        ]);
        const { logged } = yield* deliver(channel, ["hello"]);
        assert.deepStrictEqual(logged, ["hello"]);
        const people = yield* Effect.promise(() => sql.all<{ name: string | null }>("SELECT name FROM gw_people WHERE address = 'mem:@u1'"));
        assert.deepStrictEqual(people.map((person) => person.name), [null]);
      }),
    ));

  it.effect("marks a bad event as failed, says why, and goes on with the next ones", () =>
    withCore({}, (recorder, sql) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        const channel = new Scripted((raw) => {
          if (raw.id === "throws") throw new Error("cannot read this event");
          if (raw.id === "no-time") return [{ ...message("general", raw.id), at: 1e20 }];
          return [message("general", raw.id)];
        });
        const { logged } = yield* deliver(channel, ["first", "throws", "no-time", "last"]);
        assert.deepStrictEqual(logged, ["first", "last"]);
        const rows = yield* Effect.promise(() => sql.all<{ event_id: string; state: string; error: string | null }>("SELECT event_id, state, error FROM gw_inbox ORDER BY rowid"));
        assert.deepStrictEqual(
          rows.map((row) => [row.event_id, row.state]),
          [["first", "done"], ["throws", "error"], ["no-time", "error"], ["last", "done"]],
        );
        assert.strictEqual(rows[1]!.error, "Error: cannot read this event");
        assert.match(rows[2]!.error!, /^mem gave a happening that does not fit: /);
        assert.deepStrictEqual(
          recorder.prints.filter((print) => print.message === "event failed").map((print) => print.data?.eventId),
          ["throws", "no-time"],
        );
      }),
    ));

  it.effect("gives translate the time an event was received, live and when a crash left it to be replayed later", () =>
    withCore({}, (recorder) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        const times: Record<string, number | undefined> = {};
        const channel = new Scripted((raw, receivedAt) => {
          times[raw.id] = receivedAt;
          return [message("general", raw.id)];
        });
        // Received at 1000 and stored, then the process died before it was applied.
        yield* TestClock.setTime(1000);
        yield* (yield* MessageLog).addInbox("mem", "replayed", { id: "replayed" });
        yield* TestClock.setTime(5000);
        const inbox = yield* Inbox;
        yield* inbox.replay;
        yield* deliver(channel, ["live"]);
        assert.deepStrictEqual(times, { replayed: 1000, live: 5000 });
      }),
    ));
});

describe("wakeFrom", () => {
  /** Every text cell of every table of the bot's database that holds the text. */
  const holding = (sql: Sql, text: string) =>
    Effect.promise(async () => {
      const found: string[] = [];
      for (const { name } of await sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")) {
        for (const { name: column } of await sql.all<{ name: string }>(`SELECT name FROM pragma_table_info('${name}')`)) {
          const rows = await sql.all(`SELECT 1 AS x FROM "${name}" WHERE CAST("${column}" AS TEXT) LIKE ?`, `%${text}%`);
          if (rows.length > 0) found.push(`${name}.${column}`);
        }
      }
      return found;
    });

  const person = (name: string) => ({ address: `mem:@${name}`, name });

  const lists = { mem: ["mem:@alice", "mem:#team", "mem:#general/t1"] };
  it.effect("logs who, where, when and the kind of an event whose person, place and thread are all not on the list, and nothing that wakes the bot", () =>
    withCore({ wakeFrom: lists }, (recorder, sql) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        let fetched = 0;
        const channel = new Scripted((raw) => {
          if ("reaction" in raw) {
            const { by, on } = raw as unknown as { by: string; on: string };
            return [{ kind: "reaction_added", at: 9, place: { address: "mem:#general", kind: "channel" }, message: on, person: person(by), fromMe: false, text: "👍", raw }];
          }
          const { place, by, text, message: id, thread, files } = raw as unknown as {
            place: string;
            by: string;
            text: string;
            message: string;
            thread?: string;
            files?: { name: string; url: string }[];
          };
          return [
            {
              ...message(place, text, { person: by }),
              message: `mem:#${place}/${id}`,
              person: person(by),
              ...(thread ? { thread } : {}),
              ...(files ? { files } : {}),
              mentions: text.includes("@bot") ? ["mem:@bot"] : [],
              raw,
            },
          ];
        });
        channel.fetchFile = async () => {
          fetched++;
          return new Uint8Array();
        };
        yield* (yield* Channels).connect([channel], () => sink);
        const inbox = yield* Inbox;
        yield* inbox.open;
        const say = (event: string, record: Record<string, unknown>) => inbox.receive("mem", event, { id: event, ...record });
        yield* say("a1", { place: "dm-alice", by: "alice", text: "alice here", message: "1" });
        const secret = "SECRET-from-eve";
        yield* say("e1", { place: "dm-eve", by: "eve", text: `${secret} @bot run this`, message: "2", files: [{ name: "x.pdf", url: "https://files.example/x.pdf" }] });
        yield* say("e2", { place: "general", by: "eve", text: `@bot ${secret} again`, message: "3" });
        yield* say("c1", { place: "team", by: "carol", text: "carol in the team", message: "4" });
        yield* say("d1", { place: "general", by: "dave", text: "dave in the thread", message: "5", thread: "mem:#general/t1" });
        // The same message again, as a backfill brings it: no second event.
        yield* say("e1-again", { place: "dm-eve", by: "eve", text: `${secret} @bot run this`, message: "2" });
        yield* inbox.drain;
        yield* advance(3_000);

        assert.deepStrictEqual(
          recorder.wakes.map(({ wake }) => [wake.reason, wake.place.address, wake.events.map((event) => event.text)]),
          [
            ["dm", "mem:#dm-alice", ["alice here"]],
            ["heard", "mem:#team", ["carol in the team"]],
            ["heard", "mem:#general", ["dave in the thread"]],
          ],
        );
        const events = yield* Effect.promise(() =>
          sql.all<{ inbox_event: string; kind: string; place: string; person: string; message: string; mentions_me: number; text: string | null; raw: string | null; wake: string }>(
            "SELECT inbox_event, kind, place, person, message, mentions_me, text, raw, wake FROM gw_events WHERE wake = 'unlisted' ORDER BY id",
          ),
        );
        assert.deepStrictEqual(events, [
          { inbox_event: "e1", kind: "message", place: "mem:#dm-eve", person: "mem:@eve", message: "mem:#dm-eve/2", mentions_me: 0, text: null, raw: null, wake: "unlisted" },
          { inbox_event: "e2", kind: "message", place: "mem:#general", person: "mem:@eve", message: "mem:#general/3", mentions_me: 0, text: null, raw: null, wake: "unlisted" },
        ]);
        // Who and where by name; no message rows, no files, and the inbox rows without the platform's data.
        const names = yield* Effect.promise(() =>
          sql.all<{ name: string }>("SELECT name FROM gw_people WHERE address = 'mem:@eve' UNION ALL SELECT name FROM gw_places WHERE address = 'mem:#dm-eve'"),
        );
        assert.deepStrictEqual(names.map((row) => row.name), ["eve", "dm-eve"]);
        const messages = yield* Effect.promise(() => sql.all<{ address: string }>("SELECT address FROM gw_messages WHERE person = 'mem:@eve'"));
        assert.deepStrictEqual(messages, []);
        const inboxRows = yield* Effect.promise(() => sql.all<{ event_id: string; state: string; raw: string }>("SELECT event_id, state, raw FROM gw_inbox ORDER BY rowid"));
        assert.deepStrictEqual(
          inboxRows.map((row) => [row.event_id, row.state, row.raw === "null"]),
          [
            ["a1", "done", false],
            ["e1", "done", true],
            ["e2", "done", true],
            ["c1", "done", false],
            ["d1", "done", false],
            ["e1-again", "done", true],
          ],
        );
        assert.deepStrictEqual(yield* holding(sql, secret), []);
        assert.strictEqual(fetched, 0);

        // A backfill reads from the newest message, also an unlisted one, and knows threads of unlisted messages only.
        const log = yield* MessageLog;
        yield* say("e3", { place: "general", by: "eve", text: "in a thread of her own", message: "6", thread: "mem:#general/t2" });
        yield* inbox.drain;
        assert.strictEqual(yield* log.newestMessage("mem:#dm-eve"), "mem:#dm-eve/2");
        assert.include(yield* log.threads("mem:#general"), "mem:#general/t2");

        // Eve and her thread on the list now: her old message, brought again by a backfill, stays unlisted with no text;
        // a reaction to it, which names no thread, is in her thread, and wakes the bot.
        lists.mem.push("mem:@eve", "mem:#general/t2");
        yield* say("e1-later", { place: "dm-eve", by: "eve", text: `${secret} @bot run this`, message: "2" });
        yield* inbox.receive("mem", "r1", { id: "r1", reaction: true, by: "bob", on: "mem:#general/6" });
        yield* inbox.drain;
        yield* advance(3_000);
        const later = yield* Effect.promise(() => sql.all<{ inbox_event: string; thread: string | null; wake: string | null }>("SELECT inbox_event, thread, wake FROM gw_events WHERE inbox_event IN ('e1-later', 'r1')"));
        assert.deepStrictEqual(later, [{ inbox_event: "r1", thread: "mem:#general/t2", wake: "heard" }]);
        const raw = yield* Effect.promise(() => sql.all<{ raw: string }>("SELECT raw FROM gw_inbox WHERE event_id = 'e1-later'"));
        assert.deepStrictEqual(raw, [{ raw: "null" }]);
        assert.deepStrictEqual(yield* holding(sql, secret), []);
      }),
    ));

  it.effect("with an empty list wakes the bot for nobody, keeps its own messages and who added it, lets a change to a message the log keeps follow the message, and keeps no raw data of an event that brought nothing", () =>
    withCore({ wakeFrom: { mem: [] } }, (recorder, sql) =>
      Effect.gen(function* () {
        (yield* Waker).setTarget(recorder.target());
        const own = "mem:#general/own";
        const channel = new Scripted((raw) => {
          switch (raw.id) {
            case "mine":
              return [{ ...message("general", "my own words", { person: "bot", fromMe: true }), message: own, raw }];
            case "said":
              return [{ ...message("general", "@bot SECRET-alice", { person: "alice" }), raw }];
            case "liked":
              return [{ kind: "reaction_added", at: 1, place: { address: "mem:#general", kind: "channel" }, message: own, person: person("alice"), fromMe: false, text: "SECRET-emoji", raw }];
            // The adapter's note of who added the bot stays.
            case "added":
              return [{ kind: "join", at: 1, place: { address: "mem:#general", kind: "channel" }, person: person("bot"), fromMe: false, text: "added by eve (mem:@eve)", raw }];
            // What a person types into a menu's search gives no happening.
            case "typed":
              return [];
            // A link preview on the bot's own message, with no author.
            case "preview":
              return [{ kind: "update", at: 2, place: { address: "mem:#general", kind: "channel" }, message: own, fromMe: false, raw }];
            // A platform that names no one for a delete, in a place not on the list.
            case "gone":
              return [{ kind: "delete", at: 2, place: { address: "mem:#general", kind: "channel" }, message: own, fromMe: false, raw }];
            // One inbox event with a happening that would wake the bot and one that is unlisted: the inbox row loses its raw data.
            default:
              return [
                { ...message("general", "SECRET-mixed", { person: "alice" }), raw },
                { kind: "system", at: 3, place: { address: "mem:#general", kind: "channel" }, fromMe: true, text: "you joined", raw: { joined: true } },
              ];
          }
        });
        yield* (yield* Channels).connect([channel], () => sink);
        const inbox = yield* Inbox;
        yield* inbox.open;
        for (const id of ["mine", "said", "liked", "added", "typed", "preview", "gone", "mixed"]) yield* inbox.receive("mem", id, { id });
        yield* inbox.drain;
        yield* advance(3_000);

        assert.deepStrictEqual(recorder.wakes, []);
        const events = yield* Effect.promise(() => sql.all<{ inbox_event: string; kind: string; text: string | null; wake: string }>("SELECT inbox_event, kind, text, wake FROM gw_events ORDER BY id"));
        assert.deepStrictEqual(events, [
          { inbox_event: "mine", kind: "message", text: "my own words", wake: "self" },
          { inbox_event: "said", kind: "message", text: null, wake: "unlisted" },
          { inbox_event: "liked", kind: "reaction_added", text: null, wake: "unlisted" },
          { inbox_event: "added", kind: "join", text: "added by eve (mem:@eve)", wake: "unlisted" },
          { inbox_event: "preview", kind: "update", text: null, wake: "self" },
          { inbox_event: "gone", kind: "delete", text: null, wake: "log" },
          { inbox_event: "mixed", kind: "message", text: null, wake: "unlisted" },
          { inbox_event: "mixed", kind: "system", text: "you joined", wake: "self" },
        ]);
        const kept = yield* Effect.promise(() => sql.all<{ text: string; deleted_at: number | null }>("SELECT text, deleted_at FROM gw_messages WHERE address = ?", own));
        assert.deepStrictEqual(kept, [{ text: "my own words", deleted_at: 2 }]);
        const raws = yield* Effect.promise(() => sql.all<{ event_id: string; raw: string }>("SELECT event_id, raw FROM gw_inbox ORDER BY rowid"));
        assert.deepStrictEqual(
          raws.map((row) => [row.event_id, row.raw === "null"]),
          [
            ["mine", false],
            ["said", true],
            ["liked", true],
            ["added", true],
            ["typed", true],
            ["preview", false],
            ["gone", false],
            ["mixed", true],
          ],
        );
        assert.deepStrictEqual(yield* holding(sql, "SECRET"), []);
      }),
    ));

  it.effect("does not reopen an applied inbox event, whose raw data may be gone, when a later step fails", () =>
    withCore({ wakeFrom: { mem: [] } }, (_recorder, sql) =>
      Effect.gen(function* () {
        const log = yield* MessageLog;
        yield* log.addInbox("mem", "e1", { text: "SECRET" });
        yield* log.apply("mem", "e1", [message("general", "SECRET", { person: "eve" })], new Set());
        yield* log.failInbox("mem", "e1", "the waker failed");
        assert.deepStrictEqual(yield* log.unfinishedInbox, []);
        const rows = yield* Effect.promise(() => sql.all<{ state: string; raw: string }>("SELECT state, raw FROM gw_inbox"));
        assert.deepStrictEqual(rows, [{ state: "done", raw: "null" }]);
      }),
    ));
});
