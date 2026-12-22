import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeState } from "./env-file.ts";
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

// npm reads its settings from npm_config_* variables in any case: https://docs.npmjs.com/cli/v11/using-npm/config#environment-variables
function latestUrl(): string {
  const registry = process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
  return `${registry.replace(/\/+$/, "")}/${PACKAGE_NAME.replace("/", "%2f")}/latest`;
}

interface Assignment {
  running: string;
  at: number;
  key: string;
  passed: string[];
}

export interface ReleaseNote {
  key: string;
  file: string;
  pass: string;
}

function assignment(file: string): Assignment | undefined {
  if (!existsSync(file)) return undefined;
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (typeof saved?.running !== "string" || !SEMVER.test(saved.running) || !Number.isFinite(saved.at) || typeof saved.key !== "string" || !Array.isArray(saved.passed)) {
    throw new Error(`invalid release notice in ${file}`);
  }
  return saved;
}

export function releaseNote(home: string, running: string, bot: string, dm: string, now: number, render: () => string): ReleaseNote | undefined {
  const file = join(home, "release-notice.json");
  const pass = join(home, "release-pass");
  const key = createHash("sha256").update(JSON.stringify([running, bot, dm])).digest("hex").slice(0, 16);
  const last = assignment(file);
  let passed: string[] = [];
  if (last?.running === running) {
    const returned = existsSync(pass) && readFileSync(pass, "utf8").trim() === last.key;
    if (!returned) return last.key === key ? { key, file, pass } : undefined;
    passed = [...last.passed, last.key];
    if (passed.includes(key)) return undefined;
  } else if (last && (!isNewer(running, last.running) || now - last.at < NOTICE_GAP_MS)) return undefined;
  writeState(file, { note: render(), running, at: now, key, passed }, 2);
  return { key, file, pass };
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

  note(home: string, bot: string, dm: string, render: (latest: string) => string): ReleaseNote | undefined {
    const latest = this.available;
    if (!latest) return undefined;
    try {
      return releaseNote(home, VERSION, bot, dm, Date.now(), () => render(latest));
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
    const url = latestUrl();
    try {
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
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
