import type { Address } from "../core/channel.ts";
import type { Sql, SqlExecutor } from "../core/sql.ts";
import { formatTime } from "../core/time.ts";
import { insertWake } from "./timers.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS gw_connections (
  channel TEXT PRIMARY KEY,
  record TEXT NOT NULL
);
`;

const MARGIN_MS = 60_000;

interface Gap {
  readonly since?: number;
  readonly starts: Readonly<Record<Address, number>>;
}

export interface Connection {
  readonly upAt: number;
  readonly readAt?: number;
  readonly downAt?: number;
  readonly backAt?: number;
  readonly reason?: string;
  readonly notice?: "due" | "told";
  readonly gap?: Gap;
  readonly lastEvent?: number;
}

export interface Loss {
  readonly at: number;
  readonly reason?: string;
  readonly heard?: number;
  readonly lastEvent: number;
}

export function lost(connection: Connection, { at, reason, heard, lastEvent }: Loss): Connection {
  const { backAt, reason: earlier, ...before } = connection;
  const down = before.downAt !== undefined && (backAt === undefined || before.notice !== undefined);
  const latest = reason ?? (down ? earlier : undefined);
  return {
    ...before,
    downAt: down ? before.downAt! : at,
    lastEvent: before.downAt === undefined ? lastEvent : before.lastEvent!,
    ...(latest === undefined ? {} : { reason: latest }),
    ...(heard === undefined ? {} : { gap: { since: Math.min(before.gap?.since ?? Infinity, heard - MARGIN_MS), starts: before.gap?.starts ?? {} } }),
  };
}

export const back = ({ readAt: _, ...connection }: Connection, at: number): Connection => ({ ...connection, upAt: at, ...(connection.downAt === undefined ? {} : { backAt: at }) });

export function placeRead(connection: Connection, place: Address, begun: number): Connection {
  const { gap } = connection;
  if (!gap) return connection;
  const { [place]: _, ...others } = gap.starts;
  return { ...connection, gap: { ...gap, starts: gap.since === undefined ? others : { ...others, [place]: begun - MARGIN_MS } } };
}

export const allListed = (connection: Connection, unread: Readonly<Record<Address, number>>): Connection => ({ ...connection, gap: { starts: unread } });

export function withoutGap({ gap: _, ...connection }: Connection): Connection {
  return connection;
}

export const caughtUp = ({ upAt, gap }: Connection, at: number): Connection => ({ upAt, readAt: at, ...(gap && (gap.since !== undefined || Object.keys(gap.starts).length > 0) ? { gap } : {}) });

export async function openConnections(sql: Sql): Promise<void> {
  await sql.exec(SCHEMA);
}

export async function adoptLastAlive(sql: Sql, channels: readonly string[]): Promise<void> {
  await sql.transaction(async (tx) => {
    const alive = await tx.get<{ value: string }>("SELECT value FROM gw_state WHERE key = 'last_alive'");
    if (!alive) return;
    const logged = await tx.all<{ channel: string }>("SELECT DISTINCT channel FROM gw_places");
    for (const channel of new Set([...channels, ...logged.map((each) => each.channel)])) {
      await tx.run("INSERT OR IGNORE INTO gw_connections (channel, record) VALUES (?, ?)", channel, JSON.stringify({ upAt: Number(alive.value) } satisfies Connection));
    }
    await tx.run("DELETE FROM gw_state WHERE key = 'last_alive'");
  });
}

export async function readConnection(sql: SqlExecutor, channel: string): Promise<Connection | undefined> {
  const row = await sql.get<{ record: string }>("SELECT record FROM gw_connections WHERE channel = ?", channel);
  return row && (JSON.parse(row.record) as Connection);
}

export async function lastHeard(sql: SqlExecutor, channel: string, { upAt, readAt }: Connection): Promise<number> {
  if (readAt === undefined) return upAt;
  const row = await sql.get<{ received_at: number }>("SELECT received_at FROM gw_inbox WHERE channel = ? AND event_id NOT LIKE 'sent:%' ORDER BY rowid DESC LIMIT 1", channel);
  return row && row.received_at > readAt ? Math.max(upAt, row.received_at) : upAt;
}

export async function lastEvent(sql: SqlExecutor): Promise<number> {
  return (await sql.get<{ id: number }>("SELECT coalesce(max(id), 0) AS id FROM gw_events"))!.id;
}

export async function newestBefore(sql: SqlExecutor, place: Address, since: number): Promise<number | undefined> {
  const row = await sql.get<{ at: number }>(
    `SELECT e.at FROM gw_events e LEFT JOIN gw_inbox i ON i.channel = e.channel AND i.event_id = e.inbox_event
     WHERE e.place = ? AND e.at <= ? AND e.kind = 'message' AND coalesce(i.received_at, e.at) <= ? ORDER BY e.at DESC LIMIT 1`,
    place,
    since,
    since + MARGIN_MS,
  );
  return row?.at;
}

export async function missedMessages(sql: SqlExecutor, channel: string, { lastEvent = 0, backAt = 0 }: Connection): Promise<number> {
  const row = await sql.get<{ count: number }>("SELECT count(*) AS count FROM gw_events WHERE id > ? AND channel = ? AND kind = 'message' AND from_me = 0 AND at <= ?", lastEvent, channel, backAt);
  return row!.count;
}

export interface Change {
  readonly at: number;
  readonly event?: string;
  readonly wake?: string;
}

export function saveConnection(sql: Sql, channel: string, connection: Connection, { at, event, wake }: Change): Promise<void> {
  return sql.transaction(async (tx) => {
    await tx.run("INSERT INTO gw_connections (channel, record) VALUES (?, ?) ON CONFLICT (channel) DO UPDATE SET record = excluded.record", channel, JSON.stringify(connection));
    if (event !== undefined) await tx.run("INSERT INTO gw_events (channel, kind, at, text, wake) VALUES (?, 'connection', ?, ?, 'log')", channel, at, event);
    if (wake !== undefined) await insertWake(tx, { dueAt: at, note: wake, setBy: "connection", source: channel, now: at });
  });
}

const counted = (messages: number) => (messages === 1 ? "1 message" : `${messages} messages`);

export const caughtUpText = (missed: number, unread?: string) =>
  `read ${counted(missed)} that came while it was disconnected${unread === undefined ? "" : `; not all could be read, and Pots tries again at its next connection: ${unread}`}`;

const why = (reason: string | undefined) => (reason === undefined ? "" : ` (${reason})`);

export const downWake = (channel: string, { downAt, reason }: Connection) =>
  `${channel} has been disconnected since ${formatTime(downAt!)}${why(reason)}. Pots keeps trying, and wakes you once more when it is connected again and has read what it missed.`;

export const backWake = (channel: string, { downAt, backAt, reason }: Connection, caught?: string) =>
  `${channel} is connected again. It was disconnected from ${formatTime(downAt!)} to ${formatTime(backAt!)}${why(reason)}.${caught === undefined ? "" : ` Pots ${caught}.`}`;
