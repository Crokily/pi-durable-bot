import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { detectLayout, isNewer, npmOf, runUpdate, UPDATE_AVAILABLE, type ExecResult, type UpdateEnv } from "../src/cli/update.ts";

const temp = mkdtempSync(join(tmpdir(), "pots-update-test-"));
const repo = fileURLToPath(new URL("..", import.meta.url));
const potsCli = join(repo, "src", "cli", "pots.ts");
const pkgVersion = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;

afterAll(() => rmSync(temp, { recursive: true, force: true }));

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [potsCli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

interface FakeCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly show: boolean;
}

function makeEnv(
  overrides: Partial<UpdateEnv> = {},
  responder?: (command: string, args: readonly string[]) => ExecResult,
) {
  const calls: FakeCall[] = [];
  const lines: string[] = [];
  const env: UpdateEnv = {
    platform: "linux",
    home: "/home/alice/.pots",
    root: "/home/alice/.pots/node/lib/node_modules/pi-durable-bot",
    version: "0.9.8",
    node: "/home/alice/.pots/node/bin/node",
    pathEnv: "/home/alice/.pots/bin:/usr/bin:/bin",
    exists: () => false,
    realpath: (p) => p,
    exec: (command, args, options) => {
      calls.push({ command, args: [...args], show: Boolean(options?.show) });
      return responder ? responder(command, args) : { status: 0, stdout: "" };
    },
    say: (line) => lines.push(line),
    serviceKind: () => undefined,
    ...overrides,
  };
  return { env, calls, lines };
}

describe("isNewer", () => {
  it("compares semver x.y.z versions properly", () => {
    expect(isNewer("0.9.9", "0.9.8")).toBe(true);
    expect(isNewer("1.0.0", "0.9.9")).toBe(true);
    expect(isNewer("v0.10.0", "0.9.8")).toBe(true);
    expect(isNewer("0.9.8", "0.9.8")).toBe(false);
    expect(isNewer("0.9.7", "0.9.8")).toBe(false);
    expect(isNewer("not-a-version", "0.9.8")).toBe(false);
  });
});

describe("detectLayout & npmOf", () => {
  it("detects managed ~/.pots/node install on POSIX and Windows", () => {
    const unix = makeEnv();
    expect(detectLayout(unix.env)).toBe("managed");
    expect(npmOf(unix.env, "managed")).toBe("/home/alice/.pots/node/bin/npm");

    const win = makeEnv({
      platform: "win32",
      home: "C:\\Users\\Alice\\.pots",
      root: "C:\\users\\alice\\.pots\\node\\node_modules\\pi-durable-bot",
      node: "C:\\Users\\Alice\\.pots\\node\\node.exe",
    });
    expect(detectLayout(win.env)).toBe("managed");
    expect(npmOf(win.env, "managed")).toBe("C:\\Users\\Alice\\.pots\\node\\npm.cmd");
  });

  it("detects global npm install on POSIX and Windows", () => {
    const unix = makeEnv(
      {
        root: "/opt/node/lib/node_modules/pi-durable-bot",
        node: "/opt/node/bin/node",
        exists: (p) => p === "/opt/node/bin/npm",
      },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "/opt/node/lib/node_modules\n" } : { status: 0, stdout: "" }),
    );
    expect(detectLayout(unix.env)).toBe("global");
    expect(npmOf(unix.env, "global")).toBe("/opt/node/bin/npm");

    const win = makeEnv(
      {
        platform: "win32",
        home: "C:\\Users\\Alice\\.pots",
        root: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\pi-durable-bot",
        node: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => p === "C:\\Program Files\\nodejs\\npm.cmd",
      },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\r\n" } : { status: 0, stdout: "" }),
    );
    expect(detectLayout(win.env)).toBe("global");
    expect(npmOf(win.env, "global")).toBe("C:\\Program Files\\nodejs\\npm.cmd");
  });

  it("detects source checkout and other custom installs", () => {
    const src = makeEnv({ root: "/workspace/pi-durable-bot" });
    expect(detectLayout(src.env)).toBe("source");

    const other = makeEnv(
      { root: "/custom/prefix/node_modules/pi-durable-bot" },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "/usr/local/lib/node_modules\n" } : { status: 0, stdout: "" }),
    );
    expect(detectLayout(other.env)).toBe("other");
  });
});

describe("runUpdate", () => {
  it("reports up-to-date without installing or restarting service", () => {
    const { env, calls, lines } = makeEnv({ serviceKind: () => "launchd" }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.8\n" };
      return { status: 0, stdout: "" };
    });

    expect(runUpdate(env, { check: false })).toBe("current");
    expect(calls.map((c) => c.args[0])).toEqual(["view"]);
    expect(lines.some((l) => l.includes("Pots 0.9.8 is the newest version"))).toBe(true);
  });

  it("--check returns available without mutating anything when newer version exists", () => {
    const { env, calls, lines } = makeEnv({}, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
      return { status: 0, stdout: "" };
    });

    expect(runUpdate(env, { check: true })).toBe("available");
    expect(calls.map((c) => c.args[0])).toEqual(["view"]);
    expect(lines.some((l) => l.includes("0.9.9 is out; this is 0.9.8"))).toBe(true);
  });

  it("updates managed install via npm and restarts installed service", () => {
    const { env, calls, lines } = makeEnv({ serviceKind: () => "systemd --user" }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
      if (args[0] === "install") return { status: 0, stdout: "" };
      if (args[1] === "--version") return { status: 0, stdout: "pots 0.9.9\n" };
      if (args[1] === "service" && args[2] === "restart") return { status: 0, stdout: "" };
      return { status: 0, stdout: "" };
    });

    expect(runUpdate(env, { check: false })).toBe("updated");
    expect(calls).toEqual([
      { command: "/home/alice/.pots/node/bin/npm", args: ["view", "pi-durable-bot", "version", "--loglevel=error"], show: false },
      {
        command: "/home/alice/.pots/node/bin/npm",
        args: ["install", "--global", "--prefix", "/home/alice/.pots/node", "--no-audit", "--no-fund", "--loglevel=error", "pi-durable-bot@0.9.9"],
        show: true,
      },
      {
        command: "/home/alice/.pots/node/bin/node",
        args: ["/home/alice/.pots/node/lib/node_modules/pi-durable-bot/dist/cli/pots.js", "--version"],
        show: false,
      },
      {
        command: "/home/alice/.pots/node/bin/node",
        args: ["/home/alice/.pots/node/lib/node_modules/pi-durable-bot/dist/cli/pots.js", "service", "restart"],
        show: true,
      },
    ]);
    expect(lines.some((l) => l.includes("Updated Pots 0.9.8 to 0.9.9 (pots 0.9.9)"))).toBe(true);
  });

  it("updates global npm install without --prefix and notes when no service is installed", () => {
    const { env, calls, lines } = makeEnv(
      {
        root: "/opt/node/lib/node_modules/pi-durable-bot",
        node: "/opt/node/bin/node",
        exists: (p) => p === "/opt/node/bin/npm",
        serviceKind: () => undefined,
      },
      (_cmd, args) => {
        if (args[0] === "root") return { status: 0, stdout: "/opt/node/lib/node_modules\n" };
        if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
        if (args[0] === "install") return { status: 0, stdout: "" };
        if (args[1] === "--version") return { status: 0, stdout: "pots 0.9.9\n" };
        return { status: 0, stdout: "" };
      },
    );

    expect(runUpdate(env, { check: false })).toBe("updated");
    const installCall = calls.find((c) => c.args[0] === "install");
    expect(installCall?.args).toEqual(["install", "--global", "--no-audit", "--no-fund", "--loglevel=error", "pi-durable-bot@0.9.9"]);
    expect(calls.some((c) => c.args[1] === "service")).toBe(false);
    expect(lines.some((l) => l.includes("No service is installed"))).toBe(true);
  });

  it("falls back to install.sh --no-init on POSIX when native npm install fails, and installs botless system service", () => {
    const { env, calls, lines } = makeEnv(
      {
        platform: "linux",
        serviceKind: () => "systemd",
        exists: (p) => p === "/home/alice/.pots/bin/pots",
      },
      (cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
        if (args[0] === "install") return { status: 1, stdout: "" };
        if (cmd === "sh") return { status: 0, stdout: "" };
        if (cmd === "/home/alice/.pots/bin/pots" && args[0] === "--version") return { status: 0, stdout: "pots 0.9.9\n" };
        if (cmd === "/home/alice/.pots/bin/pots" && args[0] === "bot") return { status: 0, stdout: "" };
        if (cmd === "/home/alice/.pots/bin/pots" && args[0] === "service") return { status: 0, stdout: "" };
        return { status: 0, stdout: "" };
      },
    );

    expect(runUpdate(env, { check: false })).toBe("updated");
    const shCall = calls.find((c) => c.command === "sh");
    expect(shCall).toBeDefined();
    expect(shCall!.args.join(" ")).toContain("--no-init");
    expect(shCall!.args.join(" ")).toContain("POTS_NO_INIT=1");
    expect(calls.some((c) => c.command === "/home/alice/.pots/bin/pots" && c.args.join(" ") === "service install --system")).toBe(true);
    expect(lines.some((l) => l.includes("official installer"))).toBe(true);
  });

  it("falls back on non-global special layout and when npm view fails", () => {
    const special = makeEnv(
      {
        platform: "darwin",
        root: "/opt/custom/node_modules/pi-durable-bot",
        exists: (p) => p === "/home/alice/.pots/bin/pots",
      },
      (cmd, args) => {
        if (args[0] === "root") return { status: 0, stdout: "/usr/local/lib/node_modules\n" };
        if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
        if (cmd === "/home/alice/.pots/bin/pots" && args[0] === "--version") return { status: 0, stdout: "pots 0.9.9\n" };
        return { status: 0, stdout: "" };
      },
    );
    expect(runUpdate(special.env, { check: false })).toBe("updated");
    expect(special.calls.some((c) => c.command === "sh")).toBe(true);
    expect(special.calls.some((c) => c.args[0] === "install")).toBe(false);

    const viewFail = makeEnv({}, (_cmd, args) => (args[0] === "view" ? { status: 1, stdout: "" } : { status: 0, stdout: "" }));
    expect(runUpdate(viewFail.env, { check: false })).toBe("updated");
    expect(viewFail.calls.some((c) => c.command === "sh")).toBe(true);
  });

  it("supports Windows managed/global updates, PATH shim warnings, Task Scheduler restart, and install.ps1 fallback", () => {
    const managed = makeEnv(
      {
        platform: "win32",
        home: "C:\\Users\\Alice\\.pots",
        root: "C:\\Users\\Alice\\.pots\\node\\node_modules\\pi-durable-bot",
        node: "C:\\Users\\Alice\\.pots\\node\\node.exe",
        pathEnv: "C:\\OldGlobal;C:\\Windows\\System32",
        exists: (p) => p === "C:\\OldGlobal\\pots.cmd",
        serviceKind: () => "Task Scheduler",
      },
      (_cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
        if (args[0] === "install") return { status: 0, stdout: "" };
        if (args[1] === "--version") return { status: 0, stdout: "pots 0.9.9\r\n" };
        return { status: 0, stdout: "" };
      },
    );
    expect(runUpdate(managed.env, { check: false })).toBe("updated");
    expect(managed.calls[1]).toEqual({
      command: "C:\\Users\\Alice\\.pots\\node\\npm.cmd",
      args: ["install", "--global", "--prefix", "C:\\Users\\Alice\\.pots\\node", "--no-audit", "--no-fund", "--loglevel=error", "pi-durable-bot@0.9.9"],
      show: true,
    });
    expect(managed.calls[3]?.args).toEqual([
      "C:\\Users\\Alice\\.pots\\node\\node_modules\\pi-durable-bot\\dist\\cli\\pots.js",
      "service",
      "restart",
    ]);
    expect(managed.lines.some((l) => l.includes("not on PATH"))).toBe(true);
    expect(managed.lines.some((l) => l.includes("C:\\OldGlobal\\pots.cmd comes before"))).toBe(true);

    // Windows install.ps1 fallback and error detection when install.ps1 prints "Pots install:"
    const psFallback = makeEnv(
      {
        platform: "win32",
        home: "C:\\Users\\Alice\\.pots",
        root: "C:\\Users\\Alice\\.pots\\node\\node_modules\\pi-durable-bot",
        node: "C:\\Users\\Alice\\.pots\\node\\node.exe",
        exists: (p) => p === "C:\\Users\\Alice\\.pots\\bin\\pots.cmd",
      },
      (cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
        if (args[0] === "install") return { status: 1, stdout: "" };
        if (cmd === "powershell.exe") return { status: 0, stdout: "OK\n" };
        if (cmd === "C:\\Users\\Alice\\.pots\\bin\\pots.cmd" && args[0] === "--version") return { status: 0, stdout: "pots 0.9.9\r\n" };
        return { status: 0, stdout: "" };
      },
    );
    expect(runUpdate(psFallback.env, { check: false })).toBe("updated");
    const psCall = psFallback.calls.find((c) => c.command === "powershell.exe");
    expect(psCall?.args.join(" ")).toContain("$env:POTS_NO_INIT = '1'; irm https://pots.sh/install.ps1 | iex");

    const psFail = makeEnv(
      {
        platform: "win32",
        home: "C:\\Users\\Alice\\.pots",
        root: "C:\\Users\\Alice\\.pots\\node\\node_modules\\pi-durable-bot",
        node: "C:\\Users\\Alice\\.pots\\node\\node.exe",
      },
      (cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
        if (args[0] === "install") return { status: 1, stdout: "" };
        if (cmd === "powershell.exe") return { status: 0, stdout: "Pots install: winget failed\n" };
        return { status: 0, stdout: "" };
      },
    );
    expect(() => runUpdate(psFail.env, { check: false })).toThrow(/installer did not finish/);
  });

  it("gives actionable errors for source checkouts, service restart failures, and unsupported platforms", () => {
    const src = makeEnv({ root: "/workspace/pi-durable-bot" });
    expect(() => runUpdate(src.env, { check: false })).toThrow(/source checkout/);

    const restartFail = makeEnv({ serviceKind: () => "launchd" }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
      if (args[1] === "--version") return { status: 0, stdout: "pots 0.9.9\n" };
      if (args[1] === "service") return { status: 1, stdout: "" };
      return { status: 0, stdout: "" };
    });
    expect(() => runUpdate(restartFail.env, { check: false })).toThrow(/service did not start again/);

    const freebsd = makeEnv({ platform: "freebsd", root: "/custom/node_modules/pi-durable-bot" }, (_cmd, args) => {
      if (args[0] === "root") return { status: 0, stdout: "/usr/local/lib/node_modules\n" };
      if (args[0] === "view") return { status: 0, stdout: "0.9.9\n" };
      return { status: 0, stdout: "" };
    });
    expect(() => runUpdate(freebsd.env, { check: false })).toThrow(/not supported on freebsd/);
  });
});

describe("pots update CLI integration", () => {
  it("supports --help, --check exit codes (0 vs 2), and source-checkout error without touching ~/.pots", async () => {
    const fakeHome = join(temp, "pots-home");
    mkdirSync(fakeHome, { recursive: true });

    let servedVersion = pkgVersion;
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          name: "pi-durable-bot",
          "dist-tags": { latest: servedVersion },
          versions: { [servedVersion]: { name: "pi-durable-bot", version: servedVersion } },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const registry = `http://127.0.0.1:${port}`;

    try {
      const help = await runCli(["update", "--help"], { ...process.env, POTS_HOME: fakeHome });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("--check");

      servedVersion = pkgVersion;
      const current = await runCli(["update", "--check"], {
        ...process.env,
        POTS_HOME: fakeHome,
        npm_config_registry: registry,
      });
      expect(current.status).toBe(0);
      expect(current.stdout).toContain("newest version");

      servedVersion = "99.0.0";
      const available = await runCli(["update", "--check"], {
        ...process.env,
        POTS_HOME: fakeHome,
        npm_config_registry: registry,
      });
      expect(available.status).toBe(UPDATE_AVAILABLE);
      expect(available.stdout).toContain("99.0.0 is out");

      const sourceUpdate = await runCli(["update"], {
        ...process.env,
        POTS_HOME: fakeHome,
        npm_config_registry: registry,
      });
      expect(sourceUpdate.status).toBe(1);
      expect(sourceUpdate.stderr).toContain("source checkout");
    } finally {
      server.close();
    }
  });
});
