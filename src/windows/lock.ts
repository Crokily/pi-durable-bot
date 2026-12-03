import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ScreenLeases } from "../agent/screen.ts";
import { SECRETS_DIR } from "../core/home.ts";
import { readSecrets } from "../core/env-file.ts";
import { KEYSYM, openKeyPresser, type VncTarget } from "../pages/rfb.ts";
import type { OwnVnc } from "./ultravnc.ts";

// Windows' lock screen. When Windows locks, its sign-in screen covers the desktop: screenshots show it, and input
// does not reach the apps. With the person's PIN in the secrets folder, Pots unlocks it before a screen command, by
// typing the PIN through its own VNC service, which shows the sign-in screen, and locks it again once no agent and no
// person on a desktop page uses the screen. The PIN never leaves this process: not in a command line, a script or a log.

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
  /** Press keys through a VNC connection. */
  keys(target: VncTarget): Promise<{ press(keysym: number): Promise<void>; close(): void }>;
  sleep(ms: number): Promise<void>;
}

/** The session of this process, from tasklist's line for it: its fourth field. */
let ownSession: Promise<string | undefined> | undefined;
async function sessionOfThisProcess(): Promise<string | undefined> {
  const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH", "/FI", `PID eq ${process.pid}`], { windowsHide: true });
  return parseTasklist(stdout)[0]?.session;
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

/**
 * Windows itself: the session is locked while its sign-in program, LogonUI.exe, runs in it (which desktop takes input
 * says nothing then); rundll32's LockWorkStation locks it from a program of the person's session, with no rights.
 */
export const windowsLockSystem: LockSystem = {
  async locked() {
    ownSession ??= sessionOfThisProcess().catch(() => undefined);
    const session = await ownSession;
    const filters = ["/FI", "IMAGENAME eq LogonUI.exe", ...(session === undefined ? [] : ["/FI", `SESSION eq ${session}`])];
    const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH", ...filters], { windowsHide: true });
    return parseTasklist(stdout).some((row) => row.name.toLowerCase() === "logonui.exe");
  },
  async lock() {
    await execFileAsync("rundll32.exe", ["user32.dll,LockWorkStation"], { windowsHide: true });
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
  /** The PIN file as it was when its PIN did not unlock the screen: it is not typed again until the file changes. */
  #failed: string | undefined;
  /** Pots unlocked the screen and locks it again once nobody uses it. */
  #relock: ReturnType<typeof setInterval> | undefined;
  #turn: Promise<unknown> = Promise.resolve();

  constructor(options: LockOptions) {
    this.#options = options;
    this.#system = options.system ?? windowsLockSystem;
  }

  get #pinFile(): string {
    return join(this.#options.secretsDir ?? SECRETS_DIR, PIN_FILE);
  }

  /** Before a screen command: unlock the screen when it is locked and Pots can. One at a time. */
  beforeScreen(): Promise<Unlock> {
    const turn = this.#turn.then(() => this.#beforeScreen());
    this.#turn = turn.catch(() => {});
    return turn;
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
    if (stamp === this.#failed) {
      return { locked: true, unlocked: false, note: `${lockedNow} The PIN in ${file} did not unlock it before, so Pots does not type it again until the file changes: wrong PINs make Windows wait before it takes another.` };
    }
    let pin: string;
    try {
      pin = readSecrets(file, ["PIN"]).PIN!;
    } catch (error) {
      return { locked: true, unlocked: false, note: `${lockedNow} Pots could not read the PIN: ${error instanceof Error ? error.message : String(error)}.` };
    }
    let use: Awaited<ReturnType<OwnVnc["acquire"]>>;
    try {
      use = await this.#options.vnc().acquire({ lockScreen: true });
    } catch (error) {
      return { locked: true, unlocked: false, note: `${lockedNow} Pots did not unlock it: ${error instanceof Error ? error.message : String(error)}.` };
    }
    try {
      const unlocked = await this.#type(use.target, pin);
      if (!unlocked) {
        this.#failed = stamp;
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
      return { locked: true, unlocked: false, note: `${lockedNow} Pots did not unlock it: ${error instanceof Error ? error.message : String(error)}.` };
    } finally {
      use.release();
    }
  }

  /**
   * Type the PIN on the sign-in screen: a key first, which lifts the lock screen's picture and shows the PIN field,
   * then the PIN. A short PIN signs in by itself; Enter goes only when the screen is still locked a moment later, so
   * that it never reaches a window of the desktop.
   */
  async #type(target: VncTarget, pin: string): Promise<boolean> {
    const keys = await this.#system.keys(target);
    try {
      await keys.press(KEYSYM.control);
      await this.#system.sleep(1_500);
      for (const char of pin) await keys.press(char.codePointAt(0)!);
      await this.#system.sleep(1_500);
      if (!(await this.#system.locked())) return true;
      await keys.press(KEYSYM.enter);
      for (let wait = 0; wait < 5; wait++) {
        await this.#system.sleep(1_000);
        if (!(await this.#system.locked())) return true;
      }
      return false;
    } finally {
      keys.close();
    }
  }

  /** Lock the screen again once no agent and no person on a desktop page holds it. */
  #watchRelock(): void {
    this.#stopRelock();
    this.#relock = setInterval(() => void this.#checkRelock(), this.#options.relockCheckMs ?? RELOCK_CHECK_MS);
    this.#relock.unref();
  }

  #stopRelock(): void {
    clearInterval(this.#relock);
    this.#relock = undefined;
  }

  /** One look: the tests call it too. */
  async checkRelock(): Promise<void> {
    await this.#checkRelock();
  }

  async #checkRelock(): Promise<void> {
    if (!this.#relock) return;
    let held: boolean;
    try {
      held = this.#options.leases().holder(this.#options.screen) !== undefined;
    } catch {
      return;
    }
    if (held) return;
    this.#stopRelock();
    try {
      if (await this.#system.locked()) return;
      await this.#system.lock();
      this.#options.print?.("screen locked again");
    } catch (error) {
      this.#options.print?.("could not lock the screen again", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  stop(): void {
    this.#stopRelock();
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
