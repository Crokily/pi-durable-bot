import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScreenLeases } from "../src/agent/screen.ts";
import type { VncSetting } from "../src/bot/definition.ts";
import { writeSecrets } from "../src/core/env-file.ts";
import { isScreenSharing, MacLock } from "../src/macos/lock.ts";
import { KEYSYM } from "../src/pages/rfb.ts";
import { waitFor } from "./support/gateway.ts";
import { FakeVnc } from "./support/vnc.ts";

// The real RFB client and a server of the test's own. No connection to this computer's screen, even on a Mac.
const holder = { bot: "/bots/ada", name: "Ada", agent: "the main agent", conversation: "1" };
const user = userInfo().username.toUpperCase();
const password = "aB!7é好";
const login = { user, password, security: [30, 2, 1], version: "003.889" };

describe("Mac lock screen", () => {
  let home: string;
  let file: string;
  let server: FakeVnc;
  let leases: ScreenLeases;
  let vnc: VncSetting;
  let held: () => boolean;
  let lock: MacLock;
  const session = { uid: userInfo().uid, login: 42, locked: true };
  const system = {
    session: async () => ({ ...session }),
    checkServer: async (port: number, clientPort: number) => {
      expect(port).toBe(server.port);
      expect(clientPort).toBeGreaterThan(0);
    },
    sleep: async () => {
      if (server.connections.at(-1)?.keys.at(-1)?.keysym === KEYSYM.enter) session.locked = false;
    },
  };
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "pots-mac-"));
    file = join(home, "secrets", "apple.env");
    writeSecrets(file, { VNC_USER: user, VNC_PASSWORD: password });
    server = await FakeVnc.start(login);
    leases = new ScreenLeases(join(home, "screens.sqlite"));
    const taken = leases.take("macos", holder);
    if (!taken.ok) throw new Error("could not take the screen");
    held = taken.held;
    vnc = { port: server.port, passwordFile: "apple.env", unlock: true };
    session.locked = true;
    lock = new MacLock({ home, leases, system });
  });
  afterEach(async () => {
    await lock.stop();
    leases.close();
    await server.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("leaves an unlocked Mac alone and never treats a login for desktop links as consent to unlock", async () => {
    session.locked = false;
    expect(await lock.beforeScreen(vnc, held)).toBeUndefined();
    session.locked = true;
    for (const settings of [undefined, { port: server.port, passwordFile: "apple.env" }, { ...vnc, unlock: false }]) {
      expect(await lock.beforeScreen(settings, held)).toContain("person's OK");
    }
    writeSecrets(file, { VNC_USER: "another-" + user });
    expect(await lock.beforeScreen(vnc, held)).toContain("VNC_USER");
    expect(server.connections).toHaveLength(0);
  });

  it("only tries to unlock the Mac session of the user running Pots", async () => {
    lock = new MacLock({ home, leases, system: { ...system, session: async () => ({ ...session, uid: session.uid + 1 }) } });
    expect(await lock.beforeScreen(undefined, held)).toBeUndefined();
    expect(await lock.beforeScreen(vnc, held)).toContain("could not confirm");
    expect(server.connections).toHaveLength(0);
  });

  it("requires the Apple account sign-in, with no fallback, and checks the connected server before it gets credentials", async () => {
    for (const version of ["003.003", "003.008"]) {
      const other = await FakeVnc.start({ ...login, security: [2, 1], version });
      try {
        expect(await lock.beforeScreen({ ...vnc, port: other.port }, held)).toContain("could not unlock");
        expect(other.connections[0]).toMatchObject({ signedIn: false, keys: [] });
      } finally {
        await other.close();
      }
    }
    lock = new MacLock({ home, leases, system: { ...system, checkServer: async () => { throw new Error(password); } } });
    const note = await lock.beforeScreen(vnc, held);
    expect(note).toContain("could not verify");
    expect(note).not.toContain(password);
    expect(server.connections[0]).toMatchObject({ signedIn: false, keys: [] });
    lock = new MacLock({ home, leases, system });
    expect(await lock.beforeScreen(vnc, held)).toContain("now unlocked");
  });

  it("uses one shared connection for concurrent commands, until both the agent and a desktop page are done", async () => {
    const notes = await Promise.all([lock.beforeScreen(vnc, held), lock.beforeScreen(vnc, held)]);
    expect(notes[0]).toContain("now unlocked");
    expect(notes[0]).not.toContain(password);
    expect(notes[1]).toBeUndefined();
    expect(server.connections).toHaveLength(1);
    const connection = server.connections[0]!;
    expect(connection).toMatchObject({ shared: true, signedIn: true, type: 30 });
    const down = (keysym: number) => ({ down: true, keysym });
    const up = (keysym: number) => ({ down: false, keysym });
    const press = (keysym: number) => [down(keysym), up(keysym)];
    expect(connection.keys).toEqual([
      ...press(KEYSYM.control), down(KEYSYM.super), ...press(97), up(KEYSYM.super),
      ...press(97), down(KEYSYM.shift), ...press(66), up(KEYSYM.shift), ...press(33), ...press(55), ...press(233), ...press(0x0100597d), ...press(KEYSYM.enter),
    ]);
    lock.checkRelease();
    const page = leases.seize("macos", { ...holder, conversation: "desktop:D1" });
    leases.release(holder.bot, holder.conversation);
    lock.checkRelease();
    expect(server.open).toBe(1);
    page.done();
    leases.release(holder.bot);
    await waitFor(() => server.open === 0, { what: "Screen Sharing to disconnect" });
  });

  it("keeps the share even if signing in woke the Mac without a single key", async () => {
    lock = new MacLock({ home, leases, system: { ...system, session: async () => ({ ...session, locked: !server.connections[0]?.signedIn }) } });
    expect(await lock.beforeScreen(vnc, held)).toContain("now unlocked");
    expect(await lock.beforeScreen(vnc, held)).toBeUndefined();
    expect(server.open).toBe(1);
    expect(server.connections[0]?.keys).toEqual([]);
    leases.release(holder.bot);
    lock.checkRelease();
    await waitFor(() => server.open === 0);
  });

  it("checks the lock even with a connection up, and disconnects at shutdown with the lease still held", async () => {
    expect(await lock.beforeScreen(vnc, held)).toContain("now unlocked");
    session.locked = true;
    expect(await lock.beforeScreen(vnc, held)).toContain("now unlocked");
    expect(server.connections).toHaveLength(2);
    expect(server.open).toBe(1);
    await lock.stop();
    await waitFor(() => server.open === 0);
  });

  it.each(["a person unlocks", "a desktop page takes over", "the session changes"])("does not type if %s while Screen Sharing connects", async (what) => {
    let loginChanged = false;
    lock = new MacLock({ home, leases, system: { ...system,
      session: async () => ({ ...session, login: loginChanged ? 77 : session.login }),
      sleep: async () => {
        if (what === "a person unlocks") session.locked = false;
        else if (what === "a desktop page takes over") leases.seize("macos", { ...holder, conversation: "desktop:D1" });
        else loginChanged = true;
      },
    } });
    await lock.beforeScreen(vnc, held);
    if (what === "a person unlocks") await lock.stop();
    await waitFor(() => server.connections[0]?.closed === true);
    expect(server.connections[0]?.keys.map((k) => k.keysym)).toEqual([KEYSYM.control, KEYSYM.control]);
  });

  it.each([4, 5])("checks for a manual unlock again before typing the password and before Return (check %i)", async (unlockAt) => {
    let checks = 0;
    lock = new MacLock({ home, leases, system: { ...system, session: async () => ({ ...session, locked: ++checks < unlockAt }) } });
    await lock.beforeScreen(vnc, held);
    expect(await lock.beforeScreen(vnc, held)).toBeUndefined();
    await lock.stop();
    await waitFor(() => server.connections[0]?.closed === true);
    const keys = server.connections[0]?.keys.map((k) => k.keysym);
    expect(keys).toContain(KEYSYM.super);
    expect(keys?.includes(66)).toBe(unlockAt === 5);
    expect(keys).not.toContain(KEYSYM.enter);
  });

  it("does not keep submitting a password into the same lock screen if the keys did not work", async () => {
    lock = new MacLock({ home, leases, system: { ...system, sleep: async () => {} } });
    expect(await lock.beforeScreen(vnc, held)).toContain("could not confirm that the screen unlocked");
    await waitFor(() => server.open === 0);
    await lock.stop();
    lock = new MacLock({ home, leases, system });
    expect(await lock.beforeScreen(vnc, held)).toContain("could not confirm that the screen unlocked");
    expect(server.connections).toHaveLength(1);
    session.locked = false;
    await lock.beforeScreen(vnc, held);
    session.locked = true;
    await lock.beforeScreen(vnc, held);
    expect(server.connections).toHaveLength(2);
  });

  it("does not try a refused login again, even after a restart, until the secret file changes", async () => {
    writeSecrets(file, { VNC_PASSWORD: "wrong login" });
    const note = await lock.beforeScreen(vnc, held);
    expect(note).toContain("refused");
    expect(note).not.toContain("wrong login");
    const state = join(home, "vnc");
    for (const path of readdirSync(state)) expect(readFileSync(join(state, path), "utf8")).not.toContain("wrong login");
    await lock.stop();
    lock = new MacLock({ home, leases, system });
    session.locked = false;
    await lock.beforeScreen(vnc, held);
    session.locked = true;
    expect(await lock.beforeScreen(vnc, held)).toBe(note);
    expect(server.connections).toHaveLength(1);
    writeSecrets(file, { VNC_PASSWORD: password });
    expect(await lock.beforeScreen(vnc, held)).toContain("now unlocked");
  });
});

it("matches the accepted socket to the system Screen Sharing service, not another connection or the listener", () => {
  const service = "system/com.apple.screensharing = {\n  pid = 998\n}";
  const accepted = "tcp4 0 0 127.0.0.1.5900 127.0.0.1.50230 ESTABLISHED 12 12 131072 131072 screensharingd:998 00180";
  const listener = "tcp4 0 0 *.5900 *.* LISTEN 0 0 131072 131072 launchd:1 00180";
  expect(isScreenSharing(service, `${listener}\n${accepted}`, 5900, 50230)).toBe(true);
  expect(isScreenSharing(service, accepted.replace("screensharingd:", ""), 5900, 50230)).toBe(true);
  expect(isScreenSharing(service, accepted, 5900, 50231)).toBe(false);
  expect(isScreenSharing(service, accepted.replace(":998", ":999"), 5900, 50230)).toBe(false);
  expect(isScreenSharing(service, listener, 5900, 50230)).toBe(false);
});
