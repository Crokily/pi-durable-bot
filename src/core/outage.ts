import { formatClock } from "./time.ts";

export type Cause = "limit" | "overloaded" | "network" | "slow" | "other";

export const MAX_TRIES = 9;
export const COSTLY_TRIES = 3;

export const STOPPED = "Pots stopped asking";
const STOP_WHY: Record<Cause, string> = {
  limit: "its usage limit is reached",
  overloaded: "its provider kept failing",
  network: "its provider could not be reached over the network",
  slow: "3 requests got no answer in time, and each may have cost money",
  other: "it kept failing",
};

export function stopError(model: string, cause: Cause, mark?: string): string {
  return `${STOPPED} ${model}: ${STOP_WHY[cause]}.${mark === undefined ? "" : ` ${mark}`}`;
}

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

export const GAVE_UP = "Pots stopped trying: the model has not answered for 24 hours.";
export const TOO_SLOW = `Pots stopped trying: ${COSTLY_TRIES} requests since the model last answered went out and got no answer in time, and each may have cost money.`;

export const OUTAGE_LINES = {
  waiting: "I am stuck: {cause}. I will carry on by myself {when}.",
  limit: "my model's usage limit is reached",
  overloaded: "my model's provider is overloaded or failing",
  network: "I cannot reach my model's provider over the network (if this goes on, check the connection or the proxy of the computer I run on)",
  slow: "my model's provider does not answer in time",
  other: "my model does not answer",
  at: "at about {time}",
  later: "when it answers again",
  stopped: "I stopped: {cause}. I will carry on by myself {when}. To go on sooner, someone can sign in to another account with pots login, or switch my model, on the computer I run on.",
  noUsage: "I stopped: my model's usage limit is reached. I will carry on by myself {when}. To go on sooner, someone can add usage and write to me, or, on the computer I run on, sign in to another account with pots login or switch my model.",
  unchecked: "I stopped checking: my model has not answered for 6 hours. A new message, or a new login with pots login on the computer I run on, makes me try again.",
  login: "I cannot work: my model's provider refused my login. Someone must sign in again with pots login on the computer I run on. Then I carry on by myself.",
  refused: "I could not work on this: my model refused the request. The reason is in pots status on the computer I run on.",
} as const;

export const RETIRED_OUTAGE_LINES: readonly string[] = ["gaveUp", "tooSlow"];

export type OutageLines = { readonly [key in keyof typeof OUTAGE_LINES]: string };
export type OutageKey = keyof typeof OUTAGE_LINES;
export type Ended = "stopped" | "noUsage" | "login" | "refused";

export function outageLines(set: Partial<Record<string, string>> | undefined): OutageLines {
  return { ...OUTAGE_LINES, ...Object.fromEntries(Object.entries(set ?? {}).filter((entry): entry is [OutageKey, string] => Object.hasOwn(OUTAGE_LINES, entry[0]) && typeof entry[1] === "string")) };
}

function whenText(lines: OutageLines, until: number | undefined, now: number): string {
  return until === undefined || until <= now ? lines.later : lines.at.replaceAll("{time}", formatClock(until, now));
}

export function waitingLine(lines: OutageLines, cause: Cause, until: number | undefined, now = Date.now()): string {
  return lines.waiting.replaceAll("{cause}", lines[cause]).replaceAll("{when}", whenText(lines, until, now));
}

export function endedLine(lines: OutageLines, ended: Ended, cause: Cause, until: number | undefined, now = Date.now()): string {
  return lines[ended].replaceAll("{cause}", lines[cause]).replaceAll("{when}", whenText(lines, until, now));
}

const STATUS = /^(\d{3})\b/;
const NO_USAGE_WORDS = /insufficient_quota|quota exceeded|exceeded your current quota|billing|out of budget|available balance|credit balance|payment required|usage.?limit|plan limit|"code"\s*:\s*"?1308(?![0-9])/i;
const LOGIN = /authentication_error|permission_error|invalid_grant|unauthori[sz]ed|forbidden|(?:invalid|incorrect) (?:api key|x-api-key|access token|bearer token|credentials)|api key not valid|(?:token|login|session|credentials?) (?:has |have )?expired|not (?:logged|signed) in|no (?:api key|credentials)/i;
/**
 * pi-durable puts "Compaction failed: " and "Summarization failed: " before an error it passes on:
 * https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/generation.ts#L544-L546
 * https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/compaction.ts#L389
 */
const WRAPPED = /^(?:[A-Z][a-z]+ failed: )+/;

export function httpStatus(error: string): number {
  return Number(STATUS.exec(error.replace(WRAPPED, ""))?.[1]);
}

export function noUsageLeft(error: string | undefined): boolean {
  if (error === undefined) return false;
  return httpStatus(error) === 402 || NO_USAGE_WORDS.test(error);
}

export function endedBy(error: string): Ended {
  const stop = stopOf(error);
  if (stop) return stop.cause === "limit" ? "noUsage" : "stopped";
  if (error.includes(TOO_SLOW) || error.includes(GAVE_UP)) return "stopped";
  // pi-ai retries a 429 unless it reads as a usage limit of a plan or account: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/retry.ts#L329-L334
  const status = httpStatus(error);
  if (status === 402 || status === 429 || NO_USAGE_WORDS.test(error)) return "noUsage";
  if (status === 401 || status === 403 || LOGIN.test(error)) return "login";
  return "refused";
}

export function carriesOn(ended: Ended): boolean {
  return ended !== "refused";
}
