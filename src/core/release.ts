import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeState } from "./env-file.ts";
import { request, within } from "./request.ts";
import { TIME_SCALE } from "./time.ts";
import { PACKAGE_NAME, VERSION } from "./version.ts";

const FIRST_CHECK_MS = 10 * 60_000 * TIME_SCALE;
const CHECK_EVERY_MS = 24 * 3_600_000 * TIME_SCALE;
const ANSWER_WAIT_MS = 30_000;
const NOTICE_GAP_MS = 7 * 24 * 3_600_000 * TIME_SCALE;

export const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

// Precedence of prerelease identifiers: https://semver.org/#spec-item-11
function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i];
    const y = right[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const numbers = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (numbers[0] && numbers[1]) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (numbers[0] !== numbers[1]) return numbers[0] ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function isNewer(candidate: string, current: string): boolean {
  const a = SEMVER.exec(candidate);
  const b = SEMVER.exec(current);
  if (!a || !b) return false;
  for (const part of [1, 2, 3]) {
    if (Number(a[part]) !== Number(b[part])) return Number(a[part]) > Number(b[part]);
  }
  return comparePrerelease(a[4], b[4]) > 0;
}

export const distTagOf = (version: string): "next" | "latest" => (SEMVER.exec(version)?.[4] === undefined ? "latest" : "next");

// npm reads its settings from npm_config_* variables in any case: https://docs.npmjs.com/cli/v11/using-npm/config#environment-variables
function newestUrl(): string {
  const registry = process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
  return `${registry.replace(/\/+$/, "")}/${PACKAGE_NAME.replace("/", "%2f")}/${distTagOf(VERSION)}`;
}

interface Assignment {
  running: string;
  bot?: string;
  at: number;
}

function assignment(file: string): Assignment | undefined {
  if (!existsSync(file)) return undefined;
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (typeof saved?.running !== "string" || !SEMVER.test(saved.running) || !Number.isFinite(saved.at)) {
    throw new Error(`invalid release notice in ${file}`);
  }
  return saved;
}

export function takeReleaseNotice(home: string, running: string, bot: string, now: number): boolean {
  const file = join(home, "release-notice.json");
  const given = assignment(file);
  const last = given && distTagOf(given.running) === distTagOf(running) ? given : undefined;
  if (last?.running === running) return last.bot === bot;
  if (last && (!isNewer(running, last.running) || now - last.at < NOTICE_GAP_MS)) return false;
  writeState(file, { running, bot, at: now } satisfies Assignment);
  return true;
}

export class ReleaseWatch {
  readonly #print: (message: string, data?: Record<string, unknown>) => void;
  #latest: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;

  constructor(print: (message: string, data?: Record<string, unknown>) => void) {
    this.#print = print;
  }

  get available(): string | undefined {
    return this.#latest && isNewer(this.#latest, VERSION) ? this.#latest : undefined;
  }

  notice(home: string, bot: string): string | undefined {
    const latest = this.available;
    if (!latest) return undefined;
    try {
      return takeReleaseNotice(home, VERSION, bot, Date.now()) ? latest : undefined;
    } catch (error) {
      this.#print("could not route the release notice", { error: String(error) });
      return undefined;
    }
  }

  start(): void {
    this.#next(FIRST_CHECK_MS);
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  #next(ms: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#check(), ms);
    this.#timer.unref();
  }

  async #check(): Promise<void> {
    const url = newestUrl();
    try {
      const response = await request(url, { headers: { accept: "application/json" }, signal: within(ANSWER_WAIT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { version } = (await response.json()) as { version?: unknown };
      if (typeof version !== "string" || !SEMVER.test(version)) throw new Error("the answer has no version");
      if (version !== this.#latest) this.#print("newest release on npm", { version });
      this.#latest = version;
    } catch (error) {
      this.#print("could not ask npm for the newest release", { url, error: error instanceof Error ? error.message : String(error) });
    }
    this.#next(CHECK_EVERY_MS);
  }
}
