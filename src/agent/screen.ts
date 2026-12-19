import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { formatTime } from "../core/time.ts";

export const SCREEN_VARIABLES = ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY"] as const;

export const SCREEN_IDLE_MS = 10 * 60_000;
const HEARTBEAT_MS = 30_000;

export interface Screen {
  key: string | undefined;
  label: string;
  env: Record<string, string>;
}

export function screenOf(setting: Readonly<Record<string, string>> | undefined, gatewayEnv: NodeJS.ProcessEnv, platform = process.platform): Screen {
  const env: Record<string, string> = {};
  if (setting) Object.assign(env, setting);
  else for (const name of SCREEN_VARIABLES) if (gatewayEnv[name]) env[name] = gatewayEnv[name];
  if (platform === "darwin") return { key: "macos", label: "the screen of this Mac", env };
  if (platform === "win32") return { key: "windows", label: "the screen of this Windows computer", env };
  if (env.DISPLAY) return { key: x11Key(env.DISPLAY), label: `DISPLAY=${env.DISPLAY}`, env };
  const wayland = env.WAYLAND_DISPLAY;
  if (wayland) {
    const socket = wayland.startsWith("/") ? wayland : join(env.XDG_RUNTIME_DIR ?? gatewayEnv.XDG_RUNTIME_DIR ?? "", wayland);
    return { key: `wayland:${socket}`, label: `WAYLAND_DISPLAY=${wayland}`, env };
  }
  return { key: undefined, label: "no screen", env };
}

function x11Key(display: string): string {
  const match = /^(.*):(\d+)(?:\.\d+)?$/.exec(display);
  if (!match) return `x11:${display}`;
  const host = ["", "unix", "localhost", "127.0.0.1"].includes(match[1]!) ? "local" : match[1]!;
  return `x11:${host}:${match[2]}`;
}

export interface Holder {
  bot: string;
  name: string;
  agent: string;
  conversation: string;
}

export interface Lease extends Holder {
  screen: string;
  pid: number;
  since: number;
  lastUse: number;
  running: number;
}

export type Taken = { ok: true; held(): boolean; done(): void } | { ok: false; lease: Lease };

/** Machine-wide, for the processes of this user: /tmp is the same for a service and a terminal, $TMPDIR is not. */
function defaultFile(): string {
  if (process.platform === "win32") return join(tmpdir(), "pots-screens.sqlite");
  return join("/tmp", `pots-screens-${process.getuid?.() ?? "user"}.sqlite`);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leases (
  screen TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  name TEXT NOT NULL,
  agent TEXT NOT NULL,
  conversation TEXT NOT NULL,
  pid INTEGER NOT NULL,
  since INTEGER NOT NULL,
  last_use INTEGER NOT NULL,
  running INTEGER NOT NULL
);`;

interface Row {
  screen: string;
  bot: string;
  name: string;
  agent: string;
  conversation: string;
  pid: number;
  since: number;
  last_use: number;
  running: number;
}

function processAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class ScreenLeases {
  readonly #db: DatabaseSync;
  readonly #idleMs: number;
  readonly #running = new Map<string, number>();
  #heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(file = defaultFile(), options: { idleMs?: number } = {}) {
    this.#db = new DatabaseSync(file, { timeout: 10_000 });
    this.#db.exec(SCHEMA);
    this.#idleMs = options.idleMs ?? SCREEN_IDLE_MS;
  }

  static #shared: ScreenLeases | undefined;
  static shared(): ScreenLeases {
    return (ScreenLeases.#shared ??= new ScreenLeases());
  }

  static get opened(): ScreenLeases | undefined {
    return ScreenLeases.#shared;
  }

  get idleMs(): number {
    return this.#idleMs;
  }

  take(screen: string, holder: Holder, now = Date.now()): Taken {
    const busy = this.#transaction(() => {
      const row = this.#db.prepare("SELECT * FROM leases WHERE screen = ?").get(screen) as Row | undefined;
      const mine = row !== undefined && row.bot === holder.bot && row.conversation === holder.conversation && row.pid === process.pid;
      if (row && !mine && this.#inForce(row, now)) return lease(row);
      this.#db
        .prepare("DELETE FROM leases WHERE bot = ? AND conversation = ? AND pid = ? AND screen <> ?")
        .run(holder.bot, holder.conversation, process.pid, screen);
      this.#db
        .prepare(
          `INSERT INTO leases (screen, bot, name, agent, conversation, pid, since, last_use, running) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (screen) DO UPDATE SET bot = excluded.bot, name = excluded.name, agent = excluded.agent, conversation = excluded.conversation,
             pid = excluded.pid, since = excluded.since, last_use = excluded.last_use, running = excluded.running`,
        )
        .run(screen, holder.bot, holder.name, holder.agent, holder.conversation, process.pid, mine ? row.since : now, now, mine ? row.running + 1 : 1);
      return undefined;
    });
    if (busy) return { ok: false, lease: busy };
    const key = JSON.stringify([screen, holder.bot, holder.conversation]);
    this.#running.set(key, (this.#running.get(key) ?? 0) + 1);
    this.#beat();
    let done = false;
    return {
      ok: true,
      held: () => {
        const current = this.holder(screen);
        return current?.pid === process.pid && current.bot === holder.bot && current.conversation === holder.conversation;
      },
      done: () => {
        if (done) return;
        done = true;
        const left = (this.#running.get(key) ?? 1) - 1;
        if (left > 0) this.#running.set(key, left);
        else this.#running.delete(key);
        this.#beat();
        this.#db
          .prepare("UPDATE leases SET running = max(running - 1, 0), last_use = ? WHERE screen = ? AND bot = ? AND conversation = ? AND pid = ?")
          .run(Date.now(), screen, holder.bot, holder.conversation, process.pid);
      },
    };
  }

  seize(screen: string, holder: Holder, now = Date.now()): { done(): void } {
    this.#transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO leases (screen, bot, name, agent, conversation, pid, since, last_use, running) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT (screen) DO UPDATE SET bot = excluded.bot, name = excluded.name, agent = excluded.agent, conversation = excluded.conversation,
             pid = excluded.pid, since = excluded.since, last_use = excluded.last_use, running = 1`,
        )
        .run(screen, holder.bot, holder.name, holder.agent, holder.conversation, process.pid, now, now);
    });
    const key = JSON.stringify([screen, holder.bot, holder.conversation]);
    this.#running.set(key, 1);
    this.#beat();
    let done = false;
    return {
      done: () => {
        if (done) return;
        done = true;
        this.#running.delete(key);
        this.#beat();
      },
    };
  }

  release(bot: string, conversation?: string): void {
    if (conversation === undefined) this.#db.prepare("DELETE FROM leases WHERE bot = ? AND pid = ?").run(bot, process.pid);
    else this.#db.prepare("DELETE FROM leases WHERE bot = ? AND conversation = ? AND pid = ?").run(bot, conversation, process.pid);
  }

  holder(screen: string, now = Date.now()): Lease | undefined {
    const row = this.#db.prepare("SELECT * FROM leases WHERE screen = ?").get(screen) as Row | undefined;
    return row && this.#inForce(row, now) ? lease(row) : undefined;
  }

  close(): void {
    this.#running.clear();
    this.#beat();
    this.#db.close();
  }

  #inForce(row: Row, now: number): boolean {
    return now - row.last_use < this.#idleMs && processAlive(row.pid);
  }

  #beat(): void {
    if (this.#running.size === 0) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = undefined;
      return;
    }
    this.#heartbeat ??= setInterval(() => {
      for (const key of this.#running.keys()) {
        const [screen, bot, conversation] = JSON.parse(key) as [string, string, string];
        this.#db.prepare("UPDATE leases SET last_use = ? WHERE screen = ? AND bot = ? AND conversation = ? AND pid = ?").run(Date.now(), screen, bot, conversation, process.pid);
      }
    }, HEARTBEAT_MS);
    this.#heartbeat.unref();
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

function lease(row: Row): Lease {
  return {
    screen: row.screen,
    bot: row.bot,
    name: row.name,
    agent: row.agent,
    conversation: row.conversation,
    pid: row.pid,
    since: row.since,
    lastUse: row.last_use,
    running: row.running,
  };
}

export const desktopHolder = (link: string) => `desktop:${link}`;

export function renderBusy(screen: Screen, lease: Lease, idleMs: number, self: string): string {
  const link = /^desktop:(D\d+)$/.exec(lease.conversation)?.[1];
  if (link) {
    const whose = lease.bot === self ? "your" : `${lease.name}'s (bot folder ${lease.bot})`;
    return (
      `Not run: ${screen.label} is in use by a person, through ${whose} desktop page link ${link}, since ${formatTime(lease.since)}. ` +
      `It frees when they hand the desktop back or the link ends; pots page list shows when it ends, and pots page unlink ${link}${lease.bot === self ? "" : ` --bot ${basename(lease.bot)}`} ends it now.`
    );
  }
  const who = lease.bot === self ? lease.agent : `${lease.agent} of ${lease.name} (bot folder ${lease.bot})`;
  return (
    `Not run: ${screen.label} is in use by ${who}, since ${formatTime(lease.since)}. ` +
    `Its last use: ${formatTime(lease.lastUse)}${lease.running > 0 ? ", and a screen command of it is running now" : ""}. ` +
    `The screen frees when that agent's work ends, or when it has not used the screen for ${Math.round(idleMs / 60_000)} minutes` +
    `${lease.running > 0 ? "" : ` (at ${formatTime(lease.lastUse + idleMs)})`}.`
  );
}

export const NO_SCREEN =
  "Not run: you have no screen. The screen setting in bot.json, or the gateway's environment when that is unset, has no DISPLAY or WAYLAND_DISPLAY. " +
  'When you have found or set up a desktop, write its environment into the screen setting of bot.json, for example "screen": {"DISPLAY": ":99"}.';
