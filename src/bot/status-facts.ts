// What a person who talks with the bot sees of its state, as facts: the chat page's status line and pots chat's lines
// come from the same facts, read from the bot's GET /status. A model that does not answer shows as a wait, not as work.
// There is no fact for "setup done": the bot says when its setup is done.

/** The bot's GET /status, as far as these facts need it. */
export interface RawStatus {
  busy?: boolean;
  waiting?: { since?: number; cause?: string; until?: number; next?: number };
  holds?: { model: string; why?: string }[];
  children?: number;
  lastError?: { at: number; error: string };
  channels?: { id: string }[];
}

export interface StatusFacts {
  running: boolean;
  /** It works on something now. */
  busy?: { since?: number };
  /** Its model does not answer: the bot's own line on why (in its language), when it may again, and its next try. */
  waiting?: { cause: string; until?: number; next?: number };
  /** Models Pots stopped asking for now, with why. */
  holds?: { model: string; why: string }[];
  /** Its helpers (children) that work now. */
  children?: number;
  /** The last error that stopped its work. */
  lastError?: { at: number; error: string };
  /** Why it does not run: the first line of its bot.error, or that the gateway does not run it. */
  notRunning?: string;
  /** The chat apps it has, by channel ID. */
  channels: string[];
}

/** The facts of a running bot's status, or of a bot that does not run (notRunning: why, when known). */
export function statusFacts(raw: RawStatus | undefined, notRunning?: string): StatusFacts {
  if (!raw) return { running: false, ...(notRunning ? { notRunning } : {}), channels: [] };
  const waiting = raw.waiting?.cause !== undefined ? { cause: raw.waiting.cause, ...(raw.waiting.until ? { until: raw.waiting.until } : {}), ...(raw.waiting.next ? { next: raw.waiting.next } : {}) } : undefined;
  return {
    running: true,
    // A run that waits for its model is a wait, not work.
    ...(raw.busy && !waiting ? { busy: {} } : {}),
    ...(waiting ? { waiting } : {}),
    ...(raw.holds?.length ? { holds: raw.holds.map((hold) => ({ model: hold.model, why: hold.why ?? "" })) } : {}),
    ...(raw.children ? { children: raw.children } : {}),
    ...(raw.lastError ? { lastError: raw.lastError } : {}),
    channels: (raw.channels ?? []).map((channel) => channel.id),
  };
}
