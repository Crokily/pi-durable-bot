import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ScreenLeases } from "../agent/screen.ts";
import { readSecrets } from "../core/env-file.ts";
import { POTS_HOME, SECRETS_DIR } from "../core/home.ts";
import { KEYSYM, openKeyPresser, type VncTarget } from "../pages/rfb.ts";
import { system32 } from "./admin.ts";
import type { OwnVnc } from "./ultravnc.ts";

export const PIN_FILE = "windows-pin.env";
const RELOCK_CHECK_MS = 5_000;
const RELOCK_OWED_REFRESH_MS = 60_000;
const RELOCK_OWED_FRESH_MS = 5 * 60_000;
const NOT_HELD = "this screen command no longer holds the screen";

const execFileAsync = promisify(execFile);

export interface LockSystem {
  session(): Promise<string>;
  locked(): Promise<boolean>;
  lock(): Promise<void>;
  wrongServer(port: number): Promise<string | undefined>;
  keys(target: VncTarget): Promise<{ press(keysym: number): Promise<void>; close(): void }>;
  sleep(ms: number): Promise<void>;
}

let ownSession: string | undefined;
async function sessionOfThisProcess(): Promise<string> {
  if (ownSession !== undefined) return ownSession;
  const session = parseTasklist(await tasklist(["/FI", `PID eq ${process.pid}`]))[0]?.session;
  if (session === undefined) throw new Error("tasklist did not show this process's session");
  ownSession = session;
  return session;
}

async function tasklist(filters: readonly string[]): Promise<string> {
  return (await execFileAsync(system32("tasklist.exe"), ["/FO", "CSV", "/NH", ...filters], { windowsHide: true })).stdout;
}

export function parseTasklist(text: string): { name: string; pid: number; session: string }[] {
  const rows: { name: string; pid: number; session: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]!);
    if (fields.length < 4 || !/^\d+$/.test(fields[1]!)) continue;
    rows.push({ name: fields[0]!, pid: Number(fields[1]), session: fields[3]! });
  }
  return rows;
}

export function listenerOf(netstat: string, port: number): number | undefined {
  for (const line of netstat.split(/\r?\n/)) {
    const match = /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$/.exec(line);
    if (match && Number(match[1]) === port) return Number(match[2]);
  }
  return undefined;
}

/** LockWorkStation works only from a process on the interactive desktop: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-lockworkstation#remarks */
const windowsLockSystem: LockSystem = {
  session: () => sessionOfThisProcess(),
  async locked() {
    const session = await sessionOfThisProcess();
    return parseTasklist(await tasklist(["/FI", "IMAGENAME eq LogonUI.exe", "/FI", `SESSION eq ${session}`])).some((row) => row.name.toLowerCase() === "logonui.exe");
  },
  async lock() {
    await execFileAsync(system32("rundll32.exe"), ["user32.dll,LockWorkStation"], { windowsHide: true });
  },
  async wrongServer(port) {
    const session = await sessionOfThisProcess();
    const pid = listenerOf((await execFileAsync(system32("netstat.exe"), ["-ano", "-p", "TCP"], { windowsHide: true })).stdout, port);
    if (pid === undefined) return `nothing listens on 127.0.0.1:${port}`;
    const row = parseTasklist(await tasklist(["/FI", `PID eq ${pid}`]))[0];
    if (row?.name.toLowerCase() !== "winvnc.exe") return `the program on 127.0.0.1:${port} is ${row?.name ?? "gone"}, not Pots' UltraVNC`;
    if (row.session !== session) return "Pots' VNC service shows another session than this one: someone else may be signed in at the computer";
    return undefined;
  },
  keys: (target) => openKeyPresser(target),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface LockOptions {
  readonly vnc: () => OwnVnc;
  readonly leases: () => ScreenLeases;
  readonly screen: string;
  readonly secretsDir?: string;
  readonly stateDir?: string;
  readonly system?: LockSystem;
  readonly print?: (message: string, data?: Record<string, unknown>) => void;
  readonly relockCheckMs?: number;
  readonly now?: () => number;
}

export type Unlock = { locked: false } | { locked: true; unlocked: boolean; note: string };

export class WindowsLock {
  readonly #options: LockOptions;
  readonly #system: LockSystem;
  #relockWatch: ReturnType<typeof setInterval> | undefined;
  #turn: Promise<unknown> = Promise.resolve();
  #owedWrittenAt = 0;
  #recoveringSince: number | undefined;
  #recoveryRetry: ReturnType<typeof setInterval> | undefined;

  constructor(options: LockOptions) {
    this.#options = options;
    this.#system = options.system ?? windowsLockSystem;
  }

  get #pinFile(): string {
    return join(this.#options.secretsDir ?? SECRETS_DIR, PIN_FILE);
  }

  get #triedFile(): string {
    return join(this.#options.stateDir ?? join(POTS_HOME, "vnc"), "pin-tried");
  }

  get #owedFile(): string {
    return join(this.#options.stateDir ?? join(POTS_HOME, "vnc"), "relock-owed");
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  async #writeOwed(): Promise<void> {
    const at = this.#now();
    const session = await this.#system.session();
    const file = this.#owedFile;
    mkdirSync(join(file, ".."), { recursive: true });
    const part = `${file}.${randomBytes(6).toString("hex")}.part`;
    try {
      writeFileSync(part, `${JSON.stringify({ session, at })}\n`);
      renameSync(part, file);
    } catch (error) {
      rmSync(part, { force: true });
      throw error;
    }
    this.#owedWrittenAt = at;
  }

  async #noteOwed(): Promise<void> {
    try {
      await this.#writeOwed();
    } catch (error) {
      this.#options.print?.("could not note that Pots owes a relock", { error: String(error) });
    }
  }

  #owedNoMore(): void {
    try {
      rmSync(this.#owedFile, { force: true });
    } catch (error) {
      this.#options.print?.("could not remove the note that Pots owes a relock", { error: String(error) });
    }
  }

  start(): Promise<void> {
    return this.#queue(async () => {
      this.#recoveringSince = this.#now();
      await this.#takeUp();
    });
  }

  async #takeUp(): Promise<void> {
    const drop = (why: string) => {
      this.#endRecovery();
      this.#owedNoMore();
      this.#options.print?.(`an earlier gateway's relock is not taken up: ${why}`);
    };
    const again = (error: unknown) => {
      if (this.#now() - this.#recoveringSince! > RELOCK_OWED_FRESH_MS) {
        this.#endRecovery();
        this.#options.print?.("could not take up an earlier gateway's relock", { error: String(error) });
        return;
      }
      this.#options.print?.("could not look at an earlier gateway's relock yet: Pots looks again", { error: String(error) });
      if (this.#recoveryRetry) return;
      this.#recoveryRetry = setInterval(() => void this.checkRelock(), this.#options.relockCheckMs ?? RELOCK_CHECK_MS);
      this.#recoveryRetry.unref();
    };
    let text: string;
    try {
      text = readFileSync(this.#owedFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return again(error);
      return this.#endRecovery();
    }
    let owed: { session?: unknown; at?: unknown };
    try {
      owed = JSON.parse(text);
    } catch {
      return drop("its note is not valid");
    }
    const age = this.#now() - Number(owed?.at);
    if (!(age >= 0 && age <= RELOCK_OWED_FRESH_MS)) return drop("it is too old");
    let locked: boolean;
    try {
      if (owed.session !== (await this.#system.session())) return drop("it is of another session");
      locked = await this.#system.locked();
    } catch (error) {
      return again(error);
    }
    if (locked) return drop("the screen is locked");
    this.#endRecovery();
    this.#options.print?.("an earlier gateway unlocked the screen: Pots locks it again once nobody holds it");
    await this.#noteOwed();
    this.#watchRelock();
  }

  #endRecovery(): void {
    this.#recoveringSince = undefined;
    clearInterval(this.#recoveryRetry);
    this.#recoveryRetry = undefined;
  }

  #triedPinStamp(): string | undefined {
    try {
      return readFileSync(this.#triedFile, "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }

  #queue<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#turn.then(work);
    this.#turn = turn.catch(() => {});
    return turn;
  }

  beforeScreen(held: () => boolean): Promise<Unlock> {
    return this.#queue(() => this.#beforeScreen(held));
  }

  async #beforeScreen(held: () => boolean): Promise<Unlock> {
    let locked: boolean;
    try {
      locked = await this.#system.locked();
    } catch {
      return { locked: false };
    }
    if (!locked) return { locked: false };
    this.#stopRelock();
    this.#endRecovery();
    this.#owedNoMore();
    const lockedNow = "Windows' screen is locked: its sign-in screen covers the desktop, so screenshots show it and your clicks and keys do not reach the apps.";
    const file = this.#pinFile;
    const stamp = fileStamp(file);
    if (stamp === undefined) {
      return {
        locked: true,
        unlocked: false,
        note: `${lockedNow} Pots unlocks it before your screen commands, and locks it again when you are done, once the person's Windows PIN is in ${file} (PIN=…), as pots page secret --file ${PIN_FILE} --keys PIN writes it. The desktop-page skill says more.`,
      };
    }
    if (stamp === this.#triedPinStamp()) {
      return { locked: true, unlocked: false, note: `${lockedNow} The PIN in ${file} did not unlock it before, so Pots does not type it again until the file changes: wrong PINs make Windows wait before it takes another.` };
    }
    let pin: string;
    try {
      pin = readSecrets(file, ["PIN"]).PIN!;
    } catch (error) {
      return { locked: true, unlocked: false, note: `${lockedNow} Pots could not read the PIN: ${error instanceof Error ? error.message : String(error)}.` };
    }
    const failed = (why: string): Unlock => ({ locked: true, unlocked: false, note: `${lockedNow} Pots did not unlock it: ${why}.` });
    let use: Awaited<ReturnType<OwnVnc["acquire"]>>;
    try {
      use = await this.#options.vnc().acquire({ lockScreen: true });
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
    try {
      const typed = await this.#type(use.target, pin, stamp, held);
      if (typed !== "unlocked") {
        if (typed !== "failed") return typed === "not locked" ? { locked: false } : failed(typed);
        this.#owedNoMore();
        this.#options.print?.("the PIN did not unlock the screen");
        return {
          locked: true,
          unlocked: false,
          note: `${lockedNow} Pots typed the PIN in ${file} on the sign-in screen, but it stayed locked. Pots does not type it again until the file changes: wrong PINs make Windows wait before it takes another. A desktop page link lets the person see the sign-in screen.`,
        };
      }
      this.#options.print?.("screen unlocked with the PIN");
      this.#watchRelock();
      return { locked: true, unlocked: true, note: "Windows' screen was locked; Pots unlocked it with the person's PIN, and locks it again once you and the other agents are done with the screen." };
    } catch (error) {
      if (existsSync(this.#owedFile)) this.#watchRelock();
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      use.release();
    }
  }

  async #type(target: VncTarget, pin: string, stamp: string, held: () => boolean): Promise<"unlocked" | "failed" | "not locked" | string> {
    const wrong = await this.#system.wrongServer(target.port);
    if (wrong) return wrong;
    if (!(await this.#system.locked())) return "not locked";
    const keys = await this.#system.keys(target);
    try {
      if (!(await this.#system.locked())) return "not locked";
      if (!held()) return NOT_HELD;
      await keys.press(KEYSYM.control);
      await this.#system.sleep(1_500);
      if (!(await this.#system.locked())) return "not locked";
      try {
        await this.#writeOwed();
      } catch (error) {
        return `Pots could not note the relock it would owe: ${error instanceof Error ? error.message : String(error)}`;
      }
      this.#markTried(stamp);
      const lost = (wholePinTyped: boolean) => {
        if (!wholePinTyped) this.#forgetTried();
        this.#owedNoMore();
        return NOT_HELD;
      };
      const emptyField = Array<number>(pin.length).fill(KEYSYM.backspace);
      for (const key of [...emptyField, ...[...pin].map((char) => char.codePointAt(0)!)]) {
        if (!held()) return lost(false);
        await keys.press(key);
      }
      await this.#system.sleep(1_500);
      if (!(await this.#system.locked())) return this.#unlocked();
      if (!held()) return lost(true);
      await keys.press(KEYSYM.enter);
      for (let wait = 0; wait < 5; wait++) {
        await this.#system.sleep(1_000);
        if (!(await this.#system.locked())) return this.#unlocked();
      }
      return "failed";
    } finally {
      keys.close();
    }
  }

  #markTried(stamp: string): void {
    try {
      mkdirSync(join(this.#triedFile, ".."), { recursive: true });
      writeFileSync(this.#triedFile, `${stamp}\n`);
    } catch (error) {
      this.#options.print?.("could not note the PIN as tried", { error: String(error) });
    }
  }

  #forgetTried(): void {
    try {
      rmSync(this.#triedFile, { force: true });
    } catch (error) {
      this.#options.print?.("could not remove the note of the PIN as tried", { error: String(error) });
    }
  }

  #unlocked(): "unlocked" {
    this.#forgetTried();
    return "unlocked";
  }

  #watchRelock(): void {
    this.#stopRelock();
    this.#relockWatch = setInterval(() => void this.checkRelock(), this.#options.relockCheckMs ?? RELOCK_CHECK_MS);
    this.#relockWatch.unref();
  }

  #stopRelock(): void {
    clearInterval(this.#relockWatch);
    this.#relockWatch = undefined;
  }

  checkRelock(): Promise<void> {
    return this.#queue(async () => {
      if (this.#recoveringSince !== undefined) await this.#takeUp();
      if (!this.#relockWatch) return;
      try {
        if (await this.#system.locked()) return this.#relocked();
        if (this.#now() - this.#owedWrittenAt >= RELOCK_OWED_REFRESH_MS) await this.#noteOwed();
        if (this.#options.leases().holder(this.#options.screen) !== undefined) return;
        await this.#system.lock();
        if (await this.#system.locked()) this.#relocked();
      } catch (error) {
        this.#options.print?.("could not lock the screen again", { error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  #relocked(): void {
    this.#stopRelock();
    this.#owedNoMore();
    this.#options.print?.("screen locked again");
  }

  stop(): Promise<void> {
    return this.#queue(async () => {
      this.#endRecovery();
      if (!this.#relockWatch) return;
      this.#stopRelock();
      try {
        let locked = await this.#system.locked();
        if (!locked) {
          await this.#system.lock();
          // LockWorkStation returns before the workstation is locked: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-lockworkstation#return-value
          for (let wait = 0; !locked && wait < 6; wait++) {
            await this.#system.sleep(500);
            locked = await this.#system.locked();
          }
        }
        if (locked) this.#owedNoMore();
        else this.#options.print?.("Windows did not show the lock yet: the next gateway locks the screen again");
      } catch (error) {
        this.#options.print?.("could not lock the screen again", { error: error instanceof Error ? error.message : String(error) });
      }
    });
  }
}
function fileStamp(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return undefined;
  }
}
