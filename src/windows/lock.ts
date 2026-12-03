import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const execFileAsync = promisify(execFile);

/** Windows' lock screen as Pots sees and drives it; tests give their own. */
export interface LockSystem {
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
export const windowsLockSystem: LockSystem = {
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
    const keys = await this.#system.keys(target);
    try {
      const wrong = await this.#system.wrongServer(target.port);
      if (wrong) return wrong;
      if (!(await this.#system.locked())) return "not locked";
      await keys.press(KEYSYM.control);
      await this.#system.sleep(1_500);
      if (!(await this.#system.locked())) return "not locked";
      // From the first digit on, the PIN counts as tried until the screen is seen unlocked, also across a restart.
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
    rmSync(this.#triedFile, { force: true });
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
   * meanwhile finds the screen locked and has it unlocked again. Pots keeps looking until it sees the screen locked.
   */
  checkRelock(): Promise<void> {
    return this.#queue(async () => {
      if (!this.#relock) return;
      try {
        if (this.#options.leases().holder(this.#options.screen) !== undefined) return;
        if (!(await this.#system.locked())) await this.#system.lock();
        if (await this.#system.locked()) {
          this.#stopRelock();
          this.#options.print?.("screen locked again");
        }
      } catch (error) {
        this.#options.print?.("could not lock the screen again", { error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /** The gateway stops: a screen Pots unlocked is locked now, since nothing would lock it later. */
  stop(): Promise<void> {
    return this.#queue(async () => {
      if (!this.#relock) return;
      this.#stopRelock();
      try {
        if (!(await this.#system.locked())) await this.#system.lock();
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
