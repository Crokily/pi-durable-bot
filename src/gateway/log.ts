import { Clock, Context, Effect, Layer } from "effect";
import type { Address, AutomaticLine, ButtonPress, Happening, PersonInfo, PlaceInfo, PlaceKind } from "../core/channel.ts";
import type { Sql, SqlExecutor } from "../core/sql.ts";
import type { PlaceWake } from "../core/wake.ts";
import { LogError } from "./errors.ts";

/**
 * The lines Pots posts for the bot in gw_outbox, by their send IDs: while the run asks its model again (stuck), when it
 * ended (ended), and when Pots stopped checking its model (unchecked); paused only in earlier versions. Each ID starts
 * with its kind and ends with its place. A send of the agent's or the command line may not take such an ID (LINE_ID),
 * and one from before that rule rarely ends with its place.
 */
export const LINE_IDS =
  "((send_id LIKE 'stuck:%' OR send_id LIKE 'paused:%' OR send_id LIKE 'ended:%' OR send_id LIKE 'unchecked:%') AND substr(send_id, -length(to_address) - 1) = ':' || to_address)";
export const LINE_ID = /^(stuck|paused|ended|unchecked):/;

/**
 * The gateway's tables: the inbox, the message log and the outbox. They share the bot's SQLite file with
 * pi-durable (tables `pi_`) and the bot (tables `bot_`). The agent reads them with read-only SQL, so the
 * names and columns are part of its prompt (LOG_SCHEMA).
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS gw_inbox (
  channel TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  raw TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'new',
  error TEXT,
  once_message TEXT,
  later_press INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel, event_id)
);
CREATE INDEX IF NOT EXISTS gw_inbox_state ON gw_inbox (state);

CREATE TABLE IF NOT EXISTS gw_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  inbox_event TEXT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  place TEXT,
  thread TEXT,
  message TEXT,
  person TEXT,
  from_me INTEGER NOT NULL DEFAULT 0,
  mentions_me INTEGER NOT NULL DEFAULT 0,
  text TEXT,
  raw TEXT,
  wake TEXT
);
CREATE INDEX IF NOT EXISTS gw_events_place ON gw_events (place, at);
CREATE INDEX IF NOT EXISTS gw_events_message ON gw_events (message);
CREATE INDEX IF NOT EXISTS gw_events_undecided ON gw_events (id) WHERE wake IS NULL;

CREATE TABLE IF NOT EXISTS gw_messages (
  address TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  place TEXT,
  thread TEXT,
  person TEXT,
  from_me INTEGER NOT NULL DEFAULT 0,
  mentions_me INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL DEFAULT '',
  mentions TEXT,
  files TEXT,
  at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER,
  send_id TEXT,
  raw TEXT,
  reply_to TEXT,
  also_in_place INTEGER NOT NULL DEFAULT 0,
  quote TEXT,
  forwarded_from TEXT,
  previews TEXT,
  deleted_text TEXT
);
CREATE INDEX IF NOT EXISTS gw_messages_place ON gw_messages (place, at);
CREATE INDEX IF NOT EXISTS gw_messages_thread ON gw_messages (thread, at);
CREATE INDEX IF NOT EXISTS gw_messages_own ON gw_messages (place) WHERE from_me = 1 AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS gw_places (
  address TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  name TEXT,
  kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  description TEXT
);

CREATE TABLE IF NOT EXISTS gw_people (
  address TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  name TEXT,
  real_name TEXT,
  updated_at INTEGER NOT NULL,
  bot INTEGER
);

CREATE TABLE IF NOT EXISTS gw_threads (
  address TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gw_outbox (
  send_id TEXT PRIMARY KEY,
  to_address TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  answering TEXT
);
CREATE INDEX IF NOT EXISTS gw_outbox_lines ON gw_outbox (to_address, created_at) WHERE ${LINE_IDS};
CREATE INDEX IF NOT EXISTS gw_outbox_sent ON gw_outbox (sent_at);

CREATE TABLE IF NOT EXISTS gw_pending_wakes (
  id TEXT PRIMARY KEY,
  wake TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gw_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** Columns added to tables after their first version: a log from before gets them when it opens. */
const ADDED_COLUMNS: readonly (readonly [table: string, column: string, definition: string])[] = [
  ["gw_inbox", "once_message", "TEXT"],
  ["gw_inbox", "later_press", "INTEGER NOT NULL DEFAULT 0"],
  ["gw_messages", "reply_to", "TEXT"],
  ["gw_messages", "also_in_place", "INTEGER NOT NULL DEFAULT 0"],
  ["gw_places", "description", "TEXT"],
  ["gw_people", "bot", "INTEGER"],
  ["gw_outbox", "answering", "TEXT"],
  ["gw_messages", "quote", "TEXT"],
  ["gw_messages", "forwarded_from", "TEXT"],
  ["gw_messages", "previews", "TEXT"],
  ["gw_messages", "deleted_text", "TEXT"],
];

/** What the agent is told about these tables. Keep in sync with SCHEMA. */
export const LOG_SCHEMA = `Times are Unix ms. Columns that hold an address (place, thread, message, person, to_address) hold the address strings that the pots command takes.
- gw_events(id, channel, kind, at, place, thread, message, person, from_me, mentions_me, text, raw, wake)
  Everything that happened, in order: kind is message, edit, delete, reaction_added, reaction_removed, join, leave, update (a change to a message that is not its text, for example a link preview), system (a notice from the platform, such as a pin, a new channel name or a thread that started; its text says what happened), command, interaction (someone used a button or a menu), form (someone submitted a form of yours, or one did not open), form_opened (a button opened a form of yours; its submission comes as form), or another word the channel uses.
  text: the message text for message and edit, the emoji for reactions, what happened for system, interaction, form and form_opened. from_me = 1: done by you (for update: a change to your own message). raw: the platform's data (JSON), for details and for call.
  wake: how the gateway handled the event: self (yours, no notice), log (only logged), unlisted (neither its person, place nor thread is in its channel's wakeFrom: only who, where, when and the kind are kept, and for join and leave who did it; no text, files or raw, and no gw_messages row), mention, dm, relevant (the judge saw a need), judge_no (the judge saw none), heard (no judge set), interaction (your button, menu, command or form was used), steer. NULL: not decided yet.
- gw_messages(address, channel, place, thread, person, from_me, mentions_me, text, mentions, files, at, edited_at, deleted_at, send_id, raw, reply_to, also_in_place, quote, forwarded_from, previews, deleted_text)
  One row per message with its current text. thread: the thread the message is in; the first message of a thread has its own address there. reply_to: the message it answers, where the platform marks a reply (Discord, Telegram, Teams chats). also_in_place = 1: a reply in a thread that the place shows too (Slack's "Also send to channel"). quote: the line the app draws above a reply, as the reply carries it (JSON: author, text). forwarded_from: set for a forwarded message, to where it comes from ('' when the platform does not say). previews: link previews (JSON: site, title, text, url).
  deleted_at is set for deleted messages; the text stays. deleted_text: the line the platform shows in a deleted message's place, if any. mentions and files are JSON.
- gw_places(address, channel, name, kind, description): kind is channel, dm (one-to-one), group or forum (a list of threads, such as a Discord forum or a Telegram group with topics). description: what the place is for, as the platform shows it.
- gw_people(address, channel, name, real_name, bot): bot = 1 for a bot or an app, 0 for a person, NULL when the platform did not say.
- gw_threads(address, channel, name): the names of threads that have one, such as a Discord thread or a Telegram topic.
- gw_outbox(send_id, to_address, text, state, message, created_at, sent_at, answering): what you sent with send, and Pots' own lines while your model could not answer (answering: the message the line answers).
- gw_inbox(channel, event_id, received_at, raw, state, error, once_message, later_press): the raw events as received. For single-use buttons, once_message is the message they are on. later_press is 1 after the first press.
- gw_forms(name, form, updated_at): the forms stored with pots form add; form is the platform's JSON.
- gw_spans(span_id, trace_id, parent_id, name, start_at, end_at, status, error, attributes, links): what the gateway did, the last 7 days. One trace per wake: name wake (attributes reason, place, events, submission), its sends (name send, attributes send, to, result). pots trace shows them.
Text search: LIKE, for example text LIKE '%invoice%'.`;

/** A new logged event that needs a wake decision. */
export interface UndecidedEvent {
  id: number;
  channel: string;
  kind: string;
  at: number;
  place: string | null;
  place_name: string | null;
  place_kind: PlaceKind | null;
  thread: string | null;
  message: string | null;
  person: string | null;
  person_name: string | null;
  from_me: number;
  mentions_me: number;
  text: string | null;
  /** The files of the message the event is about, as JSON, from gw_messages. */
  files: string | null;
  place_description: string | null;
}

export interface LoggedMessage {
  address: string;
  place: string | null;
  thread: string | null;
  person: string | null;
  person_name: string | null;
  /** 1: the person is a bot or an app; 0: a person; null: the platform did not say. */
  person_bot: number | null;
  from_me: number;
  text: string;
  at: number;
  edited_at: number | null;
  deleted_at: number | null;
  /** The message this one answers, where the platform marks it. */
  reply_to: string | null;
  /** 1: a message in a thread that the place shows too. */
  also_in_place: number;
  /** People mentioned, as JSON. */
  mentions: string | null;
  /** Files, as JSON. */
  files: string | null;
  /** The line the app draws above a reply, as JSON {author, text, deleted}, where the adapter gave it. */
  quote: string | null;
  /** Forwarded: where from, or "" when the platform does not say. */
  forwarded_from: string | null;
  /** Link previews, as JSON. */
  previews: string | null;
  /** The line the platform shows in a deleted message's place. */
  deleted_text: string | null;
  /** The log's order: of two messages at the same time, the one it logged first has the lower seq (rowid). */
  seq: number;
}

/** A reaction a message has now: an emoji and who put it there. */
export interface LoggedReaction {
  message: string;
  emoji: string;
  person: string | null;
  person_name: string | null;
  from_me: number;
}

/** A person as the log knows them. */
export interface LoggedPerson {
  address: string;
  name: string | null;
  bot: number | null;
}

const MESSAGE_SELECT = `SELECT m.address, m.place, m.thread, m.person, p.name AS person_name, p.bot AS person_bot, m.from_me, m.text, m.at, m.edited_at,
  m.deleted_at, m.reply_to, m.also_in_place, m.mentions, m.files, m.quote, m.forwarded_from, m.previews, m.deleted_text, m.rowid AS seq
  FROM gw_messages m LEFT JOIN gw_people p ON p.address = m.person`;

/** A line the app shows between messages, from an event: someone joined or left, a pin, a new name, a thread that started. */
export interface LoggedNotice {
  id: number;
  kind: string;
  at: number;
  thread: string | null;
  person: string | null;
  person_name: string | null;
  from_me: number;
  text: string | null;
}

/** A thread of a place whose first message the log does not have: its first and last message times. */
export interface RootlessThread {
  thread: string;
  first: number;
  last: number;
}

/** An event's place in the log's order: its time, then its ID. */
export interface EventAt {
  at: number;
  id: number;
}

/** Where a view of a place ends: at the newest event, its message's seq breaking ties of time. */
export interface ViewEnd {
  at: number;
  seq: number;
}

export interface InboxRow {
  channel: string;
  event_id: string;
  received_at: number;
  raw: string;
}

/** A line Pots posts for the bot, unless the bot has spoken in the place since the failure. */
export interface OutageNotice {
  readonly sendId: string;
  readonly place: Address;
  readonly text: string;
  readonly since: number;
  readonly answering?: Address;
}

export interface OutboxRecord {
  send_id: string;
  to_address: string;
  text: string;
  state: string;
  message: string | null;
  created_at: number;
  /** Of Pots' own automatic line: the message it answers. */
  answering: string | null;
}

/**
 * The gateway's tables, as effects. The statements run on the connection the bot shares with pi-durable; times come
 * from the Clock, so tests control them.
 */
export class MessageLog extends Context.Service<
  MessageLog,
  {
    // Inbox
    /** When the event was received, in Unix ms, and whether this was the first listed press on a single-use message.
     * Undefined when the event ID is already known. */
    addInbox(channel: string, eventId: string, raw: unknown, once?: ButtonPress, wakeFrom?: ReadonlySet<Address>): Effect.Effect<{ receivedAt: number; first: boolean } | undefined, LogError>;
    readonly unfinishedInbox: Effect.Effect<InboxRow[], LogError>;
    failInbox(channel: string, eventId: string, error: string): Effect.Effect<void, LogError>;
    /**
     * Write the happenings of one inbox event to the log and mark the event done, in one transaction.
     * Returns the new events that still need a wake decision. wakeFrom: the channel's list of the addresses that may
     * wake the bot, when it has one (see applyOne).
     */
    apply(channel: string, eventId: string, happenings: readonly Happening[], wakeFrom?: ReadonlySet<Address>): Effect.Effect<UndecidedEvent[], LogError>;
    readonly undecided: Effect.Effect<UndecidedEvent[], LogError>;
    setWake(ids: readonly number[], wake: string): Effect.Effect<void, LogError>;
    /**
     * Decide events for a wake: their decision and the wake itself, in one transaction, before the bot gets the wake.
     * After a crash the same wake, with the same ID, is delivered again instead of deciding the events anew.
     */
    recordWake(wake: PlaceWake, ids: readonly number[], decision: string): Effect.Effect<void, LogError>;
    /** The bot has the wake. */
    wakeDelivered(id: string): Effect.Effect<void, LogError>;
    /** Wakes decided and not yet known to be delivered, oldest first. */
    readonly pendingWakes: Effect.Effect<PlaceWake[], LogError>;
    // Reads for backfill and the judge
    newestMessage(place: Address): Effect.Effect<Address | undefined, LogError>;
    /** The raw data of a message and of the messages in the thread it starts, newest first, at most 10. */
    raws(message: Address, only?: "own"): Effect.Effect<unknown[], LogError>;
    threads(place: Address): Effect.Effect<Address[], LogError>;
    /** The places of a channel account that the log knows. */
    places(channel: string): Effect.Effect<Address[], LogError>;
    message(address: Address): Effect.Effect<LoggedMessage | undefined, LogError>;
    /** The messages with these addresses that the log has. */
    messages(addresses: readonly Address[]): Effect.Effect<LoggedMessage[], LogError>;
    /** Of these addresses, the messages a delete event is logged for. */
    deletedMessages(addresses: readonly Address[]): Effect.Effect<Address[], LogError>;
    /** The reactions these messages have now, in the order they were added. */
    reactions(messages: readonly Address[]): Effect.Effect<LoggedReaction[], LogError>;
    /** The people with these addresses that the log knows. */
    people(addresses: readonly Address[]): Effect.Effect<LoggedPerson[], LogError>;
    /**
     * The place's own messages up to the end, as its main view shows them: those in no thread, those that start one, and
     * replies also sent to the place; deleted ones only where a mark of them stays (replies left, or a line in their place).
     * The last `limit`, oldest first; byActivity: the last by their thread's last message (a forum's list).
     */
    placeMessages(place: Address, end: ViewEnd, limit: number, byActivity: boolean): Effect.Effect<LoggedMessage[], LogError>;
    /** The place's threads whose first message the log does not have, up to the end: the last `limit` by first (or last) message. */
    rootlessThreads(place: Address, end: ViewEnd, limit: number, byActivity: boolean): Effect.Effect<RootlessThread[], LogError>;
    /** The replies of these threads up to the end, without their first messages, oldest first; deleted ones only with a line in their place. */
    replies(threads: readonly Address[], end: ViewEnd): Effect.Effect<LoggedMessage[], LogError>;
    /** The joins, leaves and notices of a place from `from` up to `to`, in order, the events in `except` left out. */
    notices(place: Address, from: number, to: number, except: readonly number[]): Effect.Effect<LoggedNotice[], LogError>;
    /**
     * The messages of a place that came after the bot last saw it, before the event `before`, up to the event `to`, in the
     * log's order (time, then event ID): after the last event there that woke it or reached its run, or that it made
     * itself (a message, a reaction, an edit). Pots' own lines while the model cannot answer are not the bot seeing it.
     */
    unseen(place: Address, before: EventAt, to: EventAt): Effect.Effect<Address[], LogError>;
    /** The names of these threads, for those that have one. */
    threadNames(threads: readonly Address[]): Effect.Effect<Map<Address, string>, LogError>;
    // Outbox
    /** At the front of the outbox line: the send ID to use, or undefined to skip the notice. Reads only. */
    lineId(notice: OutageNotice, lineOf: (address: Address) => Address): Effect.Effect<string | undefined, LogError>;
    outbox(sendId: string): Effect.Effect<OutboxRecord | undefined, LogError>;
    outboxStart(sendId: string, to: Address, text: string, line?: AutomaticLine): Effect.Effect<void, LogError>;
    outboxDone(sendId: string, message: Address): Effect.Effect<void, LogError>;
    // State
    getState(key: string): Effect.Effect<string | undefined, LogError>;
    setState(key: string, value: string): Effect.Effect<void, LogError>;
  }
>()("pots/gateway/MessageLog") {
  /** Create the tables when they are missing. */
  static layer(sql: Sql): Layer.Layer<MessageLog, LogError> {
    return Layer.effect(
      MessageLog,
      Effect.gen(function* () {
        yield* db(() => sql.exec(SCHEMA));
        // A log from before a column was added gets it. In a transaction: it holds the write lock from the check on, so
        // two processes that open the same log do not both add it.
        yield* db(() =>
          sql.transaction(async (tx) => {
            for (const [table, column, definition] of ADDED_COLUMNS) {
              const columns = new Set((await tx.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((each) => each.name));
              if (!columns.has(column)) await tx.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            }
            await tx.exec("CREATE INDEX IF NOT EXISTS gw_inbox_once ON gw_inbox (channel, once_message) WHERE once_message IS NOT NULL");
          }),
        );
        // A message that replies came to before it, logged without a thread, starts their thread (also in a log from before).
        yield* db(() =>
          sql.run(
            `UPDATE gw_messages SET thread = address WHERE thread IS NULL
             AND EXISTS (SELECT 1 FROM gw_messages r WHERE r.thread = gw_messages.address AND r.address != gw_messages.address)`,
          ),
        );
        return MessageLog.of(makeLog(sql));
      }),
    );
  }
}

/**
 * Has this DM reached the bot? Before the decision there may be no event yet. Recording the
 * decision and its pending wake is atomic. A single wake can carry several messages.
 */
export async function dmHandedOver(sql: SqlExecutor, message: Address): Promise<boolean> {
  const row = await sql.get(
    `SELECT 1 FROM gw_events e
     WHERE e.message = ? AND e.kind = 'message' AND e.wake IN ('dm', 'steer')
       AND NOT EXISTS (
         SELECT 1 FROM gw_pending_wakes p, json_each(p.wake, '$.events') item
         WHERE json_extract(item.value, '$.id') = e.id
       )`,
    message,
  );
  return row !== undefined;
}

/** A statement on the shared connection. */
export const db = <A>(run: () => Promise<A>): Effect.Effect<A, LogError> => Effect.tryPromise({ try: run, catch: LogError.from });

/** A statement that needs the current time. */
const dbAt = <A>(run: (now: number) => Promise<A>): Effect.Effect<A, LogError> => Effect.flatMap(Clock.currentTimeMillis, (now) => db(() => run(now)));

function makeLog(sql: Sql): MessageLog["Service"] {
  return {
    addInbox: (channel, eventId, raw, once, wakeFrom) =>
      dbAt(async (now) => {
        // An unlisted person must not close the question for someone on the list. As in applyOne, a click that
        // doesn't name a thread takes the message's. The channel can answer without waiting for translation.
        let message = once?.message;
        if (once && wakeFrom && !onList(wakeFrom, once.person, once.place, once.thread)) {
          const known = !once.thread && await sql.get<{ thread: string | null }>("SELECT thread FROM gw_messages WHERE address = ?", once.message);
          if (!known || !known.thread || !wakeFrom.has(known.thread)) message = undefined;
        }
        // Decide the first press in the insert itself. Another press can arrive before the first reaches the log,
        // and a crash can leave both in the inbox, or leave a press to be delivered again.
        const added = await sql.get<{ later_press: number }>(
          `INSERT INTO gw_inbox (channel, event_id, received_at, raw, once_message, later_press)
           VALUES (?, ?, ?, ?, ?, EXISTS (SELECT 1 FROM gw_inbox WHERE channel = ? AND once_message = ?))
           ON CONFLICT DO NOTHING RETURNING later_press`,
          channel, eventId, now, JSON.stringify(raw), message ?? null, channel, message ?? null,
        );
        return added && { receivedAt: now, first: message !== undefined && !added.later_press };
      }),

    unfinishedInbox: db(() => sql.all<InboxRow>("SELECT channel, event_id, received_at, raw FROM gw_inbox WHERE state != 'done' ORDER BY received_at, rowid")),

    failInbox: (channel, eventId, error) =>
      // Not an event already applied, whose raw data may be gone: a failure after its transaction does not replay it.
      db(() => sql.run("UPDATE gw_inbox SET state = 'error', error = ? WHERE channel = ? AND event_id = ? AND state != 'done'", error, channel, eventId)),

    apply: (channel, eventId, happenings, wakeFrom) =>
      dbAt(async (now) => {
        const ids = await sql.transaction(async (tx) => {
          const ids: number[] = [];
          let dropsRaw = false;
          for (const happening of happenings) {
            const applied = await applyOne(tx, channel, eventId, happening, now, wakeFrom);
            if (applied.id !== undefined) ids.push(applied.id);
            dropsRaw ||= applied.dropsRaw;
          }
          // The platform's data of an event that brought an unlisted happening, or a copy of an unlisted person's
          // message, holds what the log keeps no copy of: it goes in the same transaction that decides the event. So
          // does that of an event that brought nothing on a channel with a list, such as what a person types into a
          // menu's search: nobody decided who sent it.
          await tx.run(
            "UPDATE gw_inbox SET state = 'done', error = NULL, raw = CASE WHEN ? THEN 'null' ELSE raw END WHERE channel = ? AND event_id = ?",
            dropsRaw || (wakeFrom !== undefined && happenings.length === 0) ? 1 : 0,
            channel,
            eventId,
          );
          return ids;
        });
        const undecided: UndecidedEvent[] = [];
        for (const id of ids) {
          const row = await sql.get<UndecidedEvent>(`${UNDECIDED_SELECT} WHERE e.id = ? AND e.wake IS NULL`, id);
          if (row) undecided.push(row);
        }
        return undecided;
      }),

    undecided: db(() => sql.all<UndecidedEvent>(`${UNDECIDED_SELECT} WHERE e.wake IS NULL ORDER BY e.id`)),

    setWake: (ids, wake) => db(() => decide(sql, ids, wake)),

    recordWake: (wake, ids, decision) =>
      dbAt((now) =>
        sql.transaction(async (tx) => {
          await tx.run("INSERT OR IGNORE INTO gw_pending_wakes (id, wake, decided_at) VALUES (?, ?, ?)", wake.id, JSON.stringify(wake), now);
          await decide(tx, ids, decision);
        }),
      ),

    wakeDelivered: (id) => db(() => sql.run("DELETE FROM gw_pending_wakes WHERE id = ?", id)),

    pendingWakes: db(async () =>
      (await sql.all<{ wake: string }>("SELECT wake FROM gw_pending_wakes ORDER BY decided_at, rowid")).map((row) => JSON.parse(row.wake) as PlaceWake),
    ),

    // The unlisted messages, which have no message row, count too: a backfill need not read them again.
    newestMessage: (place) =>
      db(
        async () =>
          (
            await sql.get<{ address: string }>(
              `SELECT address FROM (SELECT address, at FROM gw_messages WHERE place = ?
               UNION ALL SELECT message AS address, at FROM gw_events WHERE place = ? AND kind = 'message' AND wake = 'unlisted' AND message IS NOT NULL)
               ORDER BY at DESC LIMIT 1`,
              place,
              place,
            )
          )?.address,
      ),

    raws: (message, only) =>
      db(async () => {
        const rows = only === "own"
          ? await sql.all<{ raw: string }>("SELECT raw FROM gw_messages WHERE address = ? AND from_me = 1 AND raw IS NOT NULL", message)
          : await sql.all<{ raw: string }>("SELECT raw FROM gw_messages WHERE (address = ? OR thread = ?) AND raw IS NOT NULL ORDER BY at DESC LIMIT 10", message, message);
        return rows.map((row) => JSON.parse(row.raw) as unknown);
      }),

    threads: (place) =>
      db(async () => {
        const rows = await sql.all<{ thread: string }>(
          `SELECT thread FROM (SELECT thread, at FROM gw_messages WHERE place = ? AND thread IS NOT NULL
           UNION ALL SELECT thread, at FROM gw_events WHERE place = ? AND thread IS NOT NULL AND wake = 'unlisted')
           GROUP BY thread ORDER BY max(at) DESC`,
          place,
          place,
        );
        return rows.map((row) => row.thread);
      }),

    places: (channel) =>
      db(async () => (await sql.all<{ address: string }>("SELECT address FROM gw_places WHERE channel = ? ORDER BY address", channel)).map((row) => row.address)),

    message: (address) => db(() => sql.get<LoggedMessage>(`${MESSAGE_SELECT} WHERE m.address = ?`, address)),

    messages: (addresses) =>
      addresses.length === 0
        ? Effect.succeed([])
        : db(() => sql.all<LoggedMessage>(`${MESSAGE_SELECT} WHERE m.address IN (SELECT value FROM json_each(?))`, JSON.stringify(addresses))),

    deletedMessages: (addresses) =>
      addresses.length === 0
        ? Effect.succeed([])
        : db(async () =>
            (
              await sql.all<{ message: string }>(
                "SELECT DISTINCT message FROM gw_events WHERE kind = 'delete' AND message IN (SELECT value FROM json_each(?))",
                JSON.stringify(addresses),
              )
            ).map((row) => row.message),
          ),

    reactions: (messages) =>
      messages.length === 0
        ? Effect.succeed([])
        : db(async () => {
            const rows = await sql.all<LoggedReaction & { kind: string }>(
              `SELECT e.message, e.text AS emoji, e.person, p.name AS person_name, e.from_me, e.kind
               FROM gw_events e LEFT JOIN gw_people p ON p.address = e.person
               WHERE e.message IN (SELECT value FROM json_each(?)) AND e.kind IN ('reaction_added', 'reaction_removed') AND e.text IS NOT NULL
               ORDER BY e.at, e.id`,
              JSON.stringify(messages),
            );
            // The last word on each emoji of each person counts: added, or removed.
            const now = new Map<string, LoggedReaction>();
            for (const { kind, ...reaction } of rows) {
              const key = JSON.stringify([reaction.message, reaction.emoji, reaction.from_me ? "" : reaction.person]);
              now.delete(key);
              if (kind === "reaction_added") now.set(key, reaction);
            }
            return [...now.values()];
          }),

    people: (addresses) =>
      addresses.length === 0
        ? Effect.succeed([])
        : db(() => sql.all<LoggedPerson>("SELECT address, name, bot FROM gw_people WHERE address IN (SELECT value FROM json_each(?))", JSON.stringify(addresses))),

    threadNames: (threads) =>
      threads.length === 0
        ? Effect.succeed(new Map())
        : db(async () => {
            const rows = await sql.all<{ address: string; name: string }>("SELECT address, name FROM gw_threads WHERE address IN (SELECT value FROM json_each(?))", JSON.stringify(threads));
            return new Map(rows.map((row) => [row.address, row.name]));
          }),

    placeMessages: (place, end, limit, byActivity) =>
      db(async () => {
        const rows = await sql.all<LoggedMessage>(
          `${MESSAGE_SELECT}
           WHERE m.place = ? AND (m.thread IS NULL OR m.thread = m.address OR m.also_in_place = 1) AND ${BEFORE_END("m")}
             AND (m.deleted_at IS NULL OR m.deleted_text IS NOT NULL
               OR EXISTS (SELECT 1 FROM gw_messages r WHERE r.thread = m.address AND r.address != m.address AND r.deleted_at IS NULL AND ${BEFORE_END("r")}))
           ORDER BY ${byActivity ? `max(m.at, coalesce((SELECT max(r.at) FROM gw_messages r WHERE r.thread = m.address AND r.deleted_at IS NULL AND ${BEFORE_END("r")}), 0)) DESC,` : ""} m.at DESC, m.rowid DESC
           LIMIT ?`,
          place,
          ...endArgs(end),
          ...endArgs(end),
          ...(byActivity ? endArgs(end) : []),
          limit,
        );
        return rows.reverse();
      }),

    rootlessThreads: (place, end, limit, byActivity) =>
      db(async () => {
        const rows = await sql.all<RootlessThread>(
          `SELECT m.thread AS thread, min(m.at) AS first, coalesce(max(CASE WHEN m.deleted_at IS NULL THEN m.at END), min(m.at)) AS last FROM gw_messages m
           WHERE m.place = ? AND m.thread IS NOT NULL AND (m.deleted_at IS NULL OR m.deleted_text IS NOT NULL) AND ${BEFORE_END("m")}
             AND NOT EXISTS (SELECT 1 FROM gw_messages r WHERE r.address = m.thread)
           GROUP BY m.thread ORDER BY ${byActivity ? "last" : "first"} DESC LIMIT ?`,
          place,
          ...endArgs(end),
          limit,
        );
        return rows.reverse();
      }),

    replies: (threads, end) =>
      threads.length === 0
        ? Effect.succeed([])
        : db(() =>
            sql.all<LoggedMessage>(
              `${MESSAGE_SELECT}
               WHERE m.thread IN (SELECT value FROM json_each(?)) AND m.address != m.thread AND (m.deleted_at IS NULL OR m.deleted_text IS NOT NULL) AND ${BEFORE_END("m")}
               ORDER BY m.at, m.rowid`,
              JSON.stringify(threads),
              ...endArgs(end),
            ),
          ),

    notices: (place, from, to, except) =>
      db(() =>
        sql.all<LoggedNotice>(
          `SELECT e.id, e.kind, e.at, e.thread, e.person, p.name AS person_name, e.from_me, e.text
           FROM gw_events e LEFT JOIN gw_people p ON p.address = e.person
           WHERE e.place = ? AND e.kind IN ('join', 'leave', 'system') AND e.at >= ? AND e.at <= ?
             AND e.id NOT IN (SELECT value FROM json_each(?)) AND (e.text IS NOT NULL OR e.kind != 'system') AND e.wake IS NOT 'unlisted'
           ORDER BY e.at, e.id`,
          place,
          from,
          to,
          JSON.stringify(except),
        ),
      ),

    unseen: (place, before, to) =>
      db(async () => {
        const seen = await sql.get<{ at: number; id: number }>(
          `SELECT at, id FROM gw_events WHERE place = ? AND (at < ? OR (at = ? AND id < ?))
           AND ((from_me = 1 AND kind IN ('message', 'edit', 'reaction_added', 'reaction_removed')
                 AND (kind != 'message' OR message IS NULL OR message NOT IN (SELECT message FROM gw_outbox WHERE ${LINE_IDS} AND message IS NOT NULL)))
                OR wake IN ('mention', 'dm', 'relevant', 'heard', 'steer', 'interaction'))
           ORDER BY at DESC, id DESC LIMIT 1`,
          place,
          before.at,
          before.at,
          before.id,
        );
        const from = seen ?? { at: -1, id: -1 };
        const rows = await sql.all<{ message: string }>(
          `SELECT message FROM gw_events WHERE place = ? AND kind = 'message' AND from_me = 0 AND message IS NOT NULL
           AND (at > ? OR (at = ? AND id > ?)) AND (at < ? OR (at = ? AND id <= ?))
           GROUP BY message ORDER BY MIN(at), MIN(id)`,
          place,
          from.at,
          from.at,
          from.id,
          to.at,
          to.at,
          to.id,
        );
        return rows.map((row) => row.message);
      }),

    lineId: ({ sendId, place, text, since, answering }, lineOf) =>
      db(async () => {
        // A send ahead of us may have finished before the inbox applied its message. Look there first, so a
        // message applied between the two reads is not missed. A reply to a thread counts in its place too.
        const pending = await sql.all<{ message: string }>(
          `SELECT message FROM gw_outbox WHERE sent_at >= ? AND message IS NOT NULL AND NOT ${LINE_IDS}
           AND NOT EXISTS (SELECT 1 FROM gw_messages WHERE address = gw_outbox.message)`,
          since,
        );
        if (pending.some((row) => lineOf(row.message) === place)) return;
        // The bot's latest message, also from a platform call, never Pots' own lines. Use this computer's time
        // for both sides of the comparison: a platform's clock can differ or only give whole seconds.
        const spoke = await sql.get<{ at: number }>(
          `SELECT coalesce(i.received_at, m.at) AS at FROM gw_messages m
           LEFT JOIN gw_events e ON e.message = m.address AND e.kind = 'message'
           LEFT JOIN gw_inbox i ON i.channel = e.channel AND i.event_id = e.inbox_event
           WHERE m.place = ? AND m.from_me = 1 AND m.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM gw_outbox WHERE to_address = m.place AND ${LINE_IDS} AND (message = m.address OR send_id = m.send_id))
           ORDER BY m.rowid DESC LIMIT 1`,
          place,
        );
        if (spoke && spoke.at >= since) return;

        // Never the same line (or two stuck lines) in a row. Retry an unfinished one with its original ID
        // only if it answers the same message: the outbox keeps what a send answered, also across a crash.
        const before = await sql.get<{ send_id: string; text: string; state: string; at: number; answering: string | null }>(
          `SELECT send_id, text, state, coalesce(sent_at, created_at) AS at, answering FROM gw_outbox
           WHERE to_address = ? AND ${LINE_IDS} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          place,
        );
        if (!before || before.send_id === sendId || (spoke && spoke.at > before.at)) return sendId;
        if (before.text !== text && !(before.send_id.startsWith("stuck:") && sendId.startsWith("stuck:"))) return sendId;
        if (before.state === "sent" || before.text !== text) return;
        return (before.answering ?? undefined) === answering ? before.send_id : sendId;
      }),

    outbox: (sendId) => db(() => sql.get<OutboxRecord>("SELECT send_id, to_address, text, state, message, created_at, answering FROM gw_outbox WHERE send_id = ?", sendId)),

    outboxStart: (sendId, to, text, line) =>
      dbAt((now) =>
        sql.run("INSERT INTO gw_outbox (send_id, to_address, text, state, created_at, answering) VALUES (?, ?, ?, 'sending', ?, ?)", sendId, to, text, now, line?.answering ?? null),
      ),

    outboxDone: (sendId, message) =>
      dbAt((now) => sql.run("UPDATE gw_outbox SET state = 'sent', message = ?, sent_at = ? WHERE send_id = ?", message, now, sendId)),

    getState: (key) => db(async () => (await sql.get<{ value: string }>("SELECT value FROM gw_state WHERE key = ?", key))?.value),

    setState: (key, value) =>
      db(() => sql.run("INSERT INTO gw_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value)),
  };
}

/** A message at or before a view's end: the args are the end's at twice and its seq. */
const BEFORE_END = (m: string) => `${m}.at <= ? AND (${m}.at < ? OR ${m}.rowid <= ?)`;
const endArgs = (end: ViewEnd) => [end.at, end.at, end.seq];

/** Set the wake decision of these events, in one statement. */
const decide = (sql: SqlExecutor, ids: readonly number[], wake: string) =>
  sql.run("UPDATE gw_events SET wake = ? WHERE id IN (SELECT value FROM json_each(?))", wake, JSON.stringify(ids));

const UNDECIDED_SELECT = `SELECT e.id, e.channel, e.kind, e.at, e.place, pl.name AS place_name, pl.kind AS place_kind, e.thread, e.message,
  e.person, pe.name AS person_name, e.from_me, e.mentions_me, e.text, m.files, pl.description AS place_description
  FROM gw_events e LEFT JOIN gw_places pl ON pl.address = e.place LEFT JOIN gw_people pe ON pe.address = e.person
  LEFT JOIN gw_messages m ON m.address = e.message`;

function onList(list: ReadonlySet<Address>, ...addresses: (Address | null | undefined)[]): boolean {
  return addresses.some((address) => address != null && list.has(address));
}

/**
 * Apply one happening. id: the new event row ID, or undefined when it adds nothing (a message already logged, for
 * example the same message from a live event and from backfill). dropsRaw: the inbox row's raw data holds what the log
 * keeps no copy of.
 *
 * With a wakeFrom list, a happening whose person, place and thread are all not on it is unlisted: it is logged with
 * wake 'unlisted', so it never reaches the waker, and only who, where, when and its kind are kept. Not its text, files,
 * mentions or raw data, nor a gw_messages row or a change to one, nor a thread's name or a place's description: those
 * come from people the bot does not know, and its agent reads the log. The text of a join or a leave stays: the adapter
 * writes it, from names and addresses, to say who added or removed whom, such as who added the bot to a group, and so
 * does the time a kept message was deleted. A change to a message the log keeps (an edit, a delete, an update) is judged
 * by the list as it is now, by the person who made it, or else the message's: someone taken off the list cannot bring
 * new words through an old message. A change to the bot's own message follows the message. Of a listed happening whose
 * raw data holds a copy of an unlisted person's message (nested), the log keeps the raw data without it.
 */
async function applyOne(
  tx: SqlExecutor,
  channel: string,
  eventId: string,
  h: Happening,
  now: number,
  wakeFrom: ReadonlySet<Address> | undefined,
): Promise<{ id: number | undefined; dropsRaw: boolean }> {
  let thread = h.thread ?? null;
  // The message the happening is about, when it is not a new message, and its thread, also from the events of a
  // message the log keeps no row of.
  const known =
    h.message && h.kind !== "message"
      ? await tx.get<{ place: string | null; thread: string | null; edited_at: number | null; from_me: number; person: string | null }>(
          "SELECT place, thread, edited_at, from_me, person FROM gw_messages WHERE address = ?",
          h.message,
        )
      : undefined;
  thread ??= known?.thread ?? null;
  if (h.message && h.kind !== "message" && !known && thread === null) {
    thread = (await tx.get<{ thread: string }>("SELECT thread FROM gw_events WHERE message = ? AND thread IS NOT NULL ORDER BY id LIMIT 1", h.message))?.thread ?? null;
  }
  const follows = known !== undefined && (h.kind === "edit" || h.kind === "delete" || h.kind === "update");
  // A change to a message: by who made it, or, when the platform names no one, by whose message it is; where it is.
  const by = h.person?.address ?? (follows ? known.person : undefined);
  const place = h.place?.address ?? known?.place;
  const unlisted = wakeFrom !== undefined && !h.fromMe && !(follows && known.from_me === 1) && !onList(wakeFrom, by, place, thread);
  if (unlisted) return { id: await applyUnlisted(tx, channel, eventId, h, thread, now), dropsRaw: true };
  // A copy of an unlisted person's message in the platform's data, such as the one a reply answers.
  const hidesNested = wakeFrom !== undefined && h.nested !== undefined && !onList(wakeFrom, h.nested.person, place, thread);

  // The name a message gives its place is the message's words: kept, as its text, only here.
  if (h.place) await putPlace(tx, channel, h.placeName ? { ...h.place, name: h.placeName } : h.place, now);
  if (h.person) await putPerson(tx, channel, h.person, now);
  if (h.thread && h.threadName) {
    await tx.run(
      `INSERT INTO gw_threads (address, channel, name, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (address) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      h.thread,
      channel,
      h.threadName,
      now,
    );
  }
  const kept = hidesNested ? h.nested!.raw : h.raw;
  const raw = kept === undefined ? null : JSON.stringify(kept);

  if (h.kind === "message" && h.message) {
    const logged = await tx.get<{ address: string }>("SELECT address FROM gw_messages WHERE address = ?", h.message);
    if (logged) {
      // The same message again. Fill in what the first copy did not have.
      await tx.run(
        `UPDATE gw_messages SET thread = coalesce(thread, ?), send_id = coalesce(send_id, ?), person = coalesce(person, ?), reply_to = coalesce(reply_to, ?),
         also_in_place = max(also_in_place, ?), quote = coalesce(quote, ?), forwarded_from = coalesce(forwarded_from, ?), previews = coalesce(previews, ?)
         WHERE address = ?`,
        thread,
        h.sendId ?? null,
        h.person?.address ?? null,
        h.replyTo ?? null,
        h.alsoInPlace ? 1 : 0,
        quoteOf(h, hidesNested),
        h.forwardedFrom ?? null,
        jsonList(h.previews),
        h.message,
      );
      await joinThread(tx, h.message, thread, h.threadRoot);
      return { id: undefined, dropsRaw: hidesNested };
    }
    // A message logged as unlisted, which a backfill brings again after its person or place was put on the list, stays
    // as it was decided. Unless the copy it was decided on did not say the message's thread, and this one says a thread
    // on the list: the first copy did not show that the message is unlisted (a platform's history may give a message
    // without its thread, as Teams' Graph does for a chat thread's reply), and this one shows it is not.
    const before = await tx.all<{ thread: string | null }>("SELECT thread FROM gw_events WHERE message = ? AND kind = 'message' AND wake = 'unlisted'", h.message);
    if (before.length && !(before.every((row) => row.thread === null) && wakeFrom && onList(wakeFrom, thread))) return { id: undefined, dropsRaw: true };
    await insertMessage(tx, channel, h.message, h, { thread, raw, editedAt: null, sendId: h.sendId ?? null, quote: quoteOf(h, hidesNested) });
    await startsRepliedThread(tx, h.message);
    await joinThread(tx, h.message, thread, h.threadRoot);
  } else if (h.message) {
    // Whichever copy of a message first says its thread (an edit, an update) puts it there, and makes its root one.
    if (h.kind === "edit" || h.kind === "update") await joinThread(tx, h.message, thread, h.threadRoot);
    if (h.kind === "edit") {
      // An edit older than the one the log has (a backfill that read the message before a later edit came live) adds nothing.
      if (known?.edited_at != null && h.at < known.edited_at) return { id: undefined, dropsRaw: hidesNested };
      if (known) {
        await tx.run(
          `UPDATE gw_messages SET text = ?, mentions_me = ?, mentions = ?, files = CASE WHEN ? THEN ? ELSE files END, edited_at = ?, raw = ?,
           previews = CASE WHEN ? THEN ? ELSE previews END WHERE address = ?`,
          h.text ?? "",
          h.mentionsMe ? 1 : 0,
          jsonList(h.mentions),
          h.files !== undefined ? 1 : 0,
          jsonList(h.files),
          h.at,
          raw,
          h.previews !== undefined ? 1 : 0,
          jsonList(h.previews),
          h.message,
        );
      } else {
        // An edit of a message the log does not have: the message as it is now.
        await insertMessage(tx, channel, h.message, h, { thread, raw, editedAt: h.at, sendId: null, quote: quoteOf(h, hidesNested) });
        await startsRepliedThread(tx, h.message);
        await joinThread(tx, h.message, thread, h.threadRoot);
      }
    } else if (h.kind === "delete" && known) {
      await tx.run("UPDATE gw_messages SET deleted_at = ?, deleted_text = ? WHERE address = ?", h.at, h.placeholder ?? null, h.message);
    } else if (h.kind === "update" && known && raw !== null) {
      await tx.run(
        "UPDATE gw_messages SET raw = ?, files = CASE WHEN ? THEN ? ELSE files END, previews = CASE WHEN ? THEN ? ELSE previews END WHERE address = ?",
        raw,
        h.files !== undefined ? 1 : 0,
        jsonList(h.files),
        h.previews !== undefined ? 1 : 0,
        jsonList(h.previews),
        h.message,
      );
    }
  }

  // Own events never notify the bot, nor a change to its own message that names no one, such as a link preview. Deletes,
  // a click that opened a form, and later presses on single-use buttons are only logged, also on replay.
  const later = h.kind === "interaction" && await tx.get("SELECT 1 FROM gw_inbox WHERE channel = ? AND event_id = ? AND later_press = 1", channel, eventId);
  const own = h.fromMe || (follows && h.kind !== "delete" && !h.person && known?.from_me === 1);
  const wake = own ? "self" : h.kind === "delete" || h.kind === "form_opened" || later ? "log" : null;
  const id = await insertEvent(tx, channel, eventId, h, { thread, raw, text: h.text ?? null, mentionsMe: h.mentionsMe ?? false, wake });
  return { id, dropsRaw: hidesNested };
}

/**
 * An unlisted happening: its person and place by address and name, and an event row with who, where, when and the
 * kind. A message that came before, by the log's message or event rows, adds nothing. A delete marks the message the log
 * keeps deleted.
 */
async function applyUnlisted(tx: SqlExecutor, channel: string, eventId: string, h: Happening, thread: string | null, now: number): Promise<number | undefined> {
  if (h.place) await putPlace(tx, channel, { address: h.place.address, kind: h.place.kind, ...(h.place.name !== undefined ? { name: h.place.name } : {}) }, now);
  if (h.person) await putPerson(tx, channel, h.person, now);
  if (h.kind === "delete" && h.message) await tx.run("UPDATE gw_messages SET deleted_at = ? WHERE address = ?", h.at, h.message);
  if (h.kind === "message" && h.message) {
    const before =
      (await tx.get("SELECT 1 AS x FROM gw_messages WHERE address = ?", h.message)) ??
      (await tx.get("SELECT 1 AS x FROM gw_events WHERE message = ? AND kind = 'message'", h.message));
    if (before) return undefined;
  }
  const membership = h.kind === "join" || h.kind === "leave";
  return insertEvent(tx, channel, eventId, h, { thread, raw: null, text: membership ? (h.text ?? null) : null, mentionsMe: false, wake: "unlisted" });
}

/** An event row. */
async function insertEvent(
  tx: SqlExecutor,
  channel: string,
  eventId: string,
  h: Happening,
  row: { thread: string | null; raw: string | null; text: string | null; mentionsMe: boolean; wake: string | null },
): Promise<number> {
  const event = await tx.get<{ id: number }>(
    `INSERT INTO gw_events (channel, inbox_event, kind, at, place, thread, message, person, from_me, mentions_me, text, raw, wake)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    channel,
    eventId,
    h.kind,
    h.at,
    h.place?.address ?? null,
    row.thread,
    h.message ?? null,
    h.person?.address ?? null,
    h.fromMe ? 1 : 0,
    row.mentionsMe ? 1 : 0,
    row.text,
    row.raw,
    row.wake,
  );
  return event!.id;
}

/**
 * A message's thread, from whichever copy of it says so first: the message is put in it, when the log had it in none,
 * and the thread's first message, when the log has it in no thread, becomes the thread's first: a reply makes its root a
 * thread root. The root is the one the platform names, or the message whose address the thread has.
 */
async function joinThread(tx: SqlExecutor, address: Address, thread: string | null, root: Address | undefined): Promise<void> {
  if (!thread) return;
  await tx.run("UPDATE gw_messages SET thread = ? WHERE address = ? AND thread IS NULL", thread, address);
  for (const first of new Set([root ?? thread, thread])) {
    if (first !== address) await tx.run("UPDATE gw_messages SET thread = ? WHERE address = ? AND thread IS NULL", thread, first);
  }
}

/** A message logged after replies to it, without a thread of its own: it starts their thread. */
const startsRepliedThread = (tx: SqlExecutor, address: Address) =>
  tx.run(
    "UPDATE gw_messages SET thread = address WHERE address = ? AND thread IS NULL AND EXISTS (SELECT 1 FROM gw_messages r WHERE r.thread = ? AND r.address != ?)",
    address,
    address,
    address,
  );

/** A message the log does not have yet. */
function insertMessage(
  tx: SqlExecutor,
  channel: string,
  address: Address,
  h: Happening,
  row: { thread: string | null; raw: string | null; editedAt: number | null; sendId: string | null; quote: string | null },
): Promise<void> {
  return tx.run(
    `INSERT INTO gw_messages (address, channel, place, thread, person, from_me, mentions_me, text, mentions, files, at, edited_at, send_id, raw, reply_to,
       also_in_place, quote, forwarded_from, previews)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    address,
    channel,
    h.place?.address ?? null,
    row.thread,
    h.person?.address ?? null,
    h.fromMe ? 1 : 0,
    h.mentionsMe ? 1 : 0,
    h.text ?? "",
    jsonList(h.mentions),
    jsonList(h.files),
    h.at,
    row.editedAt,
    row.sendId,
    row.raw,
    h.replyTo ?? null,
    h.alsoInPlace ? 1 : 0,
    row.quote,
    h.forwardedFrom ?? null,
    jsonList(h.previews),
  );
}

/**
 * The quote line a reply carries, as JSON. When the log keeps no copy of the answered person's message (hidesNested),
 * only who wrote it.
 */
function quoteOf(h: Happening, hidesNested: boolean): string | null {
  if (!h.quote) return null;
  const { text, ...rest } = h.quote;
  const kept = hidesNested ? rest : h.quote;
  return Object.keys(kept).length ? JSON.stringify(kept) : null;
}

/** A list as JSON, or NULL when it is empty. */
const jsonList = (items: readonly unknown[] | undefined) => (items?.length ? JSON.stringify(items) : null);

/**
 * A place as the adapter gives it. A description it gives replaces the one before; an empty one removes it. A place
 * that was a group stays one: a conversation more people were in is not a DM when one message goes to one of them.
 */
async function putPlace(tx: SqlExecutor, channel: string, place: PlaceInfo, now: number): Promise<void> {
  await tx.run(
    `INSERT INTO gw_places (address, channel, name, kind, updated_at, description) VALUES (?, ?, ?, ?, ?, nullif(?, ''))
     ON CONFLICT (address) DO UPDATE SET name = coalesce(excluded.name, name),
       kind = CASE WHEN kind = 'group' AND excluded.kind = 'dm' THEN kind ELSE excluded.kind END, updated_at = excluded.updated_at,
       description = CASE WHEN ? THEN excluded.description ELSE description END`,
    place.address,
    channel,
    place.name ?? null,
    place.kind,
    now,
    place.description ?? null,
    place.description !== undefined ? 1 : 0,
  );
}

async function putPerson(tx: SqlExecutor, channel: string, person: PersonInfo, now: number): Promise<void> {
  await tx.run(
    `INSERT INTO gw_people (address, channel, name, real_name, updated_at, bot) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (address) DO UPDATE SET name = coalesce(excluded.name, name), real_name = coalesce(excluded.real_name, real_name), updated_at = excluded.updated_at,
       bot = coalesce(excluded.bot, bot)`,
    person.address,
    channel,
    person.name ?? null,
    person.realName ?? null,
    now,
    person.bot === undefined ? null : person.bot ? 1 : 0,
  );
}
