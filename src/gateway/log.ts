import { Clock, Context, Effect, Layer, Schedule } from "effect";
import type { Address, AutomaticLine, ButtonPress, Happening, PersonInfo, PlaceInfo, PlaceKind } from "../core/channel.ts";
import type { ChoicesSent } from "../core/choices.ts";
import { type Sql, SQLITE, sqliteErrorIn, type SqlExecutor } from "../core/sql.ts";
import type { PlaceWake } from "../core/wake.ts";
import { LogError } from "./errors.ts";

export const LINE_IDS =
  "((send_id LIKE 'stuck:%' OR send_id LIKE 'paused:%' OR send_id LIKE 'ended:%' OR send_id LIKE 'unchecked:%') AND substr(send_id, -length(to_address) - 1) = ':' || to_address)";
export const LINE_ID = /^(stuck|paused|ended|unchecked):/;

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
  heard INTEGER NOT NULL DEFAULT 0,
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
  answering TEXT,
  choices TEXT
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

const ADDED_COLUMNS: readonly (readonly [table: string, column: string, definition: string])[] = [
  ["gw_inbox", "once_message", "TEXT"],
  ["gw_inbox", "later_press", "INTEGER NOT NULL DEFAULT 0"],
  ["gw_inbox", "heard", "INTEGER NOT NULL DEFAULT 0"],
  ["gw_messages", "reply_to", "TEXT"],
  ["gw_messages", "also_in_place", "INTEGER NOT NULL DEFAULT 0"],
  ["gw_places", "description", "TEXT"],
  ["gw_people", "bot", "INTEGER"],
  ["gw_outbox", "answering", "TEXT"],
  ["gw_outbox", "choices", "TEXT"],
  ["gw_messages", "quote", "TEXT"],
  ["gw_messages", "forwarded_from", "TEXT"],
  ["gw_messages", "previews", "TEXT"],
  ["gw_messages", "deleted_text", "TEXT"],
];

export const LOG_SCHEMA = `Times are Unix ms. Columns that hold an address (place, thread, message, person, to_address) hold the address strings that the pots command takes.
- gw_events(id, channel, kind, at, place, thread, message, person, from_me, mentions_me, text, raw, wake)
  Everything that happened, in order: kind is message, edit, delete, reaction_added, reaction_removed, join, leave, update (a change to a message that is not its text, for example a link preview), system (a notice from the platform, such as a pin, a new channel name or a thread that started; its text says what happened), command, interaction (someone used a button or a menu), form (someone submitted a form of yours, or one did not open), form_opened (a button opened a form of yours; its submission comes as form), connection (the channel was connected or disconnected; its text says why), receipt (what became of a message of yours, as far as the platform tells: message is that message, person who got or read it, text sent, delivered, read or played), state (a change in the platform's own records that it sends unasked, such as a server's roles; text is the platform's name for it) or other (an event Pots has no word for, such as an approval; text is the platform's name for it, raw its data).
  text: the message text for message and edit, the emoji for reactions, what happened for system, interaction, form and form_opened. from_me = 1: done by you (for update: a change to your own message). raw: the platform's data (JSON), for details and for call.
  wake: how the gateway handled the event: self (yours, no notice), log (only logged), unlisted (neither its person, place nor thread is in its channel's wakeFrom: only who, where, when and the kind are kept, for state and other with the platform's name for it, and for join and leave who did it; no text, files or raw, and no gw_messages row), mention, dm, relevant (the judge saw a need), judge_no (the judge saw none), heard (no judge set), interaction (your button, menu, command or form was used), steer. NULL: not decided yet.
- gw_messages(address, channel, place, thread, person, from_me, mentions_me, text, mentions, files, at, edited_at, deleted_at, send_id, raw, reply_to, also_in_place, quote, forwarded_from, previews, deleted_text)
  One row per message with its current text. thread: the thread the message is in; the first message of a thread has its own address there. reply_to: the message it answers, where the platform marks a reply (Discord, Telegram, Teams chats). also_in_place = 1: a reply in a thread that the place shows too (Slack's "Also send to channel"). quote: the line the app draws above a reply, as the reply carries it, or the passage that a comment in a document is on (JSON: author, text). forwarded_from: set for a forwarded message, to where it comes from ('' when the platform does not say). previews: link previews (JSON: site, title, text, url).
  deleted_at is set for deleted messages; the text stays. deleted_text: the line the platform shows in a deleted message's place, if any. mentions and files are JSON.
- gw_places(address, channel, name, kind, description): kind is channel, dm (one-to-one), group, forum (a list of threads, such as a Discord forum or a Telegram group with topics), document (each comment in it is a thread) or call (a video call; its messages are what people said, as text made from speech, and what they typed). description: what the place is for, as the platform shows it.
- gw_people(address, channel, name, real_name, bot): bot = 1 for a bot or an app, 0 for a person, NULL when the platform did not say.
- gw_threads(address, channel, name): the names of threads that have one, such as a Discord thread or a Telegram topic.
- gw_outbox(send_id, to_address, text, state, message, created_at, sent_at, answering, choices): what you sent with send, and Pots' own lines while your model could not answer (answering: the message the line answers). choices: how the send's choices went (JSON): as buttons, with their labels, or as a numbered list at the end of text, and why. state: sent, unsent (it did not go out), or sending (on its way, or it is not known whether it went out).
- gw_inbox(channel, event_id, received_at, raw, state, error, once_message, later_press): the raw events as received. For single-use buttons, once_message is the message they are on. later_press is 1 after the first press.
- gw_forms(name, form, updated_at): the forms stored with pots form add; form is the platform's JSON.
- gw_spans(span_id, trace_id, parent_id, name, start_at, end_at, status, error, attributes, links): what the gateway did, the last 7 days. One trace per wake: name wake (attributes reason, place, events, submission), its sends (name send, attributes send, to, result). pots trace shows them.
Text search: LIKE, for example text LIKE '%invoice%'.`;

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
  files: string | null;
  data: string | null;
  place_description: string | null;
}

export interface LoggedMessage {
  address: string;
  place: string | null;
  thread: string | null;
  person: string | null;
  person_name: string | null;
  person_bot: number | null;
  from_me: number;
  text: string;
  at: number;
  edited_at: number | null;
  deleted_at: number | null;
  reply_to: string | null;
  also_in_place: number;
  mentions: string | null;
  files: string | null;
  quote: string | null;
  forwarded_from: string | null;
  previews: string | null;
  deleted_text: string | null;
  seq: number;
}

export interface LoggedReaction {
  message: string;
  emoji: string;
  person: string | null;
  person_name: string | null;
  from_me: number;
}

export interface LoggedReceipt {
  message: string;
  status: string;
  at: number;
}

export interface LoggedPerson {
  address: string;
  name: string | null;
  bot: number | null;
}

const MESSAGE_SELECT = `SELECT m.address, m.place, m.thread, m.person, p.name AS person_name, p.bot AS person_bot, m.from_me, m.text, m.at, m.edited_at,
  m.deleted_at, m.reply_to, m.also_in_place, m.mentions, m.files, m.quote, m.forwarded_from, m.previews, m.deleted_text, m.rowid AS seq
  FROM gw_messages m LEFT JOIN gw_people p ON p.address = m.person`;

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

export interface RootlessThread {
  thread: string;
  first: number;
  last: number;
}

export interface EventAt {
  at: number;
  id: number;
}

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
  answering: string | null;
  choices: string | null;
}

export class MessageLog extends Context.Service<
  MessageLog,
  {
    addInbox(channel: string, eventId: string, raw: unknown, once?: ButtonPress, wakeFrom?: ReadonlySet<Address>, heard?: boolean): Effect.Effect<{ receivedAt: number; first: boolean } | undefined, LogError>;
    readonly unfinishedInbox: Effect.Effect<InboxRow[], LogError>;
    failInbox(channel: string, eventId: string, error: string): Effect.Effect<void, LogError>;
    apply(channel: string, eventId: string, happenings: readonly Happening[], wakeFrom?: ReadonlySet<Address>): Effect.Effect<UndecidedEvent[], LogError>;
    readonly undecided: Effect.Effect<UndecidedEvent[], LogError>;
    setWake(ids: readonly number[], wake: string): Effect.Effect<void, LogError>;
    recordWake(wake: PlaceWake, ids: readonly number[], decision: string): Effect.Effect<void, LogError>;
    wakeDelivered(id: string): Effect.Effect<void, LogError>;
    readonly pendingWakes: Effect.Effect<PlaceWake[], LogError>;
    raws(message: Address, only?: "own"): Effect.Effect<unknown[], LogError>;
    threads(place: Address): Effect.Effect<Address[], LogError>;
    places(channel: string): Effect.Effect<Address[], LogError>;
    message(address: Address): Effect.Effect<LoggedMessage | undefined, LogError>;
    messages(addresses: readonly Address[]): Effect.Effect<LoggedMessage[], LogError>;
    deletedMessages(addresses: readonly Address[]): Effect.Effect<Address[], LogError>;
    reactions(messages: readonly Address[]): Effect.Effect<LoggedReaction[], LogError>;
    receipts(messages: readonly Address[]): Effect.Effect<LoggedReceipt[], LogError>;
    newReceipts(place: Address, limit: number): Effect.Effect<Address[], LogError>;
    people(addresses: readonly Address[]): Effect.Effect<LoggedPerson[], LogError>;
    placeMessages(place: Address, end: ViewEnd, limit: number, byActivity: boolean): Effect.Effect<LoggedMessage[], LogError>;
    rootlessThreads(place: Address, end: ViewEnd, limit: number, byActivity: boolean): Effect.Effect<RootlessThread[], LogError>;
    replies(threads: readonly Address[], end: ViewEnd): Effect.Effect<LoggedMessage[], LogError>;
    notices(place: Address, from: number, to: number, except: readonly number[]): Effect.Effect<LoggedNotice[], LogError>;
    unseen(place: Address, before: EventAt, to: EventAt): Effect.Effect<Address[], LogError>;
    sinceLastWake(place: Address, except: readonly number[], newest: number): Effect.Effect<{ count: number; newest: (UndecidedEvent & { changed: number })[] }, LogError>;
    threadNames(threads: readonly Address[]): Effect.Effect<Map<Address, string>, LogError>;
    lineId(notice: OutageNotice, lineOf: (address: Address) => Address): Effect.Effect<string | undefined, LogError>;
    outbox(sendId: string): Effect.Effect<OutboxRecord | undefined, LogError>;
    outboxStart(sendId: string, to: Address, text: string, line?: AutomaticLine, choices?: ChoicesSent): Effect.Effect<void, LogError>;
    outboxUnsent(sendId: string): Effect.Effect<void, LogError>;
    outboxDone(sendId: string, message: Address): Effect.Effect<void, LogError>;
    messagesOfOtherSends(sendId: string): Effect.Effect<ReadonlySet<Address>, LogError>;
  }
>()("pots/gateway/MessageLog") {
  static layer(sql: Sql): Layer.Layer<MessageLog, LogError> {
    return Layer.effect(
      MessageLog,
      Effect.gen(function* () {
        yield* db(() => sql.exec(SCHEMA));
        yield* db(() =>
          sql.transaction(async (tx) => {
            for (const [table, column, definition] of ADDED_COLUMNS) {
              const columns = new Set((await tx.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((each) => each.name));
              if (!columns.has(column)) await tx.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            }
            await tx.exec("CREATE INDEX IF NOT EXISTS gw_inbox_once ON gw_inbox (channel, once_message) WHERE once_message IS NOT NULL");
          }),
        );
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

export type Handover = "waiting" | "handed over" | "unlisted";

export async function dmHandover(sql: SqlExecutor, message: Address): Promise<Handover> {
  const event = await sql.get<{ wake: string | null; pending: number }>(
    `SELECT e.wake, EXISTS (
       SELECT 1 FROM gw_pending_wakes p, json_each(p.wake, '$.events') item WHERE json_extract(item.value, '$.id') = e.id
     ) AS pending
     FROM gw_events e WHERE e.message = ? AND e.kind = 'message' ORDER BY e.id LIMIT 1`,
    message,
  );
  if (event?.wake === "unlisted") return "unlisted";
  return (event?.wake === "dm" || event?.wake === "steer") && !event.pending ? "handed over" : "waiting";
}

export const db = <A>(run: () => Promise<A>): Effect.Effect<A, LogError> => Effect.tryPromise({ try: run, catch: LogError.from });

export const onceFree = <A>(write: Effect.Effect<A, LogError>): Effect.Effect<A, LogError> =>
  Effect.retry(write, { times: 3, schedule: Schedule.exponential("1 second"), while: ({ cause }) => sqliteErrorIn(cause, [SQLITE.BUSY]) !== undefined });

const dbAt = <A>(run: (now: number) => Promise<A>): Effect.Effect<A, LogError> => Effect.flatMap(Clock.currentTimeMillis, (now) => db(() => run(now)));

function makeLog(sql: Sql): MessageLog["Service"] {
  return {
    addInbox: (channel, eventId, raw, once, wakeFrom, heard = false) =>
      dbAt(async (now) => {
        let message = once?.message;
        if (once && wakeFrom && !onList(wakeFrom, once.person, once.place, once.thread)) {
          const known = !once.thread && await sql.get<{ thread: string | null }>("SELECT thread FROM gw_messages WHERE address = ?", once.message);
          if (!known || !known.thread || !wakeFrom.has(known.thread)) message = undefined;
        }
        const added = await sql.get<{ later_press: number }>(
          `INSERT INTO gw_inbox (channel, event_id, received_at, raw, heard, once_message, later_press)
           VALUES (?, ?, ?, ?, ?, ?, EXISTS (SELECT 1 FROM gw_inbox WHERE channel = ? AND once_message = ?))
           ON CONFLICT DO NOTHING RETURNING later_press`,
          channel, eventId, now, JSON.stringify(raw), heard ? 1 : 0, message ?? null, channel, message ?? null,
        );
        return added && { receivedAt: now, first: message !== undefined && !added.later_press };
      }),

    unfinishedInbox: db(() => sql.all<InboxRow>("SELECT channel, event_id, received_at, raw FROM gw_inbox WHERE state != 'done' ORDER BY received_at, rowid")),

    failInbox: (channel, eventId, error) =>
      db(() => sql.run("UPDATE gw_inbox SET state = 'error', error = ? WHERE channel = ? AND event_id = ? AND state != 'done'", error, channel, eventId)),

    apply: (channel, eventId, happenings, wakeFrom) =>
      dbAt((now) =>
        sql.transaction(async (tx) => {
          const ids: number[] = [];
          let dropsRaw = false;
          for (const happening of happenings) {
            const applied = await applyOne(tx, channel, eventId, happening, now, wakeFrom);
            if (applied.id !== undefined) ids.push(applied.id);
            dropsRaw ||= applied.dropsRaw;
          }
          await tx.run(
            "UPDATE gw_inbox SET state = 'done', error = NULL, raw = CASE WHEN ? THEN 'null' ELSE raw END WHERE channel = ? AND event_id = ?",
            dropsRaw || (wakeFrom !== undefined && happenings.length === 0) ? 1 : 0,
            channel,
            eventId,
          );
          const undecided: UndecidedEvent[] = [];
          for (const id of ids) {
            const row = await tx.get<UndecidedEvent>(`${UNDECIDED_SELECT} WHERE e.id = ? AND e.wake IS NULL`, id);
            if (row) undecided.push(row);
          }
          return undecided;
        }),
      ),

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
            const now = new Map<string, LoggedReaction>();
            for (const { kind, ...reaction } of rows) {
              const key = JSON.stringify([reaction.message, reaction.emoji, reaction.from_me ? "" : reaction.person]);
              now.delete(key);
              if (kind === "reaction_added") now.set(key, reaction);
            }
            return [...now.values()];
          }),

    receipts: (messages) =>
      messages.length === 0
        ? Effect.succeed([])
        : db(() =>
            sql.all<LoggedReceipt>(
              `SELECT message, text AS status, at FROM gw_events
               WHERE message IN (SELECT value FROM json_each(?)) AND kind = 'receipt' AND text IS NOT NULL ORDER BY at, id`,
              JSON.stringify(messages),
            ),
          ),

    newReceipts: (place, limit) =>
      db(async () => {
        const rows = await sql.all<{ message: string }>(
          `WITH last AS (SELECT id, at FROM gw_events WHERE place = ? AND wake IN ${HANDED_OVER} ORDER BY at DESC, id DESC LIMIT 1)
           SELECT message FROM gw_events WHERE place = ? AND kind = 'receipt' AND text IS NOT NULL AND message IS NOT NULL
             AND id > coalesce((SELECT id FROM last), 0) AND at > coalesce((SELECT at FROM last), 0) - ${LATE_RECEIPT_MS}
             AND NOT EXISTS (SELECT 1 FROM gw_messages m WHERE m.address = gw_events.message AND m.from_me = 0)
           GROUP BY message ORDER BY max(at) DESC, max(id) DESC LIMIT ?`,
          place,
          place,
          limit,
        );
        return rows.map((row) => row.message).reverse();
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
                OR wake IN ${HANDED_OVER})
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

    sinceLastWake: (place, except, limit) =>
      db(async () => {
        const rows = await sql.all<UndecidedEvent & { changed: number }>(
          `WITH last AS (SELECT coalesce(max(id), 0) AS id FROM gw_events WHERE place = ? AND wake IN ${HANDED_OVER}), now AS (SELECT value AS id FROM json_each(?))
           SELECT u.*, EXISTS (SELECT 1 FROM gw_events b, last WHERE b.message = u.message AND b.id <= last.id AND b.kind IN ('message', 'edit')) AS changed
           FROM (${UNDECIDED_SELECT}) u WHERE u.id IN (
             SELECT max(e.id) FROM gw_events e, last WHERE e.place = ? AND e.id > last.id AND e.wake IN ('judge_no', 'log', 'self')
               AND e.kind IN ('message', 'edit', 'join', 'leave', 'system', 'reaction_added') AND e.id NOT IN (SELECT id FROM now)
               AND (e.message IS NULL OR e.kind = 'reaction_added' OR e.message NOT IN (SELECT n.message FROM gw_events n WHERE n.id IN (SELECT id FROM now) AND n.message IS NOT NULL))
             GROUP BY CASE WHEN e.kind IN ('message', 'edit') THEN e.message ELSE e.id END)
           ORDER BY u.id`,
          place,
          JSON.stringify(except),
          place,
        );
        return { count: rows.length, newest: rows.slice(-limit) };
      }),

    lineId: ({ sendId, place, text, since, answering }, lineOf) =>
      db(async () => {
        const pending = await sql.all<{ message: string }>(
          `SELECT message FROM gw_outbox WHERE sent_at >= ? AND message IS NOT NULL AND NOT ${LINE_IDS}
           AND NOT EXISTS (SELECT 1 FROM gw_messages WHERE address = gw_outbox.message)`,
          since,
        );
        if (pending.some((row) => lineOf(row.message) === place)) return;
        // Telegram gives a message's date in whole seconds: https://core.telegram.org/bots/api#message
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

    outbox: (sendId) => db(() => sql.get<OutboxRecord>("SELECT send_id, to_address, text, state, message, created_at, answering, choices FROM gw_outbox WHERE send_id = ?", sendId)),

    outboxStart: (sendId, to, text, line, choices) =>
      dbAt(async (now) => {
        await sql.run("DELETE FROM gw_outbox WHERE send_id = ? AND state = 'unsent'", sendId);
        await sql.run(
          "INSERT INTO gw_outbox (send_id, to_address, text, state, created_at, answering, choices) VALUES (?, ?, ?, 'sending', ?, ?, ?)",
          sendId, to, text, now, line?.answering ?? null, choices ? JSON.stringify(choices) : null,
        );
      }),

    outboxUnsent: (sendId) => db(() => sql.run("UPDATE gw_outbox SET state = 'unsent' WHERE send_id = ?", sendId)),

    messagesOfOtherSends: (sendId) =>
      db(async () => new Set((await sql.all<{ message: Address }>("SELECT message FROM gw_outbox WHERE send_id != ? AND message IS NOT NULL", sendId)).map((row) => row.message))),
    outboxDone: (sendId, message) =>
      dbAt((now) => sql.run("UPDATE gw_outbox SET state = 'sent', message = ?, sent_at = ? WHERE send_id = ?", message, now, sendId)),
  };
}

const LOG_ONLY: ReadonlySet<string> = new Set(["delete", "form_opened", "receipt", "state"]);

const NAMED_BY_PLATFORM: ReadonlySet<string> = new Set(["state", "other"]);

const LATE_RECEIPT_MS = 24 * 60 * 60_000;

const HANDED_OVER = "('mention', 'dm', 'relevant', 'heard', 'steer', 'interaction')";

const BEFORE_END = (m: string) => `${m}.at <= ? AND (${m}.at < ? OR ${m}.rowid <= ?)`;
const endArgs = (end: ViewEnd) => [end.at, end.at, end.seq];

const decide = (sql: SqlExecutor, ids: readonly number[], wake: string) =>
  sql.run("UPDATE gw_events SET wake = ? WHERE id IN (SELECT value FROM json_each(?))", wake, JSON.stringify(ids));

const UNDECIDED_SELECT = `SELECT e.id, e.channel, e.kind, e.at, e.place, pl.name AS place_name, pl.kind AS place_kind, e.thread, e.message,
  e.person, pe.name AS person_name, e.from_me, e.mentions_me, e.text, m.files,
  CASE WHEN e.kind = 'other' THEN e.raw END AS data, pl.description AS place_description
  FROM gw_events e LEFT JOIN gw_places pl ON pl.address = e.place LEFT JOIN gw_people pe ON pe.address = e.person
  LEFT JOIN gw_messages m ON m.address = e.message`;

function onList(list: ReadonlySet<Address>, ...addresses: (Address | null | undefined)[]): boolean {
  return addresses.some((address) => address != null && list.has(address));
}

async function applyOne(
  tx: SqlExecutor,
  channel: string,
  eventId: string,
  h: Happening,
  now: number,
  wakeFrom: ReadonlySet<Address> | undefined,
): Promise<{ id: number | undefined; dropsRaw: boolean }> {
  let thread = h.thread ?? null;
  const known =
    h.message && h.kind !== "message"
      ? await tx.get<{ place: string | null; thread: string | null; text: string; edited_at: number | null; from_me: number; person: string | null }>(
          "SELECT place, thread, text, edited_at, from_me, person FROM gw_messages WHERE address = ?",
          h.message,
        )
      : undefined;
  thread ??= known?.thread ?? null;
  if (h.message && h.kind !== "message" && !known && thread === null) {
    thread = (await tx.get<{ thread: string }>("SELECT thread FROM gw_events WHERE message = ? AND thread IS NOT NULL ORDER BY id LIMIT 1", h.message))?.thread ?? null;
  }
  const follows = known !== undefined && (h.kind === "edit" || h.kind === "delete" || h.kind === "update");
  const by = h.person?.address ?? (follows ? known.person : undefined);
  const place = h.place?.address ?? known?.place;
  const unlisted = wakeFrom !== undefined && !h.fromMe && !(follows && known.from_me === 1) && !onList(wakeFrom, by, place, thread);
  if (unlisted) return { id: await applyUnlisted(tx, channel, eventId, h, thread, now), dropsRaw: true };
  const hidesNested = wakeFrom !== undefined && h.nested !== undefined && !onList(wakeFrom, h.nested.person, place, thread);

  if (h.place && h.kind !== "receipt") await putPlace(tx, channel, h.placeName ? { ...h.place, name: h.placeName } : h.place, now);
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
    const logged = await tx.get<{ deleted_at: number | null }>("SELECT deleted_at FROM gw_messages WHERE address = ?", h.message);
    if (logged) {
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
      const cameEarlier = h.past || logged.deleted_at !== null
        ? undefined
        : await tx.get<{ id: number }>(
            "UPDATE gw_events SET wake = NULL, mentions_me = ?, inbox_event = ?, raw = ? WHERE message = ? AND kind = 'message' AND wake = 'log' RETURNING id",
            h.mentionsMe ? 1 : 0,
            eventId,
            raw,
            h.message,
          );
      return { id: cameEarlier?.id, dropsRaw: hidesNested };
    }
    // Microsoft Graph gives a chat's message without its thread: replyToId is for channels only. https://learn.microsoft.com/en-us/graph/api/resources/chatmessage
    const before = await tx.all<{ thread: string | null }>("SELECT thread FROM gw_events WHERE message = ? AND kind = 'message' AND wake = 'unlisted'", h.message);
    if (before.length && !(before.every((row) => row.thread === null) && wakeFrom && onList(wakeFrom, thread))) return { id: undefined, dropsRaw: true };
    await insertMessage(tx, channel, h.message, h, { thread, raw, editedAt: null, sendId: h.sendId ?? null, quote: quoteOf(h, hidesNested) });
    await startsRepliedThread(tx, h.message);
    await joinThread(tx, h.message, thread, h.threadRoot);
  } else if (h.message) {
    if (h.kind === "edit" || h.kind === "update") await joinThread(tx, h.message, thread, h.threadRoot);
    if (h.kind === "edit") {
      if (known?.edited_at != null && (h.at < known.edited_at || (h.at === known.edited_at && (h.text ?? "") === known.text))) return { id: undefined, dropsRaw: hidesNested };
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

  const later = h.kind === "interaction" && await tx.get("SELECT 1 FROM gw_inbox WHERE channel = ? AND event_id = ? AND later_press = 1", channel, eventId);
  const own = h.fromMe || (follows && h.kind !== "delete" && !h.person && known?.from_me === 1);
  const wake = own ? "self" : LOG_ONLY.has(h.kind) || h.past || later ? "log" : null;
  const id = await insertEvent(tx, channel, eventId, h, { thread, raw, text: h.text ?? null, mentionsMe: h.mentionsMe ?? false, wake });
  return { id, dropsRaw: hidesNested };
}

async function applyUnlisted(tx: SqlExecutor, channel: string, eventId: string, h: Happening, thread: string | null, now: number): Promise<number | undefined> {
  if (h.place && h.kind !== "receipt") await putPlace(tx, channel, { address: h.place.address, kind: h.place.kind, ...(h.place.name !== undefined ? { name: h.place.name } : {}) }, now);
  if (h.person) await putPerson(tx, channel, h.person, now);
  if (h.kind === "delete" && h.message) await tx.run("UPDATE gw_messages SET deleted_at = ? WHERE address = ?", h.at, h.message);
  if (h.kind === "message" && h.message) {
    const before =
      (await tx.get("SELECT 1 AS x FROM gw_messages WHERE address = ?", h.message)) ??
      (await tx.get("SELECT 1 AS x FROM gw_events WHERE message = ? AND kind = 'message'", h.message));
    if (before) return undefined;
  }
  const keepsText = h.kind === "join" || h.kind === "leave" || NAMED_BY_PLATFORM.has(h.kind);
  return insertEvent(tx, channel, eventId, h, { thread, raw: null, text: keepsText ? (h.text ?? null) : null, mentionsMe: false, wake: "unlisted" });
}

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

async function joinThread(tx: SqlExecutor, address: Address, thread: string | null, root: Address | undefined): Promise<void> {
  if (!thread) return;
  await tx.run("UPDATE gw_messages SET thread = ? WHERE address = ? AND thread IS NULL", thread, address);
  for (const first of new Set([root ?? thread, thread])) {
    if (first !== address) await tx.run("UPDATE gw_messages SET thread = ? WHERE address = ? AND thread IS NULL", thread, first);
  }
}

const startsRepliedThread = (tx: SqlExecutor, address: Address) =>
  tx.run(
    "UPDATE gw_messages SET thread = address WHERE address = ? AND thread IS NULL AND EXISTS (SELECT 1 FROM gw_messages r WHERE r.thread = ? AND r.address != ?)",
    address,
    address,
    address,
  );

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

function quoteOf(h: Happening, hidesNested: boolean): string | null {
  if (!h.quote) return null;
  const { text, ...rest } = h.quote;
  const kept = hidesNested ? rest : h.quote;
  return Object.keys(kept).length ? JSON.stringify(kept) : null;
}

const jsonList = (items: readonly unknown[] | undefined) => (items?.length ? JSON.stringify(items) : null);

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
