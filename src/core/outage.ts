import { formatClock } from "./time.ts";

/** Why model requests fail, in the words people get. */
export type Cause = "limit" | "overloaded" | "network" | "slow" | "other";

/**
 * After this many requests that may have cost money since the model last answered, a run sends no more of its requests
 * until the model answers again.
 */
export const COSTLY_TRIES = 3;
/** The error of a run that stopped after 24 hours without an answer. pi-ai does not count it as passing, so the run ends. */
export const GAVE_UP = "Pots stopped trying: the model has not answered for 24 hours.";
/**
 * The error with which earlier versions stopped a run after COSTLY_TRIES requests that may have cost money. pi-ai does not
 * count it as passing. Such a run goes on by itself now, as one that stopped at 24 hours does.
 */
export const TOO_SLOW = `Pots stopped trying: ${COSTLY_TRIES} requests since the model last answered went out and got no answer in time, and each may have cost money.`;

// What Pots posts for a bot in a place where people wait on it, while its model cannot answer: the bot cannot speak
// then, so Pots says for it that it is stuck, why, and when it goes on. English unless bot.json's "outage" sets a text.

/** The texts of the lines, each one a key of bot.json's "outage". */
export const OUTAGE_LINES = {
  /** While the run waits for its model: {cause} is one of the five below, {when} is "at" or "later". */
  waiting: "I am stuck: {cause}. I will carry on by myself {when}.",
  limit: "my model's usage limit is reached",
  overloaded: "my model's provider is overloaded or failing",
  network: "I cannot reach my model's provider over the network",
  slow: "my model's provider does not answer in time",
  other: "my model does not answer",
  /** {time}: "15:00 (GMT+11)", with the date when it is not today. */
  at: "at about {time}",
  later: "when it answers again",
  /** The run ended: 24 hours without an answer, and no time known when it comes back. */
  gaveUp: "I stopped trying: my model has not answered for 24 hours. I will carry on by myself when it answers again. The reason is in pots status on the computer I run on.",
  /** The run waits and sends nothing until its model answers again: 3 requests got no answer in time, and each may have cost money. */
  tooSlow: "I paused: my model did not answer my last 3 requests in time, and each of them may cost money. I will carry on by myself when it answers again.",
  /** The run ended: the provider refused the login (401, 403). */
  login: "I cannot work: my model's provider refused my login. Someone must sign in again with pots login on the computer I run on. Then I carry on by myself.",
  /** The run ended: the account has no usage left (402, billing, quota). */
  noUsage: "I cannot work: my model's account has no usage left. Someone must add usage, or sign in to another account with pots login, on the computer I run on. Then I carry on by myself.",
  /** The run ended: the provider refused the request for another reason. */
  refused: "I could not work on this: my model refused the request. The reason is in pots status on the computer I run on.",
} as const;

export type OutageLines = { readonly [key in keyof typeof OUTAGE_LINES]: string };
export type OutageKey = keyof typeof OUTAGE_LINES;
/** How a run that ended without an answer ended, as its line says; tooSlow only in earlier versions. */
export type Ended = "gaveUp" | "tooSlow" | "login" | "noUsage" | "refused";

/** bot.json's "outage" over the defaults. */
export function outageLines(set: Partial<Record<string, string>> | undefined): OutageLines {
  return { ...OUTAGE_LINES, ...Object.fromEntries(Object.entries(set ?? {}).filter((entry): entry is [OutageKey, string] => Object.hasOwn(OUTAGE_LINES, entry[0]) && typeof entry[1] === "string")) };
}

/** The line while the run waits: why, and when it goes on, "at" a wait time when one is known. */
export function waitingLine(lines: OutageLines, cause: Cause, until: number | undefined, now = Date.now()): string {
  const when = until === undefined ? lines.later : lines.at.replaceAll("{time}", formatClock(until, now));
  return lines.waiting.replaceAll("{cause}", lines[cause]).replaceAll("{when}", when);
}

/**
 * The error of a run that stopped because the provider says the account has no usage left, and named no time: pi-ai
 * counts some of those failures as passing, so Pots ends the run itself. pi-ai does not count Pots' stops as passing.
 */
export const NO_USAGE = "Pots stopped trying: the model's account has no usage left.";

/** The HTTP status at the start of an error, as pi-ai's providers give it: "401 …", "401: …". */
const STATUS = /^(\d{3})\b/;
/** What providers say when an account has no usage left: pi-ai's own limits that do not pass, and others. */
const NO_USAGE_WORDS = /insufficient_quota|quota exceeded|exceeded your current quota|billing|out of budget|available balance|credit balance|payment required|usage limit|plan limit/i;
/** What providers say when they refuse a login or a key; not a token count such as max_tokens. */
const LOGIN = /authentication_error|permission_error|invalid_grant|unauthori[sz]ed|forbidden|(?:invalid|incorrect) (?:api key|x-api-key|access token|bearer token|credentials)|api key not valid|(?:token|login|session|credentials?) (?:has |have )?expired|not (?:logged|signed) in|no (?:api key|credentials)/i;
/** What pi-durable puts before an error it passes on, such as "Compaction failed: Summarization failed: ". */
const WRAPPED = /^(?:[A-Z][a-z]+ failed: )+/;

/**
 * Whether an error says the account has no usage left: the status first, then the words, also inside a compaction's
 * failure. Such a limit names no time a run could wait for, and a person or its reset lifts it.
 */
export function noUsageLeft(error: string | undefined): boolean {
  if (error === undefined) return false;
  if (error.includes(NO_USAGE)) return true;
  const status = Number(STATUS.exec(error.replace(WRAPPED, ""))?.[1]);
  return status === 402 || NO_USAGE_WORDS.test(error);
}

/** How a run ended, from the error that ended it, also inside a compaction's failure. */
export function endedBy(error: string): Ended {
  if (error.includes(TOO_SLOW)) return "tooSlow";
  if (error.includes(GAVE_UP)) return "gaveUp";
  if (noUsageLeft(error)) return "noUsage";
  const status = Number(STATUS.exec(error.replace(WRAPPED, ""))?.[1]);
  if (status === 401 || status === 403 || LOGIN.test(error)) return "login";
  return "refused";
}

/** Whether the bot goes on by itself after such an end, once its model answers or pi's logins change. */
export function carriesOn(ended: Ended): boolean {
  return ended !== "refused";
}
