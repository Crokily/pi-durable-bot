/** One formatter for every time the agent reads: making one takes far longer than formatting with it. */
const TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  weekday: "long",
  hourCycle: "h23",
  timeZoneName: "short",
});

/** "2026-10-27 17:04:07 Tuesday (GMT+11)", in the machine's time zone. */
export function formatTime(ms: number): string {
  const parts = Object.fromEntries(TIME_FORMAT.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${parts.weekday} (${parts.timeZoneName})`;
}

/**
 * Pots' own waits after a model request failed, and the gaps between its tries, are this much of their length: 1, but
 * less in tests (POTS_TEST_TIME_SCALE=0.01 makes a minute 0.6 seconds). So is the wait before a bot that failed to
 * start is tried again.
 */
export const TIME_SCALE = Number(process.env.POTS_TEST_TIME_SCALE) || 1;

/** "2026-11-25 22:16:41 +11:00": the machine's local time, to the second, with its offset from UTC. */
export function localTime(ms: number): string {
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const zone = `${sign}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())} ${zone}`;
}

/**
 * A time people read in a line: "15:00 (GMT+11)" on the day of `now`, else "2026-12-05 10:00 (GMT+11)", in the
 * machine's time zone, with no words of a language.
 */
export function formatClock(ms: number, now = Date.now()): string {
  const parts = Object.fromEntries(TIME_FORMAT.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  const today = Object.fromEntries(TIME_FORMAT.formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  const day = parts.year === today.year && parts.month === today.month && parts.day === today.day ? "" : `${parts.year}-${parts.month}-${parts.day} `;
  return `${day}${parts.hour}:${parts.minute} (${parts.timeZoneName})`;
}
