import { formatClock } from "./time.ts";

/** Why model requests fail, in the words people get. */
export type Cause = "limit" | "overloaded" | "network" | "slow" | "other";

/** A run stops at this many failed tries in a row of its model: 2, 4 … 256 seconds apart, the last about 8.5 minutes after the first. */
export const MAX_TRIES = 9;
/** A run stops at this many failed requests since its model last answered that may have cost money. */
export const COSTLY_TRIES = 3;

/** The start of the error of a run that Pots stopped because its model could not answer. pi-ai does not count it as passing. */
export const STOPPED = "Pots stopped asking";
/** Why Pots stopped asking a model, in the error the agent reads; each one names its cause, and none passes in pi-ai. */
const STOP_WHY: Record<Cause, string> = {
  limit: "its usage limit is reached",
  overloaded: "its provider kept failing",
  network: "its provider could not be reached over the network",
  slow: "3 requests got no answer in time, and each may have cost money",
  other: "it kept failing",
};

/** The error of a run Pots stopped: the model ("provider/modelId"), why, and the end its provider named, as Pots' mark. */
export function stopError(model: string, cause: Cause, mark?: string): string {
  return `${STOPPED} ${model}: ${STOP_WHY[cause]}.${mark === undefined ? "" : ` ${mark}`}`;
}

/** Of an error that is Pots' stop, also inside a compaction's failure, the model it names and why. */
export function stopOf(error: string | undefined): { model: string; cause: Cause } | undefined {
  const at = error?.indexOf(`${STOPPED} `) ?? -1;
  if (at < 0) return undefined;
  const rest = error!.slice(at + STOPPED.length + 1);
  const colon = rest.indexOf(": ");
  if (colon < 0) return undefined;
  const why = rest.slice(colon + 2);
  const cause = (Object.keys(STOP_WHY) as Cause[]).find((each) => why.startsWith(STOP_WHY[each]));
  return cause === undefined ? undefined : { model: rest.slice(0, colon), cause };
}

/** The error with which earlier versions stopped a run after 24 hours without an answer. */
export const GAVE_UP = "Pots stopped trying: the model has not answered for 24 hours.";
/** The error with which versions before 0.9.0 stopped a run after 3 requests that may have cost money. */
export const TOO_SLOW = `Pots stopped trying: ${COSTLY_TRIES} requests since the model last answered went out and got no answer in time, and each may have cost money.`;

// What Pots posts for a bot in a place where people wait on it, while its model cannot answer: the bot cannot speak
// then, so Pots says for it that it is stuck or stopped, why, and when it goes on. English unless bot.json's "outage"
// sets a text.

/** The texts of the lines, each one a key of bot.json's "outage". */
export const OUTAGE_LINES = {
  /** While the run asks its model again: {cause} is one of the five below, {when} is "at" or "later". */
  waiting: "I am stuck: {cause}. I will carry on by myself {when}.",
  limit: "my model's usage limit is reached",
  overloaded: "my model's provider is overloaded or failing",
  network: "I cannot reach my model's provider over the network",
  slow: "my model's provider does not answer in time",
  other: "my model does not answer",
  /** {time}: "15:00 (GMT+11)", with the date when it is not today. */
  at: "at about {time}",
  later: "when it answers again",
  /** The run stopped: its model failed 9 tries in a row, or 3 requests that may cost money. {cause} and {when} as above. */
  stopped: "I stopped: {cause}. I will carry on by myself {when}. To go on sooner, someone can sign in to another account with pots login, or switch my model, on the computer I run on.",
  /** The run stopped: a usage limit, or no usage left (402, billing, quota). {when} as above. */
  noUsage: "I stopped: my model's usage limit is reached. I will carry on by myself {when}. To go on sooner, someone can add usage, sign in to another account with pots login, or switch my model, on the computer I run on.",
  /** No time was named, and the model has not answered for 6 hours: Pots no longer checks it. */
  unchecked: "I stopped checking: my model has not answered for 6 hours. A new message, or a new login with pots login on the computer I run on, makes me try again.",
  /** The run ended: the provider refused the login (401, 403). */
  login: "I cannot work: my model's provider refused my login. Someone must sign in again with pots login on the computer I run on. Then I carry on by myself.",
  /** The run ended: the provider refused the request for another reason. */
  refused: "I could not work on this: my model refused the request. The reason is in pots status on the computer I run on.",
} as const;

/** Keys of lines that earlier versions posted: bot.json may still have them, and they are not used. */
export const RETIRED_OUTAGE_LINES: readonly string[] = ["gaveUp", "tooSlow"];

export type OutageLines = { readonly [key in keyof typeof OUTAGE_LINES]: string };
export type OutageKey = keyof typeof OUTAGE_LINES;
/** How a run that ended without an answer ended, as its line says. */
export type Ended = "stopped" | "noUsage" | "login" | "refused";

/** bot.json's "outage" over the defaults. */
export function outageLines(set: Partial<Record<string, string>> | undefined): OutageLines {
  return { ...OUTAGE_LINES, ...Object.fromEntries(Object.entries(set ?? {}).filter((entry): entry is [OutageKey, string] => Object.hasOwn(OUTAGE_LINES, entry[0]) && typeof entry[1] === "string")) };
}

/** "at about 15:00 (GMT+11)" for a time still ahead, else "when it answers again". */
function whenText(lines: OutageLines, until: number | undefined, now: number): string {
  return until === undefined || until <= now ? lines.later : lines.at.replaceAll("{time}", formatClock(until, now));
}

/** The line while the run waits: why, and when it goes on, "at" a wait time when one is known. */
export function waitingLine(lines: OutageLines, cause: Cause, until: number | undefined, now = Date.now()): string {
  return lines.waiting.replaceAll("{cause}", lines[cause]).replaceAll("{when}", whenText(lines, until, now));
}

/** The line when a run ended without an answer: how it ended, why, and when the bot goes on, "at" a time still ahead. */
export function endedLine(lines: OutageLines, ended: Ended, cause: Cause, until: number | undefined, now = Date.now()): string {
  return lines[ended].replaceAll("{cause}", lines[cause]).replaceAll("{when}", whenText(lines, until, now));
}

/** The HTTP status at the start of an error, as pi-ai's providers give it: "401 …", "401: …". */
const STATUS = /^(\d{3})\b/;
/**
 * What providers say when an account has no usage left or its usage limit is reached: pi-ai's own limits that do not
 * pass (as of pi-ai 1.9, also the Google AI Ultra plan's monthly allowance and a model the plan does not include), and
 * others.
 */
const NO_USAGE_WORDS =
  /insufficient_quota|quota exceeded|exceeded your current quota|billing|out of budget|available balance|credit balance|payment required|usage.?limit|plan limit|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)|monthly google ai ultra allowance reached|is not available on the google ai ultra plan/i;
/** What providers say when they refuse a login or a key; not a token count such as max_tokens. */
const LOGIN = /authentication_error|permission_error|invalid_grant|unauthori[sz]ed|forbidden|(?:invalid|incorrect) (?:api key|x-api-key|access token|bearer token|credentials)|api key not valid|(?:token|login|session|credentials?) (?:has |have )?expired|not (?:logged|signed) in|no (?:api key|credentials)/i;
/** What pi-durable puts before an error it passes on, such as "Compaction failed: Summarization failed: ". */
const WRAPPED = /^(?:[A-Z][a-z]+ failed: )+/;

/** The HTTP status at the start of an error, also inside a compaction's failure; NaN when there is none. */
export function httpStatus(error: string): number {
  return Number(STATUS.exec(error.replace(WRAPPED, ""))?.[1]);
}

/**
 * Whether an error says the account has no usage left or its usage limit is reached: the status first, then the
 * words, also inside a compaction's failure. Retrying does not lift such a limit; a person or its reset does.
 */
export function noUsageLeft(error: string | undefined): boolean {
  if (error === undefined) return false;
  return httpStatus(error) === 402 || NO_USAGE_WORDS.test(error);
}

/** How a run ended, from the error that ended it, also inside a compaction's failure. */
export function endedBy(error: string): Ended {
  const stop = stopOf(error);
  if (stop) return stop.cause === "limit" ? "noUsage" : "stopped";
  if (error.includes(TOO_SLOW) || error.includes(GAVE_UP)) return "stopped";
  // A 429 that ended a run is one pi-ai does not count as passing: a usage limit of a subscription or a plan.
  const status = httpStatus(error);
  if (status === 402 || status === 429 || NO_USAGE_WORDS.test(error)) return "noUsage";
  if (status === 401 || status === 403 || LOGIN.test(error)) return "login";
  return "refused";
}

/** Whether the bot goes on by itself after such an end, once its model answers or pi's logins change. */
export function carriesOn(ended: Ended): boolean {
  return ended !== "refused";
}
