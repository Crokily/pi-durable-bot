import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { renderBusy, ScreenLeases } from "../src/agent/screen.ts";
import { readDefinition, type VncSetting } from "../src/bot/definition.ts";
import { BotDesktop, DESKTOP_UNOPENED_MS } from "../src/pages/desktop.ts";
import * as displays from "../src/pages/displays.ts";
import { desktopHeaders, isLongText, pickLang, renderDesktopEnded, renderDesktopPage, textHtml } from "../src/pages/desktop-page.ts";
import { renderSecretForm } from "../src/pages/secret-page.ts";
import { Reader, readDesktopLayout, readVncSecret, restoreDesktopLayout, type VncTarget } from "../src/pages/rfb.ts";
import type { OwnVnc } from "../src/windows/ultravnc.ts";
import { FakeVnc, SECURITY_ARD, SECURITY_NONE, SECURITY_TIGHT, SECURITY_VENCRYPT, SECURITY_VNC } from "./support/vnc.ts";
import { waitFor } from "./support/gateway.ts";
import { recordWakes } from "./support/wakes.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-desktop-"));
  dirs.push(dir);
  return dir;
};
const servers: FakeVnc[] = [];
const vnc = async (options: Parameters<typeof FakeVnc.start>[0] = {}) => {
  const server = await FakeVnc.start(options);
  servers.push(server);
  return server;
};
afterAll(async () => {
  for (const server of servers) await server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const target = (server: FakeVnc, password?: string): VncTarget => ({ port: server.port, password: password === undefined ? undefined : Buffer.from(password), passwordFile: "vnc.env" });

describe("signing in to a VNC server", () => {
  it("reads a password from VNC_PASSWORD lines, with VNC_USER when there is one, or from a password file as vncpasswd writes it", () => {
    const dir = temp();
    writeFileSync(join(dir, "vnc.env"), "OTHER=1\nVNC_PASSWORD=longer-than-eight\n");
    expect(readVncSecret(join(dir, "vnc.env"))).toEqual({ password: Buffer.from("longer-than-eight") });
    writeFileSync(join(dir, "mac.env"), "VNC_USER=Ana Lima\nVNC_PASSWORD=a long Mac password\n");
    expect(readVncSecret(join(dir, "mac.env"))).toEqual({ user: "Ana Lima", password: Buffer.from("a long Mac password") });
    writeFileSync(join(dir, "bom.env"), "\uFEFFVNC_USER=Ana Lima\nVNC_PASSWORD=a long Mac password\n");
    expect(readVncSecret(join(dir, "bom.env"))).toEqual({ user: "Ana Lima", password: Buffer.from("a long Mac password") });
    writeFileSync(join(dir, "empty-user.env"), "VNC_USER=\nVNC_PASSWORD=pw\n");
    expect(() => readVncSecret(join(dir, "empty-user.env"))).toThrow("missing VNC_USER");
    // TigerVNC 1.16's vncpasswd -f for "testpw12" twice: the password, then the view-only one (https://github.com/TigerVNC/tigervnc/blob/v1.16.0/unix/vncpasswd/vncpasswd.cxx#L80-L95).
    writeFileSync(join(dir, "passwd"), Buffer.from("f977efe6a9b36c4ef977efe6a9b36c4e", "hex"));
    expect(readVncSecret(join(dir, "passwd"))).toEqual({ password: Buffer.from("testpw12") });
    writeFileSync(join(dir, "bad"), "PASSWORD=x\n");
    expect(() => readVncSecret(join(dir, "bad"))).toThrow("neither KEY=value lines with VNC_PASSWORD nor a VNC password file");
    expect(() => readVncSecret(join(dir, "missing"))).toThrow("cannot read the VNC password file");
  });

  it("speaks RFB 3.3, 3.7, 3.8 and Apple's 3.889, with VncAuth or None", async () => {
    for (const version of ["003.003", "003.007", "003.008", "003.889"]) {
      const server = await vnc({ version, password: "secret", width: 1024, height: 768 });
      expect(await readDesktopLayout(target(server, "secret"))).toEqual({ width: 1024, height: 768 });
      expect(server.connections.at(-1)).toMatchObject({ signedIn: true, shared: true });
    }
    for (const version of ["003.007", "003.008"]) {
      const server = await vnc({ version, security: [SECURITY_VNC, SECURITY_NONE] });
      expect(await readDesktopLayout(target(server))).toEqual({ width: 1280, height: 800 });
    }
  });

  it("signs in as the user with Apple Remote Desktop's sign-in (30) when it has a user name and the server offers it", async () => {
    const mac = { user: "Ana Lima", password: "a long Mac password" };
    const withUser = (server: FakeVnc, user: string, password: string): VncTarget => ({ port: server.port, user, password: Buffer.from(password), passwordFile: "vnc.env", requireApple: async () => {} });
    const server = await vnc({ version: "003.889", security: [SECURITY_ARD, 33, 36, SECURITY_VNC, 35], ...mac, width: 1512, height: 982 });
    expect(await readDesktopLayout(withUser(server, mac.user, mac.password))).toEqual({ width: 1512, height: 982 });
    expect(server.connections.at(-1)).toMatchObject({ type: SECURITY_ARD, signedIn: true, shared: true });
    const open = await vnc({ security: [SECURITY_NONE, SECURITY_ARD], ...mac });
    await readDesktopLayout(withUser(open, mac.user, mac.password));
    expect(open.connections.at(-1)?.type).toBe(SECURITY_ARD);
    await expect(readDesktopLayout(withUser(server, mac.user, "a wrong password"))).rejects.toThrow(
      `the VNC server at 127.0.0.1:${server.port}: it refused the user name and password in vnc.env: Authentication failed`,
    );
    await expect(readDesktopLayout(withUser(server, "someone else", mac.password))).rejects.toThrow("it refused the user name and password in vnc.env");
    expect(server.connections.at(-1)?.signedIn).toBe(false);
    const vncOnly = await vnc({ security: [SECURITY_ARD, SECURITY_VNC], ...mac, password: "a long M" });
    await readDesktopLayout(target(vncOnly, "a long Mac password"));
    expect(vncOnly.connections.at(-1)).toMatchObject({ type: SECURITY_VNC, signedIn: true });
    const tiger = await vnc({ password: "secret" });
    await readDesktopLayout({ port: tiger.port, user: mac.user, password: Buffer.from("secret"), passwordFile: "vnc.env" });
    expect(tiger.connections.at(-1)).toMatchObject({ type: SECURITY_VNC, signedIn: true });
    const only = await vnc({ security: [SECURITY_ARD], ...mac });
    await expect(readDesktopLayout(target(only, mac.password))).rejects.toThrow("it asks for a user name and password (Apple Remote Desktop, 30), and vnc.env has no VNC_USER");
    await expect(readDesktopLayout(withUser(only, "x".repeat(64), mac.password))).rejects.toThrow("the user name in VNC_USER is 64 bytes");
  });

  it("signs in with the 4096-bit group and generator 5 of recent macOS without holding the event loop", async () => {
    const mac = { user: "Ana Lima", password: "a long Mac password" };
    const server = await vnc({ version: "003.889", security: [SECURITY_ARD, SECURITY_VNC], ...mac, dhGroup: "modp16-g5" });
    let last = performance.now();
    let longest = 0;
    const beat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    try {
      const started = performance.now();
      await readDesktopLayout({ port: server.port, user: mac.user, password: Buffer.from(mac.password), passwordFile: "vnc.env", requireApple: async () => {} });
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      clearInterval(beat);
    }
    expect(server.connections.at(-1)).toMatchObject({ type: SECURITY_ARD, signedIn: true });
    expect(longest).toBeLessThan(250);
  });

  it("says what is wrong, in words for the bot", async () => {
    const server = await vnc({ password: "secret" });
    await expect(readDesktopLayout(target(server, "wrong"))).rejects.toThrow(`the VNC server at 127.0.0.1:${server.port}: it refused the password in vnc.env: Authentication failed`);
    await expect(readDesktopLayout(target(server))).rejects.toThrow(`it asks for a password, and bot.json's "vnc" has no "passwordFile"`);
    const tls = await vnc({ security: [SECURITY_VENCRYPT, SECURITY_TIGHT] });
    await expect(readDesktopLayout(target(tls))).rejects.toThrow("it offers only these ways to sign in: 19 (VeNCrypt), 16 (Tight). Pots signs in with None (1), VncAuth (2)");
    const closed = await vnc({ security: [] });
    await expect(readDesktopLayout(target(closed))).rejects.toThrow("it refused the connection: no way in");
    const port = server.port;
    await server.close();
    await expect(readDesktopLayout({ port, password: undefined })).rejects.toThrow(`no VNC server listens at 127.0.0.1:${port} (the port of "vnc" in bot.json)`);
  });

  it("reads the screen layout of a desktop that can change size, and sets it back", async () => {
    const server = await vnc({ password: "pw", resizable: true });
    const layout = await readDesktopLayout(target(server, "pw"));
    expect(layout).toEqual({ width: 1280, height: 800, screens: expect.any(String) });
    expect(await restoreDesktopLayout(target(server, "pw"), layout)).toBe("same");
    server.width = 500;
    server.height = 900;
    expect(await restoreDesktopLayout(target(server, "pw"), layout)).toBe("set");
    expect([server.width, server.height]).toEqual([1280, 800]);
    expect(server.connections.at(-1)!.resizes).toEqual([{ width: 1280, height: 800 }]);
    const fixed = await vnc({ password: "pw" });
    const plain = await readDesktopLayout(target(fixed, "pw"));
    expect(plain).toEqual({ width: 1280, height: 800 });
    expect(await restoreDesktopLayout(target(fixed, "pw"), plain)).toBe("same");
  });

  it("asks for the whole framebuffer, also where (0,0) is on no display and a request for it gets no answer", async () => {
    const displays = [
      { x: 0, y: 563, width: 2560, height: 1440 },
      { x: 2560, y: 0, width: 2560, height: 1440 },
    ];
    const server = await vnc({ password: "pw", resizable: true, width: 5120, height: 2003, displays });
    const layout = await readDesktopLayout(target(server, "pw"), 5_000);
    expect(layout).toEqual({ width: 5120, height: 2003, screens: expect.any(String) });
    expect(server.connections.at(-1)!.requests[0]).toEqual({ incremental: false, x: 0, y: 0, width: 5120, height: 2003 });
    expect(await restoreDesktopLayout(target(server, "pw"), layout, 5_000)).toBe("same");
    const fixed = await vnc({ password: "pw", width: 5120, height: 2003, displays });
    expect(await readDesktopLayout(target(fixed, "pw"), 5_000)).toEqual({ width: 5120, height: 2003 });
  });

  it("lets the pixels of a large framebuffer go as they come, without holding them whole", async () => {
    const server = await vnc({ password: "pw", width: 5120, height: 2003, displays: [{ x: 0, y: 0, width: 5120, height: 2003 }] });
    const read = vi.spyOn(Reader.prototype, "read");
    try {
      expect(await readDesktopLayout(target(server, "pw"), 5_000)).toEqual({ width: 5120, height: 2003 });
      expect(Math.max(...read.mock.calls.map(([n]) => n))).toBeLessThan(1024);
    } finally {
      read.mockRestore();
    }
    const reader = new Reader();
    const skipped = reader.skip(10);
    reader.push(Buffer.alloc(4, 1));
    expect(reader.take()).toHaveLength(0);
    reader.push(Buffer.alloc(4, 2));
    reader.push(Buffer.from([3, 3, 9, 8]));
    await skipped;
    expect(reader.take()).toEqual(Buffer.from([9, 8]));
  });

  it("reads a desktop too wide for a server that closes the connection on a raw row over 30,000 bytes, as x11vnc does", async () => {
    const server = await vnc({ password: "pw", resizable: true, width: 7680, height: 2160, displays: [{ x: 0, y: 0, width: 7680, height: 2160 }], rawRowLimit: 30_000 });
    const layout = await readDesktopLayout(target(server, "pw"), 5_000);
    expect(layout).toEqual({ width: 7680, height: 2160, screens: expect.any(String) });
    expect(server.connections.at(-1)!.bytesPerPixel).toBe(2);
    expect(await restoreDesktopLayout(target(server, "pw"), layout, 5_000)).toBe("same");
  });
});

describe("the displays of a desktop page", () => {
  it("maps the Mac's points to the pixels of Screen Sharing, including negative origins and different scales", () => {
    const screens = [
      { x: 0, y: 0, width: 2560, height: 1440, scale: 1 },
      { x: -1280, y: 339, width: 1280, height: 832, scale: 2 },
    ];
    expect(displays.macDisplays({ width: 5120, height: 2003 }, screens)).toEqual([
      { x: 0, y: 339, width: 2560, height: 1664 },
      { x: 2560, y: 0, width: 2560, height: 1440 },
    ]);
    expect(displays.macDisplays({ width: 5120, height: 2002 }, screens)).toBeUndefined();
    const above = { x: 10, y: -832, width: 1280, height: 832, scale: 2 };
    expect(displays.macDisplays({ width: 2560 + 10, height: 3104 }, [above, screens[0]!])).toEqual([
      { x: 0, y: 1664, width: 2560, height: 1440 },
      { x: 10, y: 0, width: 2560, height: 1664 },
    ]);
    expect(displays.macDisplays({ width: 5120, height: 1664 }, [above, { ...above, x: 1290 }])).toEqual([
      { x: 0, y: 0, width: 2560, height: 1664 },
      { x: 2560, y: 0, width: 2560, height: 1664 },
    ]);
  });

  it("omits single, partial, empty, overlapping and out-of-bounds screens", async () => {
    const screen = (x: number, width: number) => {
      const bytes = Buffer.alloc(16);
      bytes.writeUInt16BE(x, 4);
      bytes.writeUInt16BE(width, 8);
      bytes.writeUInt16BE(80, 10);
      return bytes;
    };
    for (const parts of [[screen(0, 100)], [screen(0, 50), Buffer.alloc(15)], [screen(0, 100), screen(100, 0)], [screen(0, 51), screen(50, 50)], [screen(0, 50), screen(50, 51)]]) {
      expect(await displays.desktopDisplays({ width: 100, height: 80, screens: Buffer.concat(parts).toString("base64") })).toBeUndefined();
    }
  });
});

interface Fixture {
  dir: string;
  sql: Database;
  desktop: BotDesktop;
  leases: ScreenLeases;
  woke: { note: string; requestId: string }[];
  now: number;
  vnc: VncSetting | undefined;
  failWakes: number;
}

async function fixture(
  server: FakeVnc | undefined,
  options: { screen?: string; leases?: ScreenLeases; dir?: string; own?: OwnVnc; checkScreenSharing?: (port: number, clientPort: number) => Promise<void> } = {},
): Promise<Fixture> {
  const dir = options.dir ?? temp();
  const secrets = join(dir, "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "vnc.env"), "VNC_PASSWORD=pw\n");
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const leases = options.leases ?? new ScreenLeases(join(temp(), "leases.sqlite"));
  const state = { now: Date.now(), vnc: server ? ({ port: server.port, passwordFile: "vnc.env" } as VncSetting | undefined) : undefined, failWakes: 0 };
  const woke: Fixture["woke"] = [];
  const desktop = await BotDesktop.open({
    sql,
    dir,
    name: () => "Coworker",
    vnc: () => state.vnc,
    secretsDir: secrets,
    screen: () => ({ key: options.screen ?? "x11:local:91", label: "DISPLAY=:91", env: {} }),
    leases: () => leases,
    ...(options.own ? { ownVnc: () => options.own } : {}),
    ...(options.checkScreenSharing ? { checkScreenSharing: options.checkScreenSharing } : {}),
    wakes: recordWakes(woke, state),
    print: () => {},
    clock: () => state.now,
  });
  return Object.defineProperties({ dir, sql, desktop, leases, woke } as Omit<Fixture, "now" | "vnc" | "failWakes">, {
    now: { get: () => state.now, set: (value: number) => (state.now = value) },
    vnc: { get: () => state.vnc, set: (value: VncSetting | undefined) => (state.vnc = value) },
    failWakes: { get: () => state.failWakes, set: (value: number) => (state.failWakes = value) },
  }) as Fixture;
}

describe("desktop links", () => {
  let server: FakeVnc;
  let f: Fixture;
  beforeEach(async () => {
    server = await vnc({ password: "pw", resizable: true });
    f = await fixture(server);
  });
  afterEach(async () => {
    await f.desktop.stop();
    await f.sql.close();
    // Windows does not delete a file that another handle has open (https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilew).
    f.leases.close();
  });

  it("need a VNC server that answers before a link is made", async () => {
    f.vnc = undefined;
    await expect(f.desktop.create({ text: "Sign in" })).rejects.toThrow('bot.json has no "vnc"');
    f.vnc = { port: server.port };
    await expect(f.desktop.create({ text: "Sign in" })).rejects.toThrow('it asks for a password, and bot.json\'s "vnc" has no "passwordFile"');
    f.vnc = { port: server.port, passwordFile: "vnc.env" };
    await expect(f.desktop.create({ text: "  " })).rejects.toThrow("--text is required");
    await expect(f.desktop.create({ text: "x", input: "pin" })).rejects.toThrow('bad --input "pin": password, code or text');
    await expect(f.desktop.create({ text: "x", area: "1,2,3" })).rejects.toThrow("in pixels from the top left of the whole desktop");
    await expect(f.desktop.create({ text: "x", area: ",10,12,16" })).rejects.toThrow("bad --area");
    await expect(f.desktop.create({ text: "x", area: "1200,773,81,26" })).rejects.toThrow("outside the 1280×800 desktop");
    await expect(f.desktop.create({ text: "x", area: "1200,775,80,26" })).rejects.toThrow("outside the 1280×800 desktop");
    await expect(f.desktop.create({ text: "x", minutes: 61 })).rejects.toThrow("bad --minutes: a whole number from 1 to 60");
    const link = await f.desktop.create({ text: "Sign in", input: "password", area: "440,300,400,260", minutes: 5, person: "slack:@U1" });
    expect(link).toEqual({ id: "D1", token: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/), expiresAt: f.now + DESKTOP_UNOPENED_MS, desktop: { width: 1280, height: 800 } });
    expect(await f.desktop.view(link.token)).toMatchObject({ id: "D1", state: "open", input: "password", area: [440, 300, 400, 260], minutes: 5, resizable: true, size: { width: 1280, height: 800 }, mine: false });
  });

  it("sign in as the VNC_USER of bot.json's password file where the server asks for a user", async () => {
    const mac = await vnc({ version: "003.889", security: [SECURITY_ARD], user: "Ana Lima", password: "a long Mac password" });
    const asked: [number, number][] = [];
    const g = await fixture(mac, { checkScreenSharing: async (port, clientPort) => void asked.push([port, clientPort]) });
    try {
      writeFileSync(join(g.dir, "secrets", "mac.env"), "VNC_USER=Ana Lima\nVNC_PASSWORD=a long Mac password\n");
      g.vnc = { port: mac.port, passwordFile: "mac.env" };
      const link = await g.desktop.create({ text: "Sign in" });
      expect(await g.desktop.view(link.token)).toMatchObject({ state: "open", size: { width: 1280, height: 800 } });
      expect(mac.connections.length).toBeGreaterThan(0);
      expect(mac.connections.every((connection) => connection.type === 30 && connection.signedIn)).toBe(true);
      expect(asked).toEqual(mac.connections.map((connection) => [mac.port, connection.clientPort]));
    } finally {
      await g.desktop.stop();
      await g.sql.close();
      g.leases.close();
    }
  });

  it("send the Mac login in bot.json's password file only to a VNC server that the Mac shows is its Screen Sharing", async () => {
    const mac = await vnc({ version: "003.889", security: [SECURITY_ARD, SECURITY_VNC], user: "Ana Lima", password: "a long Mac password" });
    const login = "VNC_USER=Ana Lima\nVNC_PASSWORD=a long Mac password\n";
    writeFileSync(join(f.dir, "secrets", "mac.env"), login);
    f.vnc = { port: mac.port, passwordFile: "mac.env" };
    const unchecked = await f.desktop.create({ text: "Sign in" }).then(
      () => "made",
      (error: Error) => error.message,
    );
    expect(mac.connections.map((connection) => connection.login)).toEqual([undefined]);
    expect(unchecked).toContain("Pots sends the ones in");
    expect(unchecked).toContain("only to Apple Screen Sharing");

    const asked: [number, number][] = [];
    const g = await fixture(mac, {
      checkScreenSharing: async (port, clientPort) => {
        asked.push([port, clientPort]);
        throw new Error('Could not find service "com.apple.screensharing" in domain for system');
      },
    });
    try {
      writeFileSync(join(g.dir, "secrets", "mac.env"), login);
      g.vnc = { port: mac.port, passwordFile: "mac.env" };
      const refused = g.desktop.create({ text: "Sign in" });
      await expect(refused).rejects.toThrow("Pots could not verify that it is Apple Screen Sharing, so it did not send the user name and password in");
      await expect(refused).rejects.toThrow('Could not find service "com.apple.screensharing" in domain for system');
      expect(asked).toEqual([[mac.port, mac.connections.at(-1)!.clientPort]]);
      expect(mac.connections.map((connection) => connection.login)).toEqual([undefined, undefined]);
      expect(mac.connections.some((connection) => connection.signedIn)).toBe(false);
    } finally {
      await g.desktop.stop();
      await g.sql.close();
      g.leases.close();
    }
  });

  it("use Pots' own VNC server where bot.json has none, as on Windows, and keep it running while a link is started", async () => {
    const uses = { acquired: 0, released: 0 };
    const own: OwnVnc = {
      acquire: async () => {
        uses.acquired++;
        return { target: { port: server.port, password: Buffer.from("pw") }, mode: "service", release: () => uses.released++ };
      },
    };
    const g = await fixture(undefined, { own });
    try {
      const link = await g.desktop.create({ text: "Sign in" });
      expect(await g.desktop.view(link.token)).toMatchObject({ state: "open", size: { width: 1280, height: 800 } });
      expect(uses.acquired).toBeGreaterThan(0);
      expect(uses.released).toBe(uses.acquired);
      const started = await g.desktop.start(link.token, undefined);
      if (!started.ok) throw new Error(started.error);
      await waitFor(() => uses.acquired - uses.released === 1);
      expect(await g.desktop.end(link.token, started.secret, "done", "")).toEqual({ ok: true, restored: false });
      await waitFor(() => uses.acquired === uses.released);
    } finally {
      await g.desktop.stop();
      await g.sql.close();
      g.leases.close();
    }
  });

  it("bind to the first browser that presses Start, which holds the screen until the link ends", async () => {
    const link = await f.desktop.create({ text: "Sign in" });
    expect((await f.desktop.view(link.token))?.state).toBe("open");
    expect(f.leases.holder("x11:local:91")).toBeUndefined();
    const first = await f.desktop.start(link.token, undefined);
    if (!first.ok) throw new Error(first.error);
    expect(first.view).toMatchObject({ state: "started", mine: true, expiresAt: f.now + 15 * 60_000 });
    expect(await f.desktop.start(link.token, "another browser")).toMatchObject({ ok: false, status: 409, code: "elsewhere" });
    expect(await f.desktop.start(link.token, first.secret)).toMatchObject({ ok: true, secret: first.secret });
    const lease = f.leases.holder("x11:local:91")!;
    expect(lease).toMatchObject({ bot: f.dir, conversation: "desktop:D1", agent: "a person, through desktop page link D1" });
    const busy = renderBusy({ key: "x11:local:91", label: "DISPLAY=:91", env: {} }, lease, f.leases.idleMs, f.dir);
    expect(busy).toContain("Not run: DISPLAY=:91 is in use by a person, through your desktop page link D1, since");
    expect(busy).toContain("pots page unlink D1 ends it now.");
    expect(f.leases.take("x11:local:91", { bot: f.dir, name: "Coworker", agent: "the main agent", conversation: "0" }).ok).toBe(false);
    const second = await f.desktop.create({ text: "Another step" });
    expect(await f.desktop.start(second.token, undefined)).toMatchObject({ ok: false, status: 409, code: "busy" });
    expect(await f.desktop.end(link.token, "another browser", "done", "")).toMatchObject({ ok: false, status: 403 });
    expect(await f.desktop.end(link.token, first.secret, "done", "  the code went\nto my email  ")).toEqual({ ok: true, restored: false });
    expect(await f.desktop.end(link.token, first.secret, "done", "")).toMatchObject({ ok: false, status: 410 });
    expect(f.leases.holder("x11:local:91")).toBeUndefined();
    expect(f.leases.take("x11:local:91", { bot: f.dir, name: "Coworker", agent: "the main agent", conversation: "0" }).ok).toBe(true);
    expect(f.woke).toEqual([
      {
        note: 'desktop page: someone handed your desktop back on link D1 (made for anyone) and pressed Done: the step is done, they say. Their note: "the code went\\nto my email". The screen is yours again.',
        requestId: "desktop:D1",
      },
    ]);
  });

  it("reports display offsets before a link, rejects a mark in a gap and accepts it at the edge", async () => {
    const displays = [{ x: 0, y: 20, width: 100, height: 80 }, { x: 100, y: 0, width: 60, height: 90 }];
    const other = await vnc({ password: "pw", resizable: true, width: 160, height: 100, displays });
    f.vnc = { port: other.port, passwordFile: "vnc.env" };
    const geometry = { desktop: { width: 160, height: 100 }, displays };
    expect(await f.desktop.layout()).toEqual(geometry);
    await expect(f.desktop.create({ text: "Sign in", area: "20,0,80,20" })).rejects.toThrow("outside the 160×100 desktop");
    expect(await f.desktop.create({ text: "Sign in", area: "100,0,60,90" })).toMatchObject({ id: "D1", ...geometry });
  });

  it("refreshes the layout for the browser that started the link, once even if the lookup found none", async () => {
    const lookup = vi.spyOn(displays, "desktopDisplays").mockResolvedValue(undefined);
    try {
      const link = await f.desktop.create({ text: "Sign in" });
      lookup.mockClear();
      await f.desktop.view(link.token, "another browser");
      expect(lookup).not.toHaveBeenCalled();
      const start = await f.desktop.start(link.token, undefined);
      if (!start.ok) throw new Error(start.error);
      await f.desktop.view(link.token, "another browser");
      await f.desktop.view(link.token, start.secret);
      await f.desktop.start(link.token, start.secret);
      expect(lookup).toHaveBeenCalledTimes(1);
      await f.desktop.end(link.token, start.secret, "done", "");
      expect((await f.desktop.view(link.token, start.secret))?.displays).toBeUndefined();
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      lookup.mockRestore();
    }
  });

  it("let only one of two links that are started at the same moment have the screen", async () => {
    const first = await f.desktop.create({ text: "One" });
    const second = await f.desktop.create({ text: "Two" });
    const results = await Promise.all([f.desktop.start(first.token, undefined), f.desktop.start(second.token, undefined)]);
    expect(results.map((result) => (result.ok ? "ok" : result.code)).sort()).toEqual(["busy", "ok"]);
    const winner = results[0]!.ok ? "D1" : "D2";
    expect(f.leases.holder("x11:local:91")).toMatchObject({ conversation: `desktop:${winner}` });
  });

  it("set the desktop's size back when they hand it back, or the link ends otherwise", async () => {
    const link = await f.desktop.create({ text: "Sign in", person: "test:@bob" });
    const started = await f.desktop.start(link.token, undefined);
    if (!started.ok) throw new Error(started.error);
    server.width = 500;
    server.height = 1082;
    expect(await f.desktop.end(link.token, started.secret, "cannot", "")).toEqual({ ok: true, restored: true });
    expect([server.width, server.height]).toEqual([1280, 800]);
    expect(f.woke.at(-1)).toEqual({
      note: 'desktop page: someone handed your desktop back on link D1 (made for test:@bob) without doing the step: they pressed "I can\'t do it". They left no note. The screen is yours again. Its size is back to 1280×800, as at Start.',
      requestId: "desktop:D1",
    });

    const other = await f.desktop.create({ text: "Again" });
    expect((await f.desktop.start(other.token, undefined)).ok).toBe(true);
    server.width = 600;
    expect(await f.desktop.revoke("D2")).toBe("D2");
    expect(server.width).toBe(1280);
    expect(await f.desktop.view(other.token)).toMatchObject({ state: "revoked" });
    expect(f.woke).toHaveLength(1);
    expect(await f.desktop.revoke("D2")).toBeUndefined();
    expect(await f.desktop.revoke("D9")).toBeUndefined();
  });

  it("end an hour after they were made unopened, and their minutes after Start, with a wake each", async () => {
    const unopened = await f.desktop.create({ text: "Nobody comes" });
    f.now += DESKTOP_UNOPENED_MS - 1;
    await f.desktop.checkExpiry();
    expect((await f.desktop.view(unopened.token))?.state).toBe("open");
    f.now += 1;
    expect((await f.desktop.view(unopened.token))?.state).toBe("expired");
    await f.desktop.checkExpiry();
    expect(await f.desktop.start(unopened.token, undefined)).toMatchObject({ ok: false, status: 410, code: "expired" });
    expect(f.woke).toEqual([{ note: expect.stringMatching(/^desktop page: link D1 \(made for anyone\) expired at .+: nobody pressed Start within an hour\.$/), requestId: "desktop:D1" }]);

    const started = await f.desktop.create({ text: "Comes, then leaves", minutes: 5 });
    const start = await f.desktop.start(started.token, undefined);
    if (!start.ok) throw new Error(start.error);
    server.height = 900;
    f.now += 5 * 60_000;
    await f.desktop.checkExpiry();
    expect(await f.desktop.end(started.token, start.secret, "done", "")).toMatchObject({ ok: false, status: 410 });
    expect(server.height).toBe(800);
    expect(f.leases.holder("x11:local:91")).toBeUndefined();
    expect(f.woke.at(-1)).toEqual({
      note: expect.stringMatching(/^desktop page: link D2 \(made for anyone\) ended at .+, 5 minutes after Start, and nobody pressed Done\. The screen is yours again\. Its size is back to 1280×800, as at Start\.$/),
      requestId: "desktop:D2",
    });
  });

  it("tell the bot once when Start cannot reach the desktop, and keep the link open", async () => {
    const link = await f.desktop.create({ text: "Sign in" });
    f.vnc = { port: server.port, passwordFile: "missing.env" };
    expect(await f.desktop.start(link.token, undefined)).toMatchObject({ ok: false, status: 503, code: "unreachable" });
    expect(await f.desktop.start(link.token, undefined)).toMatchObject({ ok: false, status: 503 });
    expect(f.woke).toEqual([{ note: expect.stringContaining("desktop page: someone pressed Start on link D1 (made for anyone), but Pots could not reach your desktop: cannot read the VNC password file"), requestId: "desktop:D1:unreachable" }]);
    f.vnc = { port: server.port, passwordFile: "vnc.env" };
    expect((await f.desktop.start(link.token, undefined)).ok).toBe(true);
  });

  it("leave a wake that cannot be written to the next start", async () => {
    const link = await f.desktop.create({ text: "Sign in" });
    const start = await f.desktop.start(link.token, undefined);
    if (!start.ok) throw new Error(start.error);
    f.failWakes = 1;
    expect(await f.desktop.end(link.token, start.secret, "done", "")).toEqual({ ok: true, restored: false });
    expect(f.woke).toEqual([]);
    expect(await f.sql.get("SELECT state, woken_at FROM bot_desktop_links")).toEqual({ state: "done", woken_at: null });
    await f.desktop.resume();
    expect(f.woke.map((wake) => wake.requestId)).toEqual(["desktop:D1"]);
    expect(await f.sql.get("SELECT woken_at IS NOT NULL AS woken FROM bot_desktop_links")).toEqual({ woken: 1 });
  });
});

describe("desktop links after a stop or a crash", () => {
  it("go on where they were: a started link keeps the screen, one that ended meanwhile is finished once", async () => {
    const server = await vnc({ password: "pw", resizable: true });
    const leases = new ScreenLeases(join(temp(), "leases.sqlite"));
    const first = await fixture(server, { leases });
    const live = await first.desktop.create({ text: "Keeps going" });
    const ends = await first.desktop.create({ text: "Ends while Pots is down", minutes: 1 });
    const started = await first.desktop.start(live.token, undefined);
    if (!started.ok) throw new Error(started.error);
    await first.sql.run("UPDATE bot_desktop_links SET state = 'started', started_at = ?, layout = (SELECT layout FROM bot_desktop_links WHERE id = 1), expires_at = ? WHERE id = 2", first.now, first.now + 60_000);
    server.width = 500;
    leases.release(first.dir);
    await first.sql.close();

    const second = await fixture(server, { leases, dir: first.dir });
    second.now = first.now + 2 * 60_000;
    await second.desktop.holdScreens();
    expect(leases.holder("x11:local:91")).toMatchObject({ conversation: "desktop:D1" });
    await second.desktop.resume();
    expect((await second.desktop.view(live.token, started.secret))?.state).toBe("started");
    expect((await second.desktop.view(ends.token))?.state).toBe("expired");
    expect(second.woke.map((wake) => wake.requestId)).toEqual(["desktop:D2"]);
    expect(server.width).toBe(1280);
    expect((await second.desktop.start(live.token, started.secret)).ok).toBe(true);
    await second.desktop.resume();
    expect(second.woke).toHaveLength(1);
    await second.desktop.stop();
    await second.sql.close();
    leases.close();
  });
});

describe("bot.json's vnc", () => {
  it("names a port on this computer and, if the server asks for one, the password file", () => {
    const dir = temp();
    const file = join(dir, "bot.json");
    const write = (vnc: unknown) => writeFileSync(file, JSON.stringify({ name: "Ada", channels: [], vnc }));
    write({ port: 5900, passwordFile: "vnc.env" });
    expect(readDefinition(file).definition.vnc).toEqual({ port: 5900, passwordFile: "vnc.env" });
    write({ port: 5900, passwordFile: "vnc.env", unlock: true });
    expect(readDefinition(file).definition.vnc).toEqual({ port: 5900, passwordFile: "vnc.env", unlock: true });
    write({ port: 5900, unlock: "true" });
    expect(() => readDefinition(file)).toThrow('"unlock" must be true or false');
    write({ port: 5901 });
    expect(readDefinition(file).definition.vnc).toEqual({ port: 5901 });
    for (const bad of [{ port: 0 }, { port: 5900.5 }, { port: "5900" }, { passwordFile: "vnc.env" }, { port: 5900, passwordFile: "" }, "5900"]) {
      write(bad);
      expect(() => readDefinition(file)).toThrow(`${file}: "vnc" must be {"port": <the port of the VNC server on this computer>, "passwordFile": "<a file in the secrets folder>"}`);
    }
    writeFileSync(file, JSON.stringify({ name: "Ada", channels: [] }));
    expect(readDefinition(file).definition.vnc).toBeUndefined();
  });
});

describe("the desktop page", () => {
  it("is in the person's language when Pots has it", () => {
    expect(pickLang("zh-CN,zh;q=0.9,en;q=0.8")).toBe("zh");
    expect(pickLang("en-US,en;q=0.9,zh-CN;q=0.8")).toBe("en");
    expect(pickLang("fr-FR,fr;q=0.9,zh;q=0.5")).toBe("zh");
    expect(pickLang("de")).toBe("en");
    expect(pickLang(undefined)).toBe("en");
  });

  it("shows the bot's words only as text, and loads and talks only to its own address", () => {
    const view = {
      id: "D1",
      state: "open" as const,
      text: "</script><script>alert(1)</script> & <b>",
      input: null,
      area: null,
      minutes: 15,
      expiresAt: 0,
      startedAt: null,
      resizable: true,
      size: { width: 1280, height: 800 },
      mine: false,
      madeFor: null,
    };
    const html = renderDesktopPage(view, "Ada <x>", { lang: "en", quickTunnel: true, remote: "linux" });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain('<div class="ask words" id="ask"><p>&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;</p></div>');
    expect(html).toContain('"text":"\\u003c/script>\\u003cscript>alert(1)\\u003c/script> & \\u003cb>"');
    expect(html).toContain("Cloudflare can see the screen and what you type.");
    expect(html).not.toContain("style=");
    expect(renderDesktopPage(view, "Ada", { lang: "en", quickTunnel: false, remote: "linux" })).not.toContain("Cloudflare");
    expect(renderDesktopEnded("done", "Ada", "zh")).toContain("已交还给 Ada");
    const pots = renderDesktopPage(view, "Pots", { lang: "en", quickTunnel: false, remote: "linux" });
    expect(pots).toContain("<title>Pots&#39; desktop</title>");
    expect(pots).toContain("When you start, Pots&#39; desktop takes the shape of your screen");
    expect(pots).not.toContain("Pots&#39;s");
    expect(renderDesktopPage(view, "Ada", { lang: "en", quickTunnel: false, remote: "linux" })).toContain("<title>Ada&#39;s desktop</title>");
    const secret = { id: "S1", file: "slack.env", keys: ["SLACK_BOT_TOKEN"], text: "", expiresAt: 3_600_000, state: "open" as const };
    expect(renderSecretForm(secret, "Pots", { quickTunnel: false, now: 0 })).toContain("in the secrets folder on Pots&#39; computer.");
    const headers = desktopHeaders(["pages.example.test", "bad host/x", undefined]);
    expect(headers["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' wss://pages.example.test ws://pages.example.test; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(headers["x-frame-options"]).toBe("DENY");
  });

  it("keeps the bot's lines, and hangs a numbered or bulleted line under its mark", () => {
    expect(textHtml("Sign in to <X>, then press Done.")).toBe("<p>Sign in to &lt;X&gt;, then press Done.</p>");
    expect(textHtml("Sign in, in this order:\r\n1. Google <a@b.c>\n2) X\n\n③ 点 Done\n- the code\n（1）密码")).toBe(
      '<p>Sign in, in this order:</p><p class="step"><span class="n">1.</span><span>Google &lt;a@b.c&gt;</span></p>' +
        '<p class="step"><span class="n">2)</span><span>X</span></p><p class="gap"></p><p class="step"><span class="n">③</span><span>点 Done</span></p>' +
        '<p class="step"><span class="n">-</span><span>the code</span></p><p class="step"><span class="n">（1）</span><span>密码</span></p>',
    );
    expect(textHtml("1.5 GB are free\n12:30 is the time\n-5 degrees")).toBe("<p>1.5 GB are free</p><p>12:30 is the time</p><p>-5 degrees</p>");
    expect(isLongText("Solve the CAPTCHA, then press Done")).toBe(false);
    expect(isLongText("登录谷歌 crokily@gmail.com，完成后点 Done。")).toBe(false);
    expect(isLongText("请在 Chrome 里登录 X 的 @PotsSh：用户名 PotsSh 已填好，点 Continue，再输入密码；如果 X 要验证码，也在这里填。")).toBe(true);
    expect(isLongText("Step one\nStep two")).toBe(true);
  });
});
