import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deflateRawSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenLeases } from "../src/agent/screen.ts";
import { decodeVncPasswordFile, KEYSYM, openKeyPresser, type VncTarget } from "../src/pages/rfb.ts";
import { adminDir, adminTaskProblem, isElevated, registrationScript, runAsAdmin, runThroughTask, serveRequests, setupAdmin, writeAdminLauncher } from "../src/windows/admin.ts";
import { listenerOf, type LockSystem, parseTasklist, PIN_FILE, WindowsLock } from "../src/windows/lock.ts";
import { wscriptArguments } from "../src/windows/launcher.ts";
import { ensureUltraVnc, type OwnVnc, PotsVnc, ultraVncDir, ultraVncPassword, ultraVncSettings, unzipEntry, type UltraVncRelease } from "../src/windows/ultravnc.ts";
import { waitFor } from "./support/gateway.ts";
import { FakeVnc } from "./support/vnc.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-windows-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function zip(files: Record<string, { data: Buffer; stored?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, { data, stored }] of Object.entries(files)) {
    const packed = stored ? data : deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe("pots admin's requests", () => {
  let home: string;
  beforeEach(() => {
    home = temp();
  });
  const task = () => () => {
    void serveRequests(home);
    return Promise.resolve();
  };
  const run = async (argv: string[] | null, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    let out = "";
    let err = "";
    const code = await runThroughTask(argv, {
      home,
      ...options,
      start: task(),
      out: (chunk) => (out += chunk.toString()),
      err: (chunk) => (err += chunk.toString()),
    });
    return { code, out, err };
  };

  it("run the command in the caller's folder and environment, with its words as given, and pass on its output and exit code", async () => {
    const cwd = temp();
    const script = "console.log(JSON.stringify(process.argv.slice(1))); console.log(process.cwd()); console.log(process.env.POTS_TEST_VALUE); console.error('oops'); process.exit(3)";
    const result = await run([process.execPath, "-e", script, "a b", "c'd", "$HOME", "/grant:r"], {
      cwd,
      env: { ...process.env, POTS_TEST_VALUE: "from the caller" },
    });
    expect(result.code).toBe(3);
    const [words, folder, value] = result.out.trim().split(/\r?\n/);
    expect(JSON.parse(words!)).toEqual(["a b", "c'd", "$HOME", "/grant:r"]);
    expect(realpathSync.native(folder!)).toBe(realpathSync.native(cwd));
    expect(value).toBe("from the caller");
    expect(result.err.trim()).toBe("oops");
    expect(readdirSync(adminDir(home))).toEqual([]);
  });

  it("stream the output as it comes", async () => {
    const pieces: string[] = [];
    const code = await runThroughTask([process.execPath, "-e", "console.log('one'); setTimeout(() => console.log('two'), 600)"], {
      home,
      start: task(),
      out: (chunk) => pieces.push(chunk.toString()),
      err: () => {},
    });
    expect(code).toBe(0);
    expect(pieces.join("").split(/\r?\n/)).toEqual(["one", "two", ""]);
    expect(pieces.length).toBeGreaterThan(1);
  });

  it("say when the command is not found, and answer whether the task runs elevated", async () => {
    const missing = await run(["pots-no-such-command"]);
    expect(missing.code).toBe(127);
    expect(missing.err).toContain("pots-no-such-command");
    expect(await run(null)).toEqual(isElevated() ? { code: 0, out: "elevated\n", err: "" } : { code: 1, out: "not elevated\n", err: "" });
  });

  it("fail when the task does not take the request", async () => {
    await expect(runThroughTask(["true"], { home, start: () => Promise.resolve(), pickupMs: 300, out: () => {}, err: () => {} })).rejects.toThrow(
      `Windows' task "Pots admin" did not take the request within`,
    );
    expect(readdirSync(adminDir(home))).toEqual([]);
  });

  it("do not run a request whose caller is gone, and clear what a killed caller left a day ago", async () => {
    const dir = adminDir(home);
    mkdirSync(dir, { recursive: true });
    const gone = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ["-e", ""]);
      child.on("exit", () => resolve(child.pid!));
    });
    writeFileSync(join(dir, "old.json"), JSON.stringify({ argv: [process.execPath, "-e", "require('node:fs').writeFileSync('ran', ''); setTimeout(() => {}, 30_000)"], cwd: home, env: process.env, caller: gone }));
    writeFileSync(join(dir, "left.out"), "");
    utimesSync(join(dir, "left.out"), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
    await serveRequests(home);
    expect(existsSync(join(home, "ran"))).toBe(false);
    expect(readFileSync(join(dir, "old.exit"), "utf8")).toBe("1");
    expect(existsSync(join(dir, "left.out"))).toBe(false);
  });

  it("tell the caller when the task's process ended without an exit code", async () => {
    const gone = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ["-e", ""]);
      child.on("exit", () => resolve(child.pid!));
    });
    const start = async () => {
      const dir = adminDir(home);
      const name = readdirSync(dir).find((file) => file.endsWith(".json"))!;
      const base = join(dir, name.slice(0, -".json".length));
      renameSync(`${base}.json`, `${base}.taken`);
      writeFileSync(`${base}.worker`, String(gone));
    };
    await expect(runThroughTask(["true"], { home, start, out: () => {}, err: () => {} })).rejects.toThrow(`the process of Windows' task "Pots admin" ended before the command did`);
    expect(readdirSync(adminDir(home))).toEqual([]);
  });

  it("make the task as this user with the highest privileges, run by the launcher, with no time limit and runs side by side", () => {
    const script = registrationScript("C:\\Users\\ada\\.pots\\bin\\admin.vbs", ["C:\\Users\\ada\\.pots\\admin", "C:\\Users\\ada\\.pots\\bin"]);
    expect(script).toContain(`New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"C:\\Users\\ada\\.pots\\bin\\admin.vbs"'`);
    expect(script).toContain("New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Highest");
    expect(script).toContain(`icacls 'C:\\Users\\ada\\.pots\\bin' /inheritance:r /grant:r ('*' + $me.User.Value + ':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'`);
    expect(script).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel");
    expect(script).toContain("Register-ScheduledTask -TaskName 'Pots admin'");
  });

  const windowsFolder = (vbscript: boolean) => {
    const windows = temp();
    mkdirSync(join(windows, "System32"));
    if (vbscript) writeFileSync(join(windows, "System32", "vbscript.dll"), "");
    vi.stubEnv("SystemRoot", windows);
  };
  afterEach(() => vi.unstubAllEnvs());
  const entry = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));

  it("writes a launcher that runs this node and this copy of pots, so the task follows an upgrade without a new prompt", () => {
    windowsFolder(true);
    const bin = join(home, "bin");
    const launcher = writeAdminLauncher(bin, home);
    expect(launcher).toBe(join(bin, "admin.vbs"));
    const text = [
      `' Written by Pots. Task Scheduler's task "Pots admin" runs it, with the highest privileges, when pots admin asks.`,
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Environment("Process")("POTS_HOME") = "${home}"`,
      `WScript.Quit shell.Run("""${process.execPath}"" ""${entry}"" admin --serve", 0, True)`,
      "",
    ].join("\r\n");
    expect(readFileSync(launcher).equals(Buffer.from(`\ufeff${text}`, "utf16le"))).toBe(true);
  });

  it("writes the launcher in JScript on a Windows without VBScript, and has the task name that engine", () => {
    windowsFolder(false);
    const bin = join(home, "bin");
    const launcher = writeAdminLauncher(bin, home);
    expect(launcher).toBe(join(bin, "admin.js"));
    expect(readdirSync(bin)).toEqual(["admin.js"]);
    const text = readFileSync(launcher, "ascii");
    expect(text).toContain(`shell.Run(${JSON.stringify(`"${process.execPath}" "${entry}" admin --serve`)}, 0, true)`);
    expect(text).toContain(`.Item("POTS_HOME") = ${JSON.stringify(home)};`);
    expect(registrationScript(launcher, [])).toContain(`New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '//Nologo //E:JScript "${launcher}"'`);
  });

  describe.skipIf(process.platform === "win32")("on a Windows without VBScript", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    let calls: string;
    const taskShows = (xml: string | Buffer | undefined) => {
      const tools = temp();
      calls = join(tools, "calls");
      if (xml !== undefined) writeFileSync(join(tools, "xml"), xml);
      writeFileSync(join(tools, "schtasks"), `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in *xml) exec /bin/cat '${join(tools, "xml")}';; esac\n`, { mode: 0o755 });
      vi.stubEnv("PATH", tools);
      windowsFolder(false);
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    };
    afterEach(() => void Object.defineProperty(process, "platform", platform));
    const xml = (args: string) => `<?xml version="1.0" encoding="UTF-16"?>\r\n<Exec><Command>wscript.exe</Command><Arguments>${args}</Arguments></Exec>`;
    const vbs = xml('"C:\\Users\\me\\.pots\\bin\\admin.vbs"');
    const js = xml(wscriptArguments("C:\\Users\\me\\.pots\\bin\\admin.js"));

    it.each([
      ["runs a .vbs file", vbs],
      ["runs a .vbs file, in UTF-16", Buffer.from(`\ufeff${vbs}`, "utf16le")],
      ["cannot be read", undefined],
    ])("does not start a task that %s, and says how to make it again", async (_, shown) => {
      taskShows(shown);
      await expect(runAsAdmin(["whoami"], { home })).rejects.toThrow("pots admin --setup makes the task again, without VBScript");
      await setupAdmin(() => {}, home);
      expect(readFileSync(calls, "utf8")).not.toContain("/run");
    });

    it("does not start a task that is off, and says what turns it off", async () => {
      taskShows(Buffer.from(`\ufeff${js}<Settings><Hidden>false</Hidden><Enabled>false</Enabled></Settings>`, "utf16le"));
      await expect(runAsAdmin(["whoami"], { home })).rejects.toThrow("A security program (antivirus) such as 360 can turn it off");
      expect(readFileSync(calls, "utf8")).not.toContain("/run");
    });

    it.each([
      ["one byte a character", js],
      ["UTF-16", Buffer.from(`\ufeff${js}`, "utf16le")],
    ])("uses a task that names the JScript engine, shown in %s", (_, shown) => {
      taskShows(shown);
      expect(adminTaskProblem()).toBeUndefined();
    });
  });

  it.runIf(process.platform === "win32" && isElevated())("serves a request through the JScript launcher, with a home whose name is not ASCII", async () => {
    home = join(home, "张三's home");
    windowsFolder(false);
    const launcher = writeAdminLauncher(join(home, "bin"), home);
    vi.unstubAllEnvs();
    let out = "";
    const code = await runThroughTask([process.execPath, "-e", "console.log('served'); process.exit(3)"], {
      home,
      start: async () => void (await promisify(execFile)("wscript.exe", ["//B", wscriptArguments(launcher)], { windowsVerbatimArguments: true })),
      out: (chunk) => (out += chunk.toString()),
      err: () => {},
    });
    expect(code).toBe(3);
    expect(out.trim()).toBe("served");
  });
});

describe("UltraVNC", () => {
  let server: Server;
  let base: string;
  const served = new Map<string, Buffer>();
  let requests = 0;
  let piece: { bytes: number; everyMs: number } | undefined;
  let silent = false;
  beforeEach(async () => {
    requests = 0;
    piece = undefined;
    silent = false;
    server = createServer((req, res) => {
      requests++;
      if (silent) return;
      const body = served.get(req.url ?? "");
      if (!body) return void res.writeHead(404).end();
      res.writeHead(200, { "content-length": body.length });
      if (!piece) return void res.end(body);
      const { bytes, everyMs } = piece;
      const send = (at: number) => (res.destroyed ? undefined : at >= body.length ? res.end() : res.write(body.subarray(at, at + bytes), () => setTimeout(send, everyMs, at + bytes)));
      send(0);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const program = Buffer.from("the server program ".repeat(1000));
  const library = Buffer.from("a library");
  const archive = zip({ "x64/winvnc.exe": { data: program }, "x64/vnchooks.dll": { data: library, stored: true }, "x86/winvnc.exe": { data: Buffer.from("32-bit") } });

  it("reads files from a zip archive, stored or deflated", () => {
    expect(unzipEntry(archive, "x64/winvnc.exe")).toEqual(program);
    expect(unzipEntry(archive, "x64/vnchooks.dll")).toEqual(library);
    expect(unzipEntry(archive, "x64/missing.dll")).toBeUndefined();
    expect(() => unzipEntry(Buffer.from("not a zip at all, but long enough to look"), "x")).toThrow("not a zip archive");
  });

  it("downloads the pinned release once, checks the archive and each file against their SHA-256, and only then puts the folder in place", async () => {
    served.set("/uvnc.zip", archive);
    const release: UltraVncRelease = { url: `${base}/uvnc.zip`, sha256: sha(archive), files: { "x64/winvnc.exe": sha(program), "x64/vnchooks.dll": sha(library) } };
    const bin = temp();
    const [first, second] = await Promise.all([ensureUltraVnc(bin, { release, version: "9.9" }), ensureUltraVnc(bin, { release, version: "9.9" })]);
    expect(first).toBe(join(bin, "ultravnc-9.9"));
    expect(second).toBe(first);
    expect(requests).toBe(1);
    expect(readdirSync(first).sort()).toEqual(["vnchooks.dll", "winvnc.exe"]);
    await ensureUltraVnc(bin, { release, version: "9.9" });
    expect(requests).toBe(1);

    const other = temp();
    await expect(ensureUltraVnc(other, { release: { ...release, sha256: "0".repeat(64) }, version: "9.9" })).rejects.toThrow("does not match its SHA-256");
    await expect(ensureUltraVnc(other, { release: { ...release, files: { "x64/winvnc.exe": "0".repeat(64) } }, version: "9.9" })).rejects.toThrow(
      "x64/winvnc.exe in the UltraVNC archive does not match its SHA-256",
    );
    await expect(ensureUltraVnc(other, { release: { ...release, files: { "x64/ddengine64.dll": "0".repeat(64) } }, version: "9.9" })).rejects.toThrow("the UltraVNC archive has no x64/ddengine64.dll");
    await expect(ensureUltraVnc(other, { release: { ...release, url: `${base}/missing.zip` }, version: "9.9" })).rejects.toThrow("could not download UltraVNC 9.9");
    expect(readdirSync(other)).toEqual([]);
  });

  it("takes a slow download, says how far it is, and gives up on one that stands still", async () => {
    served.set("/uvnc.zip", archive);
    const release: UltraVncRelease = { url: `${base}/uvnc.zip`, sha256: sha(archive), files: { "x64/winvnc.exe": sha(program) } };
    piece = { bytes: Math.ceil(archive.length / 10), everyMs: 100 };
    const told: number[] = [];
    const dir = await ensureUltraVnc(temp(), { release, version: "slow", stallMs: 2_000, progress: ({ received, total }) => told.push(received / total!) });
    expect(readdirSync(dir)).toEqual(["winvnc.exe"]);
    expect(told.length).toBeGreaterThan(5);
    expect(told.at(-1)).toBe(1);
    piece = { bytes: 5, everyMs: 5_000 };
    const bin = temp();
    await expect(ensureUltraVnc(bin, { release, version: "still", stallMs: 1_000 })).rejects.toThrow(`could not download UltraVNC still from ${base}/uvnc.zip: nothing came for 1 seconds`);
    expect(readdirSync(bin)).toEqual([]);
  });

  it("tells who has to answer by a time how far UltraVNC's download is, and goes on with it to the end", async () => {
    served.set("/uvnc.zip", archive);
    const release: UltraVncRelease = { url: `${base}/uvnc.zip`, sha256: sha(archive), files: { "x64/winvnc.exe": sha(program) } };
    piece = { bytes: Math.ceil(archive.length / 10), everyMs: 200 };
    const bin = temp();
    const vnc = new PotsVnc({ home: temp(), bin, secrets: temp(), release });
    await expect(vnc.acquire({ due: AbortSignal.timeout(100) })).rejects.toMatchObject({
      controlCode: "downloading",
      message: expect.stringMatching(/^still downloading UltraVNC, Pots' VNC server \(\d+ of \d+ MB\)$/),
    });
    await waitFor(() => existsSync(join(ultraVncDir(bin), "winvnc.exe")));
    expect(requests).toBe(1);
  });

  it("tells the progress of the download that runs now, not of one that failed before it", async () => {
    const big = Buffer.alloc(2_000_000, "x");
    const whole = zip({ "x64/winvnc.exe": { data: big, stored: true } });
    served.set("/uvnc.zip", Buffer.concat([whole.subarray(0, -1), Buffer.from("?")]));
    const vnc = new PotsVnc({ home: temp(), bin: temp(), secrets: temp(), release: { url: `${base}/uvnc.zip`, sha256: sha(whole), files: { "x64/winvnc.exe": sha(big) } } });
    await expect(vnc.acquire({ due: new AbortController().signal })).rejects.toThrow("does not match its SHA-256");
    silent = true;
    await expect(vnc.acquire({ due: AbortSignal.timeout(100) })).rejects.toMatchObject({ controlCode: "downloading", message: "still downloading UltraVNC, Pots' VNC server (0 MB)" });
  });

  it("writes its password as UltraVNC reads it, and settings that keep it on this computer", () => {
    expect(ultraVncPassword("t3stpass")).toBe("3BEBFFEE0A9801893F");
    const line = ultraVncPassword("Ab3dEf7h");
    expect(decodeVncPasswordFile(Buffer.from(line.slice(0, 16), "hex"))?.toString()).toBe("Ab3dEf7h");
    const settings = ultraVncSettings({ port: 5911, password: "Ab3dEf7h" });
    for (const line of ["LoopbackOnly=1", "AllowLoopback=1", "AuthRequired=1", "HTTPConnect=0", "AutoPortSelect=0", "PortNumber=5911", "FileTransferEnabled=0", "DisableTrayIcon=1", `passwd=${ultraVncPassword("Ab3dEf7h")}`]) {
      expect(settings.split("\r\n")).toContain(line);
    }
  });
});

describe("Windows' lock screen", () => {
  let secrets: string;
  let lockState: string;
  let leases: ScreenLeases;
  let server: FakeVnc;
  beforeEach(async () => {
    secrets = temp();
    lockState = temp();
    leases = new ScreenLeases(join(temp(), "leases.sqlite"));
    server = await FakeVnc.start({ password: "pw" });
  });
  afterEach(async () => {
    leases.close();
    await server.close();
  });

  function windows(options: { pin: string; needsEnter?: boolean; wrongServer?: string; lockFails?: number }) {
    const state = { locked: true, locks: 0, typed: "", lockFails: options.lockFails ?? 0 };
    const system: LockSystem = {
      session: async () => "1",
      locked: async () => state.locked,
      lock: async () => {
        state.locks++;
        if (state.lockFails > 0) {
          state.lockFails--;
          throw new Error("LockWorkStation failed");
        }
        state.locked = true;
      },
      wrongServer: async () => options.wrongServer,
      keys: async (target) => {
        const keys = await openKeyPresser(target);
        return {
          press: async (keysym) => {
            await keys.press(keysym);
            if (keysym === KEYSYM.control) return;
            if (keysym === KEYSYM.backspace) {
              state.typed = state.typed.slice(0, -1);
              return;
            }
            if (keysym === KEYSYM.enter) {
              if (state.typed === options.pin) state.locked = false;
              state.typed = "";
              return;
            }
            state.typed += String.fromCodePoint(keysym);
            if (!options.needsEnter && state.typed === options.pin) {
              state.locked = false;
              state.typed = "";
            }
          },
          close: () => keys.close(),
        };
      },
      sleep: async () => {},
    };
    return { state, system };
  }

  const own = (mode: "service" | "portable" = "service") => {
    const uses = { acquired: 0, released: 0 };
    const vnc: OwnVnc = {
      acquire: async (options) => {
        if (options?.lockScreen && mode !== "service") throw new Error("Pots' VNC server runs as this user, not as a Windows service");
        uses.acquired++;
        const target: VncTarget = { port: server.port, password: Buffer.from("pw") };
        return { target, mode, release: () => uses.released++ };
      },
    };
    return { uses, vnc };
  };

  const holder = { bot: "/bots/ada", name: "Ada", agent: "the main agent", conversation: "1" };
  const keysym = (char: string) => char.codePointAt(0)!;
  const typing = (pin: string) => [...[...pin].map(() => KEYSYM.backspace), ...[...pin].map(keysym)];
  const held = () => true;

  it("presses keys through a VNC server that answers only update requests for an area on a display", async () => {
    const apple = await FakeVnc.start({ password: "pw", width: 5120, height: 2003, displays: [{ x: 2560, y: 0, width: 2560, height: 1440 }] });
    try {
      const keys = await openKeyPresser({ port: apple.port, password: Buffer.from("pw") }, 5_000);
      await keys.press(KEYSYM.enter);
      keys.close();
      const connection = apple.connections.at(-1)!;
      expect(connection.requests[0]).toEqual({ incremental: false, x: 0, y: 0, width: 5120, height: 2003 });
      expect(connection.bytesPerPixel).toBe(2);
      await waitFor(() => connection.keys.length === 2);
      expect(connection.keys).toEqual([
        { keysym: KEYSYM.enter, down: true },
        { keysym: KEYSYM.enter, down: false },
      ]);
    } finally {
      await apple.close();
    }
  });

  it("says that the screen is locked, and how Pots can unlock it, when there is no PIN", async () => {
    const { system } = windows({ pin: "1234" });
    const { uses, vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system });
    const unlock = await lock.beforeScreen(held);
    expect(unlock).toMatchObject({ locked: true, unlocked: false });
    expect(unlock.locked && unlock.note).toContain("Windows' screen is locked: its sign-in screen covers the desktop");
    expect(unlock.locked && unlock.note).toContain(`pots page secret --file ${PIN_FILE} --keys PIN`);
    expect(uses.acquired).toBe(0);
    expect(server.connections).toHaveLength(0);
    lock.stop();
  });

  it("types the PIN through the VNC service, without Enter when a short PIN signs in, and locks again once nobody holds the screen", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const { state, system } = windows({ pin: "1234" });
    const { uses, vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000 });
    const taken = leases.take("windows", holder);
    expect(taken.ok).toBe(true);
    expect(await lock.beforeScreen(held)).toMatchObject({ locked: true, unlocked: true, note: expect.stringContaining("Pots unlocked it with the person's PIN") });
    expect(state.locked).toBe(false);
    const pressed = server.connections[0]!.keys;
    expect(pressed.filter((key) => key.down).map((key) => key.keysym)).toEqual([KEYSYM.control, ...typing("1234")]);
    expect(uses).toEqual({ acquired: 1, released: 1 });
    await lock.checkRelock();
    expect(state.locks).toBe(0);
    expect(await lock.beforeScreen(held)).toEqual({ locked: false });
    if (taken.ok) taken.done();
    leases.release(holder.bot, holder.conversation);
    await lock.checkRelock();
    expect(state.locks).toBe(1);
    await lock.checkRelock();
    expect(state.locks).toBe(1);
    lock.stop();
  });

  it("presses Enter only when the screen is still locked after the PIN, and does not type a PIN that failed again until its file changes", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=a1b2c3\n");
    const long = windows({ pin: "a1b2c3", needsEnter: true });
    const { vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: long.system });
    expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
    expect(server.connections[0]!.keys.filter((key) => key.down).map((key) => key.keysym)).toEqual([KEYSYM.control, ...typing("a1b2c3"), KEYSYM.enter]);
    lock.stop();

    writeFileSync(join(secrets, PIN_FILE), "PIN=0000\n");
    const wrong = windows({ pin: "9999" });
    const again = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: wrong.system });
    const failed = await again.beforeScreen(held);
    expect(failed).toMatchObject({ locked: true, unlocked: false });
    expect(failed.locked && failed.note).toContain("but it stayed locked. Pots does not type it again until the file changes");
    const connections = server.connections.length;
    const second = await again.beforeScreen(held);
    expect(second.locked && second.note).toContain("did not unlock it before, so Pots does not type it again until the file changes");
    expect(server.connections).toHaveLength(connections);
    writeFileSync(join(secrets, PIN_FILE), "PIN=9999\n");
    utimesSync(join(secrets, PIN_FILE), new Date(), new Date(Date.now() + 5_000));
    expect(await again.beforeScreen(held)).toMatchObject({ unlocked: true });
    again.stop();
  });

  it("types no PIN into a VNC server that is not Pots' own for this session, or when someone unlocked meanwhile", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const other = windows({ pin: "1234", wrongServer: "Pots' VNC service shows another session than this one" });
    const { vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: other.system });
    const unlock = await lock.beforeScreen(held);
    expect(unlock.locked && unlock.note).toContain("Pots did not unlock it: Pots' VNC service shows another session than this one");
    expect(server.connections).toHaveLength(0);
    expect(existsSync(join(lockState, "pin-tried"))).toBe(false);

    const person = windows({ pin: "1234" });
    const looks = person.system.locked;
    let calls = 0;
    person.system.locked = async () => (++calls >= 2 ? false : looks());
    const again = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: person.system });
    expect(await again.beforeScreen(held)).toEqual({ locked: false });
    expect(server.connections).toHaveLength(0);
    await again.checkRelock();
    expect(person.state.locks).toBe(0);
    lock.stop();
    again.stop();
  });

  it("presses no key on a screen someone unlocked while Pots connected", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const person = windows({ pin: "1234" });
    const looks = person.system.locked;
    let calls = 0;
    person.system.locked = async () => (++calls >= 3 ? false : looks());
    const { vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: person.system });
    expect(await lock.beforeScreen(held)).toEqual({ locked: false });
    expect(server.connections.flatMap((connection) => connection.keys)).toEqual([]);
    await lock.stop();
  });

  it("presses no key once the screen command no longer holds the screen, and types again a PIN it did not finish", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const { state, system } = windows({ pin: "1234", needsEnter: true });
    const opened = system.keys;
    const pressed: number[] = [];
    let holds = true;
    let lastBeforeLosing = keysym("1");
    system.keys = async (target) => {
      const keys = await opened(target);
      return {
        press: async (key) => {
          pressed.push(key);
          await keys.press(key);
          if (key === lastBeforeLosing) holds = false;
        },
        close: () => keys.close(),
      };
    };
    const { vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system });
    const tried = join(lockState, "pin-tried");
    const owed = join(lockState, "relock-owed");

    const lost = await lock.beforeScreen(() => holds);
    expect(pressed).toEqual([KEYSYM.control, ...typing("1234").slice(0, 5)]);
    expect(lost).toMatchObject({ locked: true, unlocked: false });
    expect(state.locked).toBe(true);
    expect([existsSync(tried), existsSync(owed)]).toEqual([false, false]);

    pressed.length = 0;
    holds = true;
    lastBeforeLosing = keysym("4");
    const lostBeforeEnter = await lock.beforeScreen(() => holds);
    expect(pressed).toEqual([KEYSYM.control, ...typing("1234")]);
    expect(lostBeforeEnter).toMatchObject({ locked: true, unlocked: false });
    expect(state.locked).toBe(true);
    expect([existsSync(tried), existsSync(owed)]).toEqual([true, false]);
    await lock.stop();
  });

  it("clears the digits it typed before it lost the screen, so the next screen command signs in with the PIN", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const { state, system } = windows({ pin: "1234" });
    const opened = system.keys;
    let holds = true;
    system.keys = async (target) => {
      const keys = await opened(target);
      return {
        press: async (key) => {
          await keys.press(key);
          if (key === keysym("2")) holds = false;
        },
        close: () => keys.close(),
      };
    };
    const { vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system });

    expect(await lock.beforeScreen(() => holds)).toMatchObject({ locked: true, unlocked: false });
    expect(state.typed).toBe("12");

    system.keys = opened;
    expect(await lock.beforeScreen(held)).toMatchObject({ locked: true, unlocked: true });
    expect(state.locked).toBe(false);
    await lock.stop();
  });

  it("keeps a PIN it typed without seeing the screen unlock as tried, also for the next gateway, until the file changes", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const wrong = windows({ pin: "9999" });
    const { vnc } = own();
    const first = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: wrong.system });
    expect(await first.beforeScreen(held)).toMatchObject({ unlocked: false });
    const connections = server.connections.length;
    const second = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: wrong.system });
    const again = await second.beforeScreen(held);
    expect(again.locked && again.note).toContain("did not unlock it before");
    expect(server.connections).toHaveLength(connections);
    first.stop();
    second.stop();
  });

  it("tries to lock again until Windows is locked, and locks a screen it unlocked when the gateway stops", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const flaky = windows({ pin: "1234", lockFails: 1 });
    const { vnc } = own();
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: flaky.system, relockCheckMs: 60_000 });
    expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
    await lock.checkRelock();
    expect(flaky.state).toMatchObject({ locks: 1, locked: false });
    await lock.checkRelock();
    expect(flaky.state).toMatchObject({ locks: 2, locked: true });
    await lock.checkRelock();
    expect(flaky.state.locks).toBe(2);

    const taken = leases.take("windows", holder);
    expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
    await lock.checkRelock();
    expect(flaky.state.locked).toBe(false);
    await lock.stop();
    expect(flaky.state).toMatchObject({ locks: 3, locked: true });
    if (taken.ok) taken.done();
    leases.release(holder.bot, holder.conversation);
  });

  it("does not type the PIN through a VNC server that runs as this user, which does not show the sign-in screen", async () => {
    writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
    const { system } = windows({ pin: "1234" });
    const { vnc } = own("portable");
    const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system });
    const unlock = await lock.beforeScreen(held);
    expect(unlock.locked && unlock.note).toContain("Pots did not unlock it: Pots' VNC server runs as this user, not as a Windows service");
    expect(server.connections).toHaveLength(0);
    lock.stop();
  });

  describe("the relock Pots owes, also after a crash", () => {
    let clock: number;
    const now = () => clock;
    beforeEach(() => {
      clock = 1_000_000_000;
    });
    const owedFile = () => join(lockState, "relock-owed");
    const owed = () => JSON.parse(readFileSync(owedFile(), "utf8")) as { session: string; at: number };

    it("notes it from the unlock, gives it a new time while an agent holds the screen long, and removes it once the screen is locked again", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      const { state, system } = windows({ pin: "1234" });
      const { vnc } = own();
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
      const taken = leases.take("windows", holder);
      expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
      expect(owed()).toEqual({ session: "1", at: clock });
      expect(readFileSync(owedFile(), "utf8")).not.toContain("1234");
      const unlockedAt = clock;
      clock += 30_000;
      await lock.checkRelock();
      expect(owed().at).toBe(unlockedAt);
      clock += 40_000;
      await lock.checkRelock();
      expect(owed().at).toBe(clock);
      expect(state.locks).toBe(0);
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
      await lock.checkRelock();
      expect(state.locks).toBe(1);
      expect(existsSync(owedFile())).toBe(false);
      await lock.stop();
    });

    it("removes it when the gateway stops and locks the screen, and keeps it when that lock fails", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      const { vnc } = own();
      const taken = leases.take("windows", holder);
      const first = windows({ pin: "1234" });
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: first.system, now });
      expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
      await lock.stop();
      expect(first.state.locked).toBe(true);
      expect(existsSync(owedFile())).toBe(false);

      const failing = windows({ pin: "1234", lockFails: 1 });
      const again = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: failing.system, now });
      expect(await again.beforeScreen(held)).toMatchObject({ unlocked: true });
      await again.stop();
      expect(failing.state.locked).toBe(false);
      expect(existsSync(owedFile())).toBe(true);
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
    });

    it("removes it when someone else locked the screen meanwhile", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      const { state, system } = windows({ pin: "1234" });
      const { vnc } = own();
      const taken = leases.take("windows", holder);
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, now });
      expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
      expect(existsSync(owedFile())).toBe(true);
      state.locked = true;
      rmSync(join(secrets, PIN_FILE));
      expect(await lock.beforeScreen(held)).toMatchObject({ locked: true, unlocked: false });
      expect(existsSync(owedFile())).toBe(false);
      await lock.stop();
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
    });

    it("a new gateway locks a screen the last one left unlocked minutes ago, once nobody holds it", async () => {
      mkdirSync(lockState, { recursive: true });
      writeFileSync(owedFile(), `${JSON.stringify({ session: "1", at: clock - 2 * 60_000 })}\n`);
      const { state, system } = windows({ pin: "1234" });
      state.locked = false;
      const { vnc } = own();
      const taken = leases.take("windows", holder);
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
      await lock.start();
      await lock.checkRelock();
      expect(state.locks).toBe(0);
      expect(owed().at).toBe(clock);
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
      await lock.checkRelock();
      expect(state).toMatchObject({ locks: 1, locked: true });
      expect(existsSync(owedFile())).toBe(false);
      await lock.stop();
    });

    it("a new gateway drops a note that is old or of another session, and locks nothing", async () => {
      for (const note of [
        { session: "1", at: clock - 10 * 60_000 },
        { session: "2", at: clock - 60_000 },
      ]) {
        writeFileSync(owedFile(), `${JSON.stringify(note)}\n`);
        const { state, system } = windows({ pin: "1234" });
        state.locked = false;
        const { vnc } = own();
        const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
        await lock.start();
        await lock.checkRelock();
        await lock.stop();
        expect(state.locks).toBe(0);
        expect(existsSync(owedFile())).toBe(false);
      }
    });

    it("notes it before the first digit, types none when it cannot, removes it when the PIN failed, and keeps it when the answer is unclear", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      const { vnc } = own();
      const quick = windows({ pin: "1234" });
      const opened = quick.system.keys;
      const notedAtDigits: boolean[] = [];
      quick.system.keys = async (target) => {
        const keys = await opened(target);
        return {
          press: async (keysym) => {
            if (keysym !== KEYSYM.control && keysym !== KEYSYM.backspace) notedAtDigits.push(existsSync(owedFile()));
            await keys.press(keysym);
          },
          close: () => keys.close(),
        };
      };
      const first = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: quick.system, now });
      expect(await first.beforeScreen(held)).toMatchObject({ unlocked: true });
      expect(notedAtDigits).toEqual([true, true, true, true]);
      await first.stop();
      expect(existsSync(owedFile())).toBe(false);

      mkdirSync(join(owedFile(), "in-the-way"), { recursive: true });
      const blocked = windows({ pin: "1234" });
      const second = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: blocked.system, now });
      const unlock = await second.beforeScreen(held);
      expect(unlock.locked && unlock.note).toContain("Pots could not note the relock it would owe");
      expect(server.connections.at(-1)!.keys.filter((key) => key.down).map((key) => key.keysym)).toEqual([KEYSYM.control]);
      expect(existsSync(join(lockState, "pin-tried"))).toBe(false);
      expect(readdirSync(lockState).filter((name) => name.endsWith(".part"))).toEqual([]);
      rmSync(owedFile(), { recursive: true });

      const wrong = windows({ pin: "9999" });
      const third = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: wrong.system, now });
      expect(await third.beforeScreen(held)).toMatchObject({ unlocked: false });
      expect(existsSync(owedFile())).toBe(false);
      await third.stop();

      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      utimesSync(join(secrets, PIN_FILE), new Date(), new Date(Date.now() + 5_000));
      const unclear = windows({ pin: "1234" });
      const looks = unclear.system.locked;
      let answered = false;
      unclear.system.locked = async () => {
        if (!unclear.state.locked && unclear.state.locks === 0 && !answered) {
          answered = true;
          throw new Error("tasklist failed");
        }
        return looks();
      };
      const fourth = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: unclear.system, relockCheckMs: 60_000, now });
      expect(await fourth.beforeScreen(held)).toMatchObject({ unlocked: false });
      expect(existsSync(owedFile())).toBe(true);
      await fourth.checkRelock();
      expect(unclear.state).toMatchObject({ locks: 1, locked: true });
      expect(existsSync(owedFile())).toBe(false);
      await fourth.stop();
    });

    it("notes it also when the note of the PIN as tried cannot be removed", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      mkdirSync(join(lockState, "pin-tried", "in-the-way"), { recursive: true });
      const { state, system } = windows({ pin: "1234" });
      const { vnc } = own();
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
      expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
      expect(existsSync(owedFile())).toBe(true);
      await lock.checkRelock();
      expect(state).toMatchObject({ locks: 1, locked: true });
      await lock.stop();
    });

    it("writes it whole: a new time goes to a new file put in place of the old", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      const { system } = windows({ pin: "1234" });
      const { vnc } = own();
      const taken = leases.take("windows", holder);
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
      expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
      const before = statSync(owedFile(), { bigint: true }).ino;
      clock += 70_000;
      await lock.checkRelock();
      expect(owed().at).toBe(clock);
      expect(statSync(owedFile(), { bigint: true }).ino).not.toBe(before);
      expect(readdirSync(lockState).filter((name) => name.endsWith(".part"))).toEqual([]);
      await lock.stop();
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
    });

    it("is over once Windows is locked: at a new gateway's start, and while someone holds the screen", async () => {
      writeFileSync(owedFile(), `${JSON.stringify({ session: "1", at: clock - 60_000 })}\n`);
      const atStart = windows({ pin: "1234" });
      const { vnc } = own();
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: atStart.system, relockCheckMs: 60_000, now });
      await lock.start();
      expect(existsSync(owedFile())).toBe(false);
      atStart.state.locked = false;
      await lock.checkRelock();
      expect(atStart.state.locks).toBe(0);
      await lock.stop();

      writeFileSync(owedFile(), `${JSON.stringify({ session: "1", at: clock - 60_000 })}\n`);
      const held = windows({ pin: "1234" });
      held.state.locked = false;
      const taken = leases.take("windows", holder);
      const again = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: held.system, relockCheckMs: 60_000, now });
      await again.start();
      expect(existsSync(owedFile())).toBe(true);
      held.state.locked = true;
      clock += 70_000;
      await again.checkRelock();
      expect(existsSync(owedFile())).toBe(false);
      held.state.locked = false;
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
      await again.checkRelock();
      expect(held.state.locks).toBe(0);
      await again.stop();
    });

    it("does not lock a screen that someone took while Pots looked whether it is locked", async () => {
      writeFileSync(owedFile(), `${JSON.stringify({ session: "1", at: clock - 60_000 })}\n`);
      const { state, system } = windows({ pin: "1234" });
      state.locked = false;
      const { vnc } = own();
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
      await lock.start();
      const looks = system.locked;
      let taken: ReturnType<ScreenLeases["take"]> | undefined;
      system.locked = async () => {
        taken ??= leases.take("windows", holder);
        return looks();
      };
      await lock.checkRelock();
      expect(state.locks).toBe(0);
      expect(existsSync(owedFile())).toBe(true);
      if (taken?.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
      await lock.stop();
    });

    it("looks again at the next check when the note or the session could not be read at the start, without a new time", async () => {
      mkdirSync(owedFile());
      const { state, system } = windows({ pin: "1234" });
      state.locked = false;
      const { vnc } = own();
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system, relockCheckMs: 60_000, now });
      await lock.start();
      expect(existsSync(owedFile())).toBe(true);
      rmSync(owedFile(), { recursive: true });
      writeFileSync(owedFile(), `${JSON.stringify({ session: "1", at: clock - 60_000 })}\n`);
      await lock.checkRelock();
      expect(state).toMatchObject({ locks: 1, locked: true });
      expect(existsSync(owedFile())).toBe(false);
      await lock.stop();

      writeFileSync(owedFile(), `${JSON.stringify({ session: "1", at: clock - 60_000 })}\n`);
      const flaky = windows({ pin: "1234" });
      flaky.state.locked = false;
      const session = flaky.system.session;
      let failures = 2;
      flaky.system.session = async () => {
        if (failures-- > 0) throw new Error("tasklist failed");
        return session();
      };
      const again = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: flaky.system, relockCheckMs: 60_000, now });
      await again.start();
      clock += 70_000;
      await again.checkRelock();
      expect(owed().at).toBe(clock - 70_000 - 60_000);
      expect(flaky.state.locks).toBe(0);
      await again.checkRelock();
      expect(flaky.state).toMatchObject({ locks: 1, locked: true });
      expect(existsSync(owedFile())).toBe(false);
      await again.stop();
    });

    it("waits for Windows to show the lock when the gateway stops, and removes the note once it does", async () => {
      writeFileSync(join(secrets, PIN_FILE), "PIN=1234\n");
      const slow = windows({ pin: "1234" });
      const { vnc } = own();
      const taken = leases.take("windows", holder);
      const lock = new WindowsLock({ vnc: () => vnc, leases: () => leases, screen: "windows", secretsDir: secrets, stateDir: lockState, system: slow.system, now });
      expect(await lock.beforeScreen(held)).toMatchObject({ unlocked: true });
      let looksLeft = 0;
      slow.system.lock = async () => {
        slow.state.locks++;
        looksLeft = 2;
      };
      slow.system.locked = async () => {
        if (looksLeft > 0 && --looksLeft === 0) slow.state.locked = true;
        return slow.state.locked;
      };
      await lock.stop();
      expect(slow.state).toMatchObject({ locks: 1, locked: true });
      expect(existsSync(owedFile())).toBe(false);
      if (taken.ok) taken.done();
      leases.release(holder.bot, holder.conversation);
    });
  });

  it("finds the process that listens on a port of this computer in netstat's lines", () => {
    const netstat = "\r\n活动连接\r\n\r\n  协议  本地地址          外部地址        状态           PID\r\n  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1268\r\n  TCP    127.0.0.1:5909         0.0.0.0:0              LISTENING       34480\r\n  TCP    127.0.0.1:5909         127.0.0.1:50122        ESTABLISHED     34480\r\n";
    expect(listenerOf(netstat, 5909)).toBe(34480);
    expect(listenerOf(netstat, 135)).toBeUndefined();
    expect(listenerOf(netstat, 5910)).toBeUndefined();
  });

  it("reads tasklist's rows, and leaves out its note in any language", () => {
    expect(parseTasklist('"LogonUI.exe","1234","Console","2","45,012 K"\r\n"node.exe","88","Console","2","9 K"\r\n')).toEqual([
      { name: "LogonUI.exe", pid: 1234, session: "2" },
      { name: "node.exe", pid: 88, session: "2" },
    ]);
    expect(parseTasklist("INFO: No tasks are running which match the specified criteria.\r\n")).toEqual([]);
    expect(parseTasklist("信息: 没有运行的任务匹配指定标准。\r\n")).toEqual([]);
  });
});
