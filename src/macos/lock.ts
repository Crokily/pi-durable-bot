import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ScreenLeases } from "../agent/screen.ts";
import type { VncSetting } from "../bot/definition.ts";
import { writePrivateFile } from "../core/env-file.ts";
import { POTS_HOME, SECRETS_DIR } from "../core/home.ts";
import { vncPasswordPath } from "../pages/desktop.ts";
import { AppleLoginRefused, KEYSYM, type KeyPresser, openKeyPresser, readVncSecret } from "../pages/rfb.ts";

// A Mac that was locked when Screen Sharing connected locks again when it disconnects. So the lifetime of this
// connection, not a command to lock the Mac, is what Pots controls. A crash closes the connection too.

interface Session {
  uid: number;
  /** The audit session changes at login, not at lock or unlock. */
  login: number;
  locked: boolean;
}

interface MacSystem {
  session(): Promise<Session | undefined>;
  checkServer(port: number, clientPort: number): Promise<void>;
  sleep(ms: number): Promise<void>;
}

// Read the session at the display, not the first session on a Mac with fast user switching. Unlike /dev/console,
// IOConsoleUsers also tells us whether the screen is locked. No screen recording or control of an app is needed.
const MAC_SESSION = `
ObjC.import('IOKit');
const root = $.IORegistryGetRootEntry(0);
const users = ObjC.deepUnwrap($.IORegistryEntryCreateCFProperty(root, $('IOConsoleUsers'), null, 0));
$.IOObjectRelease(root);
const u = users.find(u => u.kCGSSessionOnConsoleKey && u.kCGSessionLoginDoneKey);
JSON.stringify(u ? { uid: u.kCGSSessionUserIDKey, login: u.kCGSSessionAuditIDKey, locked: u.CGSSessionScreenIsLocked === true } : null);`;

/** Check the accepted Apple Screen Sharing socket, not the listener: launchd listens on the service's behalf. */
export function isScreenSharing(service: string, sockets: string, port: number, clientPort: number): boolean {
  const pid = /^\s*pid = (\d+)\s*$/m.exec(service)?.[1];
  if (!pid) return false;
  return sockets.split("\n").some((line) => {
    const fields = line.trim().split(/\s+/);
    // netstat -anv: process:pid on recent macOS, pid on older versions.
    if (fields[0] !== "tcp4" || fields[3] !== `127.0.0.1.${port}` || fields[4] !== `127.0.0.1.${clientPort}` || fields[5] !== "ESTABLISHED") return false;
    const process = fields.find((field) => /:\d+$/.test(field));
    return process ? process.endsWith(`:${pid}`) : fields[10] === pid;
  });
}

const run = promisify(execFile);
const mac: MacSystem = {
  async session() {
    const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_SESSION], { timeout: 2_000 });
    return JSON.parse(stdout) ?? undefined;
  },
  async checkServer(port, clientPort) {
    const [service, sockets] = await Promise.all([
      run("/bin/launchctl", ["print", "system/com.apple.screensharing"], { timeout: 2_000 }),
      run("/usr/sbin/netstat", ["-anv", "-f", "inet", "-p", "tcp"], { timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }),
    ]);
    if (!isScreenSharing(service.stdout, sockets.stdout, port, clientPort)) throw new Error("not Screen Sharing");
  },
  sleep,
};

const LOCKED = "This Mac is locked. Your clicks and keys do not reach the apps.";
const SETUP = `${LOCKED} With the person's OK, Pots can use their Mac login to unlock it for screen commands. See the desktop-page skill.`;

/** One per gateway. The bot that took the screen supplies its current settings, never another bot's credentials. */
export class MacLock {
  readonly #system: MacSystem;
  readonly #leases: () => ScreenLeases;
  readonly #home: string;
  readonly #secrets: string;
  #turn: Promise<unknown> = Promise.resolve();
  #connection?: KeyPresser;
  #watch?: ReturnType<typeof setInterval>;
  #stopping = false;

  constructor(options: { system?: MacSystem; leases?: ScreenLeases; home?: string } = {}) {
    this.#system = options.system ?? mac;
    this.#leases = () => options.leases ?? ScreenLeases.shared();
    this.#home = options.home ?? POTS_HOME;
    this.#secrets = options.home ? join(options.home, "secrets") : SECRETS_DIR;
  }

  /** Even a single conversation can issue several screen commands at once. */
  beforeScreen(vnc: VncSetting | undefined, held: () => boolean): Promise<string | undefined> {
    const turn = this.#turn.then(() => this.#beforeScreen(vnc, () => !this.#stopping && held()));
    this.#turn = turn.catch(() => {});
    return turn;
  }

  async #beforeScreen(vnc: VncSetting | undefined, held: () => boolean): Promise<string | undefined> {
    if (!held()) return;
    const person = userInfo();
    const session = await this.#system.session().catch(() => undefined);
    if (!session || session.uid !== person.uid || !Number.isInteger(session.login)) {
      return vnc?.unlock ? "Pots could not confirm that this Mac is showing its user's session. It did not try to unlock the screen." : undefined;
    }
    // Someone may have locked it again while our connection was up. Start the next share with the screen locked.
    if (session.locked) this.#disconnect();
    if (!vnc?.unlock || !vnc.passwordFile) return session.locked ? SETUP : undefined;
    const file = vncPasswordPath(vnc.passwordFile, this.#secrets);
    // Remember a refusal across restarts without storing a password or its hash. Screen Sharing and the lock screen
    // are separate sign-ins. Seeing the screen unlocked clears a lock-screen attempt, not a refused account login.
    const tried = join(this.#home, "vnc", `mac-tried-${createHash("sha256").update(file).digest("hex").slice(0, 16)}`);
    const last = existsSync(tried) ? readFileSync(tried, "utf8") : undefined;
    if (!session.locked) {
      if (last?.startsWith("screen:")) rmSync(tried, { force: true });
      return;
    }
    const { ino, mtimeMs, size } = statSync(file);
    const stamp = `${ino}:${mtimeMs}:${size}`;
    const refused = `${LOCKED} Screen Sharing refused the Mac login in ${file}. Pots will not try it again until the file changes.`;
    if (last === `refused:${stamp}`) return refused;
    const failed = `${LOCKED} Screen Sharing accepted the login but Pots could not confirm that the screen unlocked. It will not type the password again until it sees the screen unlocked or the file changes.`;
    if (last === `screen:${stamp}`) return failed;
    const { user, password } = readVncSecret(file);
    if (user?.toLowerCase() !== person.username.toLowerCase()) return `${LOCKED} Unlocking needs VNC_USER to be the short name of the Mac account running Pots.`;
    if (/[\x00-\x1f\x7f]/.test(password.toString())) return `${LOCKED} Pots cannot type a password that contains control characters.`;
    if (password.length > 63 || Buffer.byteLength(user) > 63) return `${LOCKED} Apple Screen Sharing takes at most 63 bytes each for VNC_USER and VNC_PASSWORD.`;

    let keys: KeyPresser | undefined;
    let problem = `Check that Apple Screen Sharing is on and offers account sign-in on port ${vnc.port}.`;
    try {
      keys = await openKeyPresser({
        port: vnc.port, user, password,
        requireApple: async (clientPort) => {
          problem = `Pots could not verify that the service on port ${vnc.port} is Apple Screen Sharing. It did not send credentials.`;
          await this.#system.checkServer(vnc.port, clientPort);
          problem = "The connection to Apple Screen Sharing failed during sign-in.";
        },
      });
      problem = "Check that the same user is still at the display and Screen Sharing is connected.";
      const locked = async () => {
        const current = await this.#system.session();
        if (!current || current.uid !== person.uid || current.login !== session.login) throw new Error("the session changed");
        return current.locked;
      };
      // The connection can itself wake a Mac that has not yet started requiring a password. Keep it for the
      // whole lease either way: disconnecting even a share that needed no keys can lock the screen again.
      const keep = () => {
        this.#connection = keys;
        keys = undefined;
        this.#watch = setInterval(() => this.checkRelease(), 1_000);
        this.#watch.unref();
        return "This Mac was locked. It is now unlocked. Pots will disconnect from Screen Sharing when nobody holds the screen, so macOS can lock it again.";
      };
      // Give Screen Sharing time to attach input to the console, and wake the display if still locked.
      if ((await locked()) && held()) await keys.press(KEYSYM.control);
      await this.#system.sleep(2_000);
      if (!(await locked())) return keep();
      if (!held()) return;
      // Command-A: replace a password someone started, rather than appending ours to it.
      await keys.press(0x61, KEYSYM.super);
      if (!(await locked())) return keep();
      if (!held()) return;
      keys.type(password.toString());
      // Never send Return if the person unlocked in the meantime.
      if (!(await locked())) return keep();
      if (!held()) return;
      writePrivateFile(tried, `screen:${stamp}`);
      await keys.press(KEYSYM.enter);
      for (let i = 0; i < 20; i++) {
        await this.#system.sleep(250);
        if (await locked()) continue;
        rmSync(tried, { force: true });
        return keep();
      }
      return failed;
    } catch (error) {
      if (error instanceof AppleLoginRefused) {
        writePrivateFile(tried, `refused:${stamp}`);
        return refused;
      }
      // Never put a server's response in the command's output.
      return `Pots could not unlock this Mac. ${problem}`;
    } finally {
      keys?.close();
    }
  }

  /** A person on a desktop page keeps the screen in use too. */
  checkRelease(): void {
    if (!this.#connection) return;
    try {
      if (this.#leases().holder("macos")) return;
    } catch {
      // If we cannot tell, don't leave the screen unlocked.
    }
    this.#disconnect();
  }

  #disconnect(): void {
    clearInterval(this.#watch);
    this.#watch = undefined;
    this.#connection?.close();
    this.#connection = undefined;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#turn;
    this.#disconnect();
  }
}
