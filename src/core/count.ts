import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeState } from "./env-file.ts";
import { request, within } from "./request.ts";
import { TIME_SCALE } from "./time.ts";
import { VERSION } from "./version.ts";

const COUNT_URL = "https://pots.sh/count";
const LOOK_EVERY_MS = 60_000 * TIME_SCALE;
const FIRST_RETRY_MS = 60_000 * TIME_SCALE;
const LAST_RETRY_MS = 3_600_000 * TIME_SCALE;
const ANSWER_WAIT_MS = 30_000;

type Print = (message: string, data?: Record<string, unknown>) => void;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function countedDay(file: string): string | undefined {
  try {
    const { day } = JSON.parse(readFileSync(file, "utf8")) as { day?: unknown };
    return typeof day === "string" ? day : undefined;
  } catch {
    return undefined;
  }
}

export class DailyCount {
  readonly #file: string;
  readonly #on: () => boolean;
  readonly #print: Print;
  readonly #url: string;
  #counted: string | undefined;
  #sending = false;
  #retryAt = 0;
  #retry = FIRST_RETRY_MS;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor({ home, on, print, url = process.env.POTS_TEST_COUNT_URL || COUNT_URL }: { home: string; on: () => boolean; print: Print; url?: string }) {
    this.#file = join(home, "counted.json");
    this.#on = on;
    this.#print = print;
    this.#url = url;
  }

  start(): void {
    this.#counted = countedDay(this.#file);
    this.#timer = setInterval(() => void this.#look(), LOOK_EVERY_MS);
    this.#timer.unref();
    void this.#look();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  async #look(): Promise<void> {
    const day = utcDay(Date.now());
    if (day === this.#counted || this.#sending || Date.now() < this.#retryAt) return;
    this.#sending = true;
    try {
      if (!this.#on()) return;
      const response = await request(this.#url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: VERSION }), signal: within(ANSWER_WAIT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.#counted = day;
      this.#retry = FIRST_RETRY_MS;
      this.#print("counted on pots.sh", { version: VERSION, day });
    } catch (error) {
      this.#retryAt = Date.now() + this.#retry;
      this.#retry = Math.min(2 * this.#retry, LAST_RETRY_MS);
      this.#print("could not count on pots.sh", { url: this.#url, error: error instanceof Error ? error.message : String(error) });
      return;
    } finally {
      this.#sending = false;
    }
    try {
      writeState(this.#file, { day });
    } catch (error) {
      this.#print("could not keep the day of the count", { file: this.#file, error: String(error) });
    }
  }
}
