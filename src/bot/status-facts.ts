// What a person who talks with the bot sees of its state, as facts: the chat page's status line and pots chat's lines
// come from the same facts, read from the bot's GET /status. A model that does not answer shows as a wait, not as work.
// There is no fact for "setup done": the bot says when its setup is done. Error texts pass safeReason: one short line,
// never raw JSON or something that looks like a key.

import { safeReason } from "../core/safe-reason.ts";

/** The bot's GET /status, as far as these facts need it. */
export interface RawStatus {
  busy?: boolean;
  /** When the run started, when the gateway saw it start. */
  busySince?: number;
  waiting?: { since?: number; cause?: string; until?: number; next?: number };
  holds?: { model: string; why?: string }[];
  children?: number;
  /** The last failed run; over: when a later run ended well. */
  lastError?: { at: number; error: string; over?: number };
  /** The first line of bot.json.error: the gateway could not apply bot.json, and the bot runs its last good definition. */
  definitionError?: string;
  channels?: { id: string }[];
}

export interface StatusFacts {
  running: boolean;
  /** It works on something now: since when, when the gateway saw the run start. */
  busy?: { since?: number };
  /**
   * Its model does not answer: the bot's own line on why (in its language), as a sentence that Pots' own words can
   * follow; when it may again, and its next try.
   */
  waiting?: { cause: string; until?: number; next?: number };
  /** Models Pots stopped asking for now, with why. */
  holds?: { model: string; why: string }[];
  /** Its helpers (children) that work now. */
  children?: number;
  /** The error that stopped its last run, while no later run ended well. */
  lastError?: { at: number; error: string };
  /** Its bot.json has an error, so it runs its last good definition: the first line of the error. */
  definitionError?: string;
  /** Why it does not run: the first line of its bot.json.error, or that the gateway does not run it. */
  notRunning?: string;
  /** The chat apps it has besides the chat these facts are shown in, by channel ID. */
  channels: string[];
}

/**
 * The facts of a running bot's status, or of a bot that does not run (notRunning: why, when known). here: the channel
 * of the chat they are shown in, which is not one of the chat apps it has.
 */
export function statusFacts(raw: RawStatus | undefined, here?: string, notRunning?: string): StatusFacts {
  if (!raw) return { running: false, ...(notRunning ? { notRunning: safeReason(notRunning) } : {}), channels: [] };
  const waiting = raw.waiting?.cause !== undefined ? { cause: sentence(raw.waiting.cause), ...(raw.waiting.until ? { until: raw.waiting.until } : {}), ...(raw.waiting.next ? { next: raw.waiting.next } : {}) } : undefined;
  return {
    running: true,
    // A run that waits for its model is a wait, not work.
    ...(raw.busy && !waiting ? { busy: raw.busySince !== undefined ? { since: raw.busySince } : {} } : {}),
    ...(waiting ? { waiting } : {}),
    ...(raw.holds?.length ? { holds: raw.holds.map((hold) => ({ model: hold.model, why: hold.why ?? "" })) } : {}),
    ...(raw.children ? { children: raw.children } : {}),
    ...(raw.lastError && raw.lastError.over === undefined ? { lastError: { at: raw.lastError.at, error: safeReason(raw.lastError.error, [], "the model request failed") } } : {}),
    ...(raw.definitionError ? { definitionError: safeReason(raw.definitionError) } : {}),
    channels: (raw.channels ?? []).map((channel) => channel.id).filter((channel) => channel !== here),
  };
}

/** The bot's cause line ("my model's usage limit is reached") as a sentence: a capital first letter and an end mark. */
function sentence(text: string): string {
  const line = text.trim();
  if (!line) return line;
  const first = line[0]!.toLocaleUpperCase() + line.slice(1);
  if (/[.!?…。！？]$/.test(first)) return first;
  return /[\u3000-\u9fff\uff00-\uffef]$/.test(first) ? `${first}。` : `${first}.`;
}
