import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile, writeState } from "./env-file.ts";
import { request, within } from "./request.ts";
import { TIME_SCALE } from "./time.ts";
import { VERSION } from "./version.ts";

export const COUNT_ABOUT = "https://github.com/Crokily/pi-durable-bot#daily-count";
const COUNT_URL = "https://pots.sh/count";
const LOOK_EVERY_MS = 60_000 * TIME_SCALE;
const FIRST_RETRY_MS = 60_000 * TIME_SCALE;
const LAST_RETRY_MS = 3_600_000 * TIME_SCALE;
const NEAR_MIDNIGHT_MS = 600_000 * TIME_SCALE;
const DAY_MS = 86_400_000;
const ANSWER_WAIT_MS = 30_000;

type Print = (message: string, data?: Record<string, unknown>) => void;

export type CountSetting = { readonly on: true } | { readonly on: false; readonly why?: string };

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const nearMidnight = (ms: number): boolean => ms % DAY_MS < NEAR_MIDNIGHT_MS || ms % DAY_MS >= DAY_MS - NEAR_MIDNIGHT_MS;

function settingsIn(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("it does not hold a JSON object");
  return value as Record<string, unknown>;
}

export function countSetting(file: string): CountSetting {
  let count: unknown;
  try {
    count = settingsIn(file).count;
  } catch (error) {
    return { on: false, why: `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (count === undefined || count === true) return { on: true };
  if (count === false) return { on: false };
  return { on: false, why: `"count" in ${file} is ${JSON.stringify(count)}, not true or false` };
}

export function keepDoNotTrack(file: string, env: NodeJS.ProcessEnv = process.env): void {
  const value = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (!value || value === "0" || value === "false") return;
  const settings = settingsIn(file);
  if (settings.count !== false) writePrivateFile(file, `${JSON.stringify({ ...settings, count: false }, null, 2)}\n`);
}

export function lastCountDay(home: string): string | undefined {
  try {
    const { day } = JSON.parse(readFileSync(join(home, "count.json"), "utf8")) as { day?: unknown };
    return typeof day === "string" ? day : undefined;
  } catch {
    return undefined;
  }
}

export class DailyCount {
  readonly #home: string;
  readonly #settings: string;
  readonly #print: Print;
  readonly #url: string;
  #answered: string | undefined;
  #sending = false;
  #retryAt = 0;
  #retry = FIRST_RETRY_MS;
  #said: string | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor({ home, settings, print, url = process.env.POTS_TEST_COUNT_URL || COUNT_URL }: { home: string; settings: string; print: Print; url?: string }) {
    this.#home = home;
    this.#settings = settings;
    this.#print = print;
    this.#url = url;
  }

  start(): void {
    this.#answered = lastCountDay(this.#home);
    this.#timer = setInterval(() => void this.#look(), LOOK_EVERY_MS);
    this.#timer.unref();
    void this.#look();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  async #look(): Promise<void> {
    const now = Date.now();
    const day = utcDay(now);
    if (day === this.#answered || this.#sending || now < this.#retryAt || nearMidnight(now)) return;
    const setting = countSetting(this.#settings);
    if (!setting.on) {
      if (setting.why !== undefined && setting.why !== this.#said) this.#print("does not count on pots.sh", { why: setting.why });
      this.#said = setting.why;
      return;
    }
    this.#said = undefined;
    this.#sending = true;
    let status: number;
    try {
      status = (await request(this.#url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: VERSION }), signal: within(ANSWER_WAIT_MS) })).status;
    } catch (error) {
      return this.#later(error instanceof Error ? error.message : String(error));
    } finally {
      this.#sending = false;
    }
    const taken = status >= 200 && status < 300;
    if (!taken && !(status >= 400 && status < 500)) return this.#later(`HTTP ${status}`);
    this.#answered = day;
    this.#retry = FIRST_RETRY_MS;
    if (taken) this.#print("counted on pots.sh", { version: VERSION, day });
    else this.#print("pots.sh did not take the count", { version: VERSION, day, status });
    try {
      writeState(join(this.#home, "count.json"), { day });
    } catch (error) {
      this.#print("could not keep the day of the count", { home: this.#home, error: String(error) });
    }
  }

  #later(error: string): void {
    this.#retryAt = Date.now() + this.#retry;
    this.#retry = Math.min(2 * this.#retry, LAST_RETRY_MS);
    this.#print("could not count on pots.sh", { url: this.#url, error });
  }
}
