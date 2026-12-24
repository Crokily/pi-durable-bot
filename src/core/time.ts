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

export function formatTime(ms: number): string {
  const parts = Object.fromEntries(TIME_FORMAT.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${parts.weekday} (${parts.timeZoneName})`;
}

export const TIME_SCALE = Number(process.env.POTS_TEST_TIME_SCALE) || 1;

export function localMinute(ms: number): string {
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function formatClock(ms: number, now = Date.now(), seconds = false): string {
  const parts = Object.fromEntries(TIME_FORMAT.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  const today = Object.fromEntries(TIME_FORMAT.formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  const day = parts.year === today.year && parts.month === today.month && parts.day === today.day ? "" : `${parts.year}-${parts.month}-${parts.day} `;
  return `${day}${parts.hour}:${parts.minute}${seconds ? `:${parts.second}` : ""} (${parts.timeZoneName})`;
}
