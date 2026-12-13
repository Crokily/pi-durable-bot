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

// Windows' lock screen. When Windows locks, its sign-in screen covers the desktop: screenshots show it, and input
// does not reach the apps. With the person's PIN in the secrets folder, Pots unlocks it before a screen command, by
// typing the PIN through its own VNC service, which shows the sign-in screen, and locks it again once no agent and no
// person on a desktop page uses the screen. The PIN never leaves this process: not in a command line, a script or a log.
// It is typed only into the sign-in screen of this gateway's own session: the session must still be locked right before
// the first digit, and the VNC server Pots talks to must be Pots' own, showing this session.

/** The file with the person's PIN, in the secrets folder: PIN=…. */
export const PIN_FILE = "windows-pin.env";
/** How often Pots looks whether the screen it unlocked is still in use. */
const RELOCK_CHECK_MS = 5_000;
/** How often the note that Pots owes a relock gets a new time while Pots waits to lock. */
const RELOCK_NOTE_REFRESH_MS = 60_000;
/**
 * How old that note may be for a new gateway to lock the screen. Windows' task launcher starts the gateway again within
 * seconds, and the note is at most a minute old when the gateway ends, so a crash leaves it younger than this. An older
 * note means the gateway was down for minutes, and someone may have sat down at the computer meanwhile.
 */
const RELOCK_NOTE_FRESH_MS = 5 * 60_000;

const execFileAsync = promisify(execFile);

/** Windows' lock screen as Pots sees and drives it; tests give their own. */
export interface LockSystem {
  /** The session of this process. */
  session(): Promise<string>;
  /** Whether the sign-in screen covers the desktop of this process's session. */
  locked(): Promise<boolean>;
  /** Lock the session, as Windows key + L does. */
  lock(): Promise<void>;
  /** Why the VNC server on this port is not one to type a PIN into; undefined when it is Pots' own, showing this session. */
  wrongServer(port: number): Promise<string | undefined>;
  /** Press keys through a VNC connection. */
  keys(target: VncTarget): Promise<{ press(keysym: number): Promise<void>; close(): void }>;
  sleep(ms: number): Promise<void>;
}

/** The session of this process, from tasklist's line for it: its fourth field. Kept once known. */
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

/** The rows of tasklist /FO CSV /NH: name, process ID and session number. A line that is not a row, such as its "no tasks" note in any language, is left out. */
export function parseTasklist(text: string): { name: string; pid: number; session: string }[] {
  const rows: { name: string; pid: number; session: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]!);
    if (fields.length < 4 || !/^\d+$/.test(fields[1]!)) continue;
    rows.push({ name: fields[0]!, pid: Number(fields[1]), session: fields[3]! });
  }
  return rows;
}

/** The process that listens on 127.0.0.1:port, from netstat -ano's TCP lines; undefined when none does. */
export function listenerOf(netstat: string, port: number): number | undefined {
  for (const line of netstat.split(/\r?\n/)) {
    const match = /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$/.exec(line);
    if (match && Number(match[1]) === port) return Number(match[2]);
  }
  return undefined;
}

/**
 * Windows itself: the session is locked while its sign-in program, LogonUI.exe, runs in it (which desktop takes input
 * says nothing then); rundll32's LockWorkStation locks it from a program of the person's session, with no rights. The
 * VNC service starts its server in the session at the computer's screen, which is this one unless someone else signed
 * in there.
 */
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
  /** Who holds the screen now; nobody frees it for the lock. */
  readonly leases: () => ScreenLeases;
  readonly screen: string;
  readonly secretsDir?: string;
  /** Where Pots notes a PIN it typed, until it unlocked: a PIN that may have failed is not typed again after a restart. */
  readonly stateDir?: string;
  readonly system?: LockSystem;
  readonly print?: (message: string, data?: Record<string, unknown>) => void;
  readonly relockCheckMs?: number;
  readonly now?: () => number;
}

/** What Pots did about the lock before a screen command; a note for the agent, or nothing when the screen was not locked. */
export type Unlock = { locked: false } | { locked: true; unlocked: boolean; note: string };

/** Windows' lock screen for every bot of the gateway. */
export class WindowsLock {
  readonly #options: LockOptions;
  readonly #system: LockSystem;
  /** Pots unlocked the screen and locks it again once nobody uses it. */
  #relock: ReturnType<typeof setInterval> | undefined;
  /** Unlocks and the lock again, one at a time. */
  #turn: Promise<unknown> = Promise.resolve();
  /** When the note that Pots owes a relock last got its time. */
  #noted = 0;
  /** Since when an earlier gateway's note waits to be taken up, after a look at it failed for a reason that may pass. */
  #recovering: number | undefined;
  /** Looks again at that note. */
  #retry: ReturnType<typeof setInterval> | undefined;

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

  /** While Pots owes a relock, a note of it for the next gateway after a crash: this session and a time, no secret. */
  get #owedFile(): string {
    return join(this.#options.stateDir ?? join(POTS_HOME, "vnc"), "relock-owed");
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  /** Note that Pots owes a relock, written whole: a crash while it is written leaves the note as it was. */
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
    this.#noted = at;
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

  /**
   * The gateway's bots have started, with the screens that people held through desktop pages: a screen that an earlier
   * gateway of this session unlocked and had not locked again, minutes ago at most, is Pots' to lock again once nobody
   * holds it. An older note, one of another session, or a screen that is locked now, is dropped.
   */
  start(): Promise<void> {
    return this.#queue(async () => {
      this.#recovering = this.#now();
      await this.#takeUp();
    });
  }

  /** Look at an earlier gateway's note; when the look fails for a reason that may pass, look again at the next check. */
  async #takeUp(): Promise<void> {
    const drop = (why: string) => {
      this.#endRecovery();
      this.#owedNoMore();
      this.#options.print?.(`an earlier gateway's relock is not taken up: ${why}`);
    };
    const again = (error: unknown) => {
      if (this.#now() - this.#recovering! > RELOCK_NOTE_FRESH_MS) {
        this.#endRecovery();
        this.#options.print?.("could not take up an earlier gateway's relock", { error: String(error) });
        return;
      }
      this.#options.print?.("could not look at an earlier gateway's relock yet: Pots looks again", { error: String(error) });
      if (this.#retry) return;
      this.#retry = setInterval(() => void this.checkRelock(), this.#options.relockCheckMs ?? RELOCK_CHECK_MS);
      this.#retry.unref();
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
    if (!(age >= 0 && age <= RELOCK_NOTE_FRESH_MS)) return drop("it is too old");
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
    this.#recovering = undefined;
    clearInterval(this.#retry);
    this.#retry = undefined;
  }

  /** The PIN file as it was when Pots typed its PIN without seeing it unlock: not typed again until the file changes. */
  #tried(): string | undefined {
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

  /** Before a screen command: unlock the screen when it is locked and Pots can. */
  beforeScreen(): Promise<Unlock> {
    return this.#queue(() => this.#beforeScreen());
  }

  async #beforeScreen(): Promise<Unlock> {
    let locked: boolean;
    try {
      locked = await this.#system.locked();
    } catch {
      return { locked: false };
    }
    if (!locked) return { locked: false };
    // Locked by someone, or by Windows, after Pots unlocked it: it is no longer Pots' to lock again.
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
    if (stamp === this.#tried()) {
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
      const typed = await this.#type(use.target, pin, stamp);
      if (typed !== "unlocked") {
        if (typed !== "failed") return typed === "not locked" ? { locked: false } : failed(typed);
        // The screen stayed locked: Pots owes no relock.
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
      // Typed, or maybe typed, with no answer whether the screen unlocked: Pots keeps the relock it noted, and locks the
      // screen again once nobody holds it, unless it sees the screen locked first.
      if (existsSync(this.#owedFile)) this.#watchRelock();
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      use.release();
    }
  }

  /**
   * Type the PIN on the sign-in screen: a key first, which lifts the lock screen's picture and shows the PIN field,
   * then the PIN, once the server is known to be Pots' own for this session and the session is still locked. A short
   * PIN signs in by itself; Enter goes only when the screen is still locked a moment later, so that it never reaches a
   * window of the desktop. "not locked" when someone unlocked it meanwhile; another word says why it did not type.
   */
  async #type(target: VncTarget, pin: string, stamp: string): Promise<"unlocked" | "failed" | "not locked" | string> {
    // Pots' VNC password goes only to the server Pots knows is its own.
    const wrong = await this.#system.wrongServer(target.port);
    if (wrong) return wrong;
    if (!(await this.#system.locked())) return "not locked";
    const keys = await this.#system.keys(target);
    try {
      if (!(await this.#system.locked())) return "not locked";
      await keys.press(KEYSYM.control);
      await this.#system.sleep(1_500);
      if (!(await this.#system.locked())) return "not locked";
      // From the first digit on, the PIN counts as tried until the screen is seen unlocked, also across a restart; and
      // Pots owes a relock, also after a crash, since Windows may sign in at the last digit. No digit without that note.
      try {
        await this.#writeOwed();
      } catch (error) {
        return `Pots could not note the relock it would owe: ${error instanceof Error ? error.message : String(error)}`;
      }
      this.#markTried(stamp);
      for (const char of pin) await keys.press(char.codePointAt(0)!);
      await this.#system.sleep(1_500);
      if (!(await this.#system.locked())) return this.#unlocked();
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

  #unlocked(): "unlocked" {
    try {
      rmSync(this.#triedFile, { force: true });
    } catch (error) {
      this.#options.print?.("could not remove the note of the PIN as tried", { error: String(error) });
    }
    return "unlocked";
  }

  /** Lock the screen again once no agent and no person on a desktop page holds it. */
  #watchRelock(): void {
    this.#stopRelock();
    this.#relock = setInterval(() => void this.checkRelock(), this.#options.relockCheckMs ?? RELOCK_CHECK_MS);
    this.#relock.unref();
  }

  #stopRelock(): void {
    clearInterval(this.#relock);
    this.#relock = undefined;
  }

  /**
   * One look: lock again when nobody holds the screen, in turn with the unlocks, so that a screen command that starts
   * meanwhile finds the screen locked and has it unlocked again. Pots keeps looking until it sees the screen locked:
   * then, also when someone else locked it, the relock is done.
   */
  checkRelock(): Promise<void> {
    return this.#queue(async () => {
      if (this.#recovering !== undefined) await this.#takeUp();
      if (!this.#relock) return;
      try {
        if (await this.#system.locked()) return this.#relocked();
        if (this.#now() - this.#noted >= RELOCK_NOTE_REFRESH_MS) await this.#noteOwed();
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

  /** The gateway stops: a screen Pots unlocked is locked now, since nothing would lock it later. */
  stop(): Promise<void> {
    return this.#queue(async () => {
      // An earlier gateway's note not looked at yet stays for the next gateway.
      this.#endRecovery();
      if (!this.#relock) return;
      this.#stopRelock();
      try {
        let locked = await this.#system.locked();
        if (!locked) {
          await this.#system.lock();
          // Windows locks a moment after it is asked.
          for (let wait = 0; !locked && wait < 6; wait++) {
            await this.#system.sleep(500);
            locked = await this.#system.locked();
          }
        }
        // Left when the lock is not seen: the next gateway, started soon, tries again.
        if (locked) this.#owedNoMore();
        else this.#options.print?.("Windows did not show the lock yet: the next gateway locks the screen again");
      } catch (error) {
        this.#options.print?.("could not lock the screen again", { error: error instanceof Error ? error.message : String(error) });
      }
    });
  }
}
/** A file as it is now, to know whether it changed: its size and time; undefined when there is none. */
function fileStamp(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return undefined;
  }
}
