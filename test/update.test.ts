import { spawn } from "node:child_process";
import { chmodSync, cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { detectInstall, npmForNode, parsePotsVersion, readGatewayVersion, runUpdate, type ExecResult, type GatewayVersionResult, type UpdateEnv } from "../src/cli/update.ts";

const temp = mkdtempSync(join(tmpdir(), "pots-update-test-"));
const repo = fileURLToPath(new URL("..", import.meta.url));
const potsCli = join(repo, "src", "cli", "pots.ts");
const pkgVersion = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;

afterAll(() => rmSync(temp, { recursive: true, force: true }));

function runCli(entry: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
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
  readonly nodeDir?: string;
}

function makeEnv(overrides: Partial<UpdateEnv> = {}, responder?: (command: string, args: readonly string[]) => ExecResult) {
  const calls: FakeCall[] = [];
  const lines: string[] = [];
  const env: UpdateEnv = {
    platform: "linux",
    home: "/home/alice/.pots",
    root: "/home/alice/.pots/node/lib/node_modules/pi-durable-bot",
    version: "0.9.11",
    node: "/home/alice/.pots/node/bin/node",
    exists: (path) => path === "/home/alice/.pots/node/bin/node",
    realpath: (path) => path,
    writable: () => true,
    exec: (command, args, options) => {
      calls.push({ command, args: [...args], show: Boolean(options?.show), ...(options?.nodeDir ? { nodeDir: options.nodeDir } : {}) });
      return responder ? responder(command, args) : { status: 0, stdout: "" };
    },
    say: (line) => lines.push(line),
    serviceInstalled: () => false,
    runningGateway: () => undefined,
    gatewayVersion: async () => ({ ok: true, version: "0.9.12" }),
    ...overrides,
  };
  return { env, calls, lines };
}

describe("parsePotsVersion", () => {
  it("extracts exact semver from pots --version output and rejects invalid strings", () => {
    expect(parsePotsVersion("pots v0.9.11\n")).toBe("0.9.11");
    expect(parsePotsVersion("pots 0.9.11\r\n")).toBe("0.9.11");
    expect(parsePotsVersion("0.10.0-beta.1")).toBe("0.10.0-beta.1");
    expect(parsePotsVersion("")).toBeUndefined();
    expect(parsePotsVersion("pots unknown")).toBeUndefined();
  });
});

describe("detectInstall", () => {
  it("detects managed ~/.pots/node installs on POSIX and Windows", () => {
    const posixManaged = makeEnv();
    expect(detectInstall(posixManaged.env)).toEqual({
      kind: "npm",
      layout: "managed",
      prefix: "/home/alice/.pots/node",
      npm: "/home/alice/.pots/node/bin/npm",
      node: "/home/alice/.pots/node/bin/node",
    });

    const winManaged = makeEnv({
      platform: "win32",
      home: "C:\\Users\\Alice\\.pots",
      root: "C:\\users\\alice\\.pots\\node\\node_modules\\pi-durable-bot",
      node: "C:\\Users\\Alice\\.pots\\node\\node.exe",
      exists: (path) => path === "C:\\Users\\Alice\\.pots\\node\\node.exe",
    });
    expect(detectInstall(winManaged.env)).toEqual({
      kind: "npm",
      layout: "managed",
      prefix: "C:\\Users\\Alice\\.pots\\node",
      npm: "C:\\Users\\Alice\\.pots\\node\\npm.cmd",
      node: "C:\\Users\\Alice\\.pots\\node\\node.exe",
    });
  });

  it("detects global npm installs with matching npm root -g on POSIX and Windows", () => {
    const posixGlobal = makeEnv(
      {
        root: "/opt/homebrew/lib/node_modules/pi-durable-bot",
        node: "/opt/homebrew/Cellar/node/26.9.0/bin/node",
        exists: (path) => path === "/opt/homebrew/Cellar/node/26.9.0/bin/npm",
      },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "/opt/homebrew/lib/node_modules\n" } : { status: 0, stdout: "" }),
    );
    expect(npmForNode(posixGlobal.env)).toBe("/opt/homebrew/Cellar/node/26.9.0/bin/npm");
    expect(detectInstall(posixGlobal.env)).toEqual({
      kind: "npm",
      layout: "global",
      prefix: "/opt/homebrew",
      npm: "/opt/homebrew/Cellar/node/26.9.0/bin/npm",
      node: "/opt/homebrew/Cellar/node/26.9.0/bin/node",
    });

    const winGlobal = makeEnv(
      {
        platform: "win32",
        home: "C:\\Users\\Alice\\.pots",
        root: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\pi-durable-bot",
        node: "C:\\Program Files\\nodejs\\node.exe",
        exists: (path) => path === "C:\\Program Files\\nodejs\\npm.cmd",
      },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\r\n" } : { status: 0, stdout: "" }),
    );
    expect(npmForNode(winGlobal.env)).toBe("C:\\Program Files\\nodejs\\npm.cmd");
    expect(detectInstall(winGlobal.env)).toEqual({
      kind: "npm",
      layout: "global",
      prefix: "C:\\Users\\Alice\\AppData\\Roaming\\npm",
      npm: "C:\\Program Files\\nodejs\\npm.cmd",
      node: "C:\\Program Files\\nodejs\\node.exe",
    });
  });

  it("distinguishes local project node_modules from global npm on POSIX and Windows", () => {
    const posixLocal = makeEnv(
      {
        root: "/home/alice/my-app/node_modules/pi-durable-bot",
        node: "/usr/local/bin/node",
        exists: (path) => path === "/usr/local/bin/npm",
      },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "/usr/local/lib/node_modules\n" } : { status: 0, stdout: "" }),
    );
    expect(detectInstall(posixLocal.env)).toEqual({ kind: "local", dir: "/home/alice/my-app" });

    const winLocal = makeEnv(
      {
        platform: "win32",
        home: "C:\\Users\\Alice\\.pots",
        root: "C:\\Users\\Alice\\my-app\\node_modules\\pi-durable-bot",
        node: "C:\\Program Files\\nodejs\\node.exe",
        exists: (path) => path === "C:\\Program Files\\nodejs\\npm.cmd",
      },
      (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\r\n" } : { status: 0, stdout: "" }),
    );
    expect(detectInstall(winLocal.env)).toEqual({ kind: "local", dir: "C:\\Users\\Alice\\my-app" });
  });

  it("detects source checkouts, pnpm, bun, yarn, and volta", () => {
    expect(detectInstall(makeEnv({ root: "/home/alice/src/pi-durable-bot" }).env)).toEqual({ kind: "source" });

    const linked = makeEnv({
      root: "/opt/node/lib/node_modules/pi-durable-bot",
      realpath: (path) => (path.includes("node_modules") ? "/home/alice/src/pi-durable-bot" : path),
    });
    expect(detectInstall(linked.env)).toEqual({ kind: "source" });

    const pnpmGlobal = makeEnv({
      root: "/home/alice/.local/share/pnpm/global/5/node_modules/pi-durable-bot",
      realpath: (path) => (path.endsWith("/pi-durable-bot") ? "/home/alice/.local/share/pnpm/global/5/.pnpm/pi-durable-bot@0.9.11/node_modules/pi-durable-bot" : path),
    });
    expect(detectInstall(pnpmGlobal.env)).toEqual({ kind: "pnpm", global: true });

    const pnpmLocal = makeEnv(
      {
        root: "/home/alice/app/node_modules/pi-durable-bot",
        realpath: (path) => (path.endsWith("/pi-durable-bot") ? "/home/alice/app/node_modules/.pnpm/pi-durable-bot@0.9.11/node_modules/pi-durable-bot" : path),
      },
      () => ({ status: 0, stdout: "/home/alice/.local/share/pnpm/global/5/node_modules\n" }),
    );
    expect(detectInstall(pnpmLocal.env)).toEqual({ kind: "pnpm", global: false, dir: "/home/alice/app" });

    const bunGlobal = makeEnv({
      root: "/home/alice/.bun/install/global/node_modules/pi-durable-bot",
      bun: true,
    });
    expect(detectInstall(bunGlobal.env)).toEqual({ kind: "bun", global: true });

    const yarnGlobal = makeEnv({
      root: "/home/alice/.config/yarn/global/node_modules/pi-durable-bot",
    });
    expect(detectInstall(yarnGlobal.env)).toEqual({ kind: "yarn", global: true });

    const volta = makeEnv({
      root: "/home/alice/.volta/tools/image/packages/pi-durable-bot/lib/node_modules/pi-durable-bot",
    });
    expect(detectInstall(volta.env)).toEqual({ kind: "volta" });
  });
});

describe("runUpdate", () => {
  it("reports already newest without installing or restarting service", async () => {
    const { env, calls, lines } = makeEnv({ serviceInstalled: () => true }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.11\n" };
      return { status: 0, stdout: "" };
    });

    await runUpdate(env);
    expect(calls).toEqual([
      {
        command: "/home/alice/.pots/node/bin/npm",
        args: ["view", "pi-durable-bot", "version", "--prefer-online", "--loglevel=error"],
        show: false,
        nodeDir: "/home/alice/.pots/node/bin",
      },
    ]);
    expect(lines.some((line) => line.includes("already the newest version"))).toBe(true);
  });

  it("skips reinstalling when the explicit target version matches the running version", async () => {
    const { env, calls, lines } = makeEnv();
    await runUpdate(env, "v0.9.11");
    expect(calls).toEqual([]);
    expect(lines.some((line) => line.includes("0.9.11 is already installed"))).toBe(true);
  });

  it("updates managed install with exact version and --prefer-online, restarts service, and confirms GET /version", async () => {
    const { env, calls, lines } = makeEnv(
      {
        serviceInstalled: () => true,
        gatewayVersion: async () => ({ ok: true, version: "0.9.12" }),
      },
      (_cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.12\n" };
        if (args[0] === "install") return { status: 0, stdout: "" };
        if (args[1] === "--version") return { status: 0, stdout: "pots v0.9.12\n" };
        if (args[1] === "service" && args[2] === "restart") return { status: 0, stdout: "" };
        return { status: 0, stdout: "" };
      },
    );

    await runUpdate(env);
    expect(calls).toEqual([
      {
        command: "/home/alice/.pots/node/bin/npm",
        args: ["view", "pi-durable-bot", "version", "--prefer-online", "--loglevel=error"],
        show: false,
        nodeDir: "/home/alice/.pots/node/bin",
      },
      {
        command: "/home/alice/.pots/node/bin/npm",
        args: [
          "install",
          "--global",
          "--prefix",
          "/home/alice/.pots/node",
          "--prefer-online",
          "--no-audit",
          "--no-fund",
          "--loglevel=error",
          "pi-durable-bot@0.9.12",
        ],
        show: true,
        nodeDir: "/home/alice/.pots/node/bin",
      },
      {
        command: "/home/alice/.pots/node/bin/node",
        args: ["/home/alice/.pots/node/lib/node_modules/pi-durable-bot/dist/cli/pots.js", "--version"],
        show: false,
        nodeDir: "/home/alice/.pots/node/bin",
      },
      {
        command: "/home/alice/.pots/node/bin/node",
        args: ["/home/alice/.pots/node/lib/node_modules/pi-durable-bot/dist/cli/pots.js", "service", "restart"],
        show: true,
        nodeDir: "/home/alice/.pots/node/bin",
      },
    ]);
    expect(lines.some((line) => line.includes("running gateway reports Pots 0.9.12"))).toBe(true);
  });

  it("updates global npm install to an explicit version and skips restart when no service is installed", async () => {
    const { env, calls, lines } = makeEnv(
      {
        root: "/opt/node/lib/node_modules/pi-durable-bot",
        node: "/opt/node/bin/node",
        exists: (path) => path === "/opt/node/bin/npm",
        serviceInstalled: () => false,
        runningGateway: () => 4321,
      },
      (_cmd, args) => {
        if (args[0] === "root") return { status: 0, stdout: "/opt/node/lib/node_modules\n" };
        if (args[0] === "install") return { status: 0, stdout: "" };
        if (args[1] === "--version") return { status: 0, stdout: "pots v0.9.15\n" };
        return { status: 0, stdout: "" };
      },
    );

    await runUpdate(env, "v0.9.15");
    expect(calls.some((call) => call.args[0] === "view")).toBe(false);
    expect(calls[1]).toEqual({
      command: "/opt/node/bin/npm",
      args: ["install", "--global", "--prefix", "/opt/node", "--prefer-online", "--no-audit", "--no-fund", "--loglevel=error", "pi-durable-bot@0.9.15"],
      show: true,
      nodeDir: "/opt/node/bin",
    });
    expect(calls.some((call) => call.args[1] === "service")).toBe(false);
    expect(lines.some((line) => line.includes("No service is installed") && line.includes("process 4321"))).toBe(true);
  });

  it("fails honestly on npm view or npm install failure without changing disk or restarting", async () => {
    const viewFail = makeEnv({ serviceInstalled: () => true }, () => ({ status: 1, stdout: "" }));
    await expect(runUpdate(viewFail.env)).rejects.toThrow(/Nothing was changed and the gateway was not restarted/);
    expect(viewFail.calls.some((call) => call.args[0] === "install" || call.args[1] === "service")).toBe(false);

    const installFail = makeEnv({ serviceInstalled: () => true }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.12\n" };
      if (args[0] === "install") return { status: 1, stdout: "" };
      return { status: 0, stdout: "" };
    });
    await expect(runUpdate(installFail.env)).rejects.toThrow(/npm failed to install pi-durable-bot@0.9\.12\. Nothing was changed and the gateway was not restarted\./);
    expect(installFail.calls.some((call) => call.args[1] === "service")).toBe(false);

    const readOnly = makeEnv({ serviceInstalled: () => true, writable: () => false });
    await expect(runUpdate(readOnly.env, "0.9.12")).rejects.toThrow(/Cannot write to.*Nothing was changed and the gateway was not restarted/);
    expect(readOnly.calls).toEqual([]);
  });

  it("fails honestly if disk pots --version does not match the target without restarting the gateway", async () => {
    const { env, calls } = makeEnv({ serviceInstalled: () => true }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.12\n" };
      if (args[0] === "install") return { status: 0, stdout: "" };
      if (args[1] === "--version") return { status: 0, stdout: "pots v0.9.11\n" };
      return { status: 0, stdout: "" };
    });

    await expect(runUpdate(env)).rejects.toThrow(/reported pots v0\.9\.11 instead of 0\.9\.12\. The gateway was not restarted\./);
    expect(calls.some((call) => call.args[1] === "service")).toBe(false);
  });

  it("fails honestly when service restart fails or GET /version does not confirm the new version", async () => {
    const restartFail = makeEnv({ serviceInstalled: () => true }, (_cmd, args) => {
      if (args[0] === "view") return { status: 0, stdout: "0.9.12\n" };
      if (args[0] === "install") return { status: 0, stdout: "" };
      if (args[1] === "--version") return { status: 0, stdout: "pots v0.9.12\n" };
      if (args[1] === "service" && args[2] === "restart") return { status: 1, stdout: "" };
      return { status: 0, stdout: "" };
    });
    await expect(runUpdate(restartFail.env)).rejects.toThrow(/Pots was updated to 0\.9\.12, but the service did not restart/);

    const staleGateway = makeEnv(
      {
        serviceInstalled: () => true,
        gatewayVersion: async () => ({ ok: true, version: "0.9.11" }),
      },
      (_cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.12\n" };
        if (args[0] === "install") return { status: 0, stdout: "" };
        if (args[1] === "--version") return { status: 0, stdout: "pots v0.9.12\n" };
        if (args[1] === "service" && args[2] === "restart") return { status: 0, stdout: "" };
        return { status: 0, stdout: "" };
      },
    );
    await expect(runUpdate(staleGateway.env)).rejects.toThrow(/Pots was updated to 0\.9\.12, but the running gateway reports 0\.9\.11 instead of 0\.9\.12/);

    const unreachableGateway = makeEnv(
      {
        serviceInstalled: () => true,
        gatewayVersion: async () => ({ ok: false, reason: "no gateway is running" }),
      },
      (_cmd, args) => {
        if (args[0] === "view") return { status: 0, stdout: "0.9.12\n" };
        if (args[0] === "install") return { status: 0, stdout: "" };
        if (args[1] === "--version") return { status: 0, stdout: "pots v0.9.12\n" };
        if (args[1] === "service" && args[2] === "restart") return { status: 0, stdout: "" };
        return { status: 0, stdout: "" };
      },
    );
    await expect(runUpdate(unreachableGateway.env)).rejects.toThrow(/Pots was updated to 0\.9\.12, but could not confirm the running gateway's version \(no gateway is running\)/);
  });

  it("prints the update command without running npm for source, pnpm, bun, yarn, volta, and local setups", async () => {
    const cases: Array<{ name: string; overrides: Partial<UpdateEnv>; responder?: (c: string, a: readonly string[]) => ExecResult; version?: string; expectCmd: RegExp }> = [
      {
        name: "source checkout",
        overrides: { root: "/home/alice/src/pi-durable-bot", serviceInstalled: () => true },
        expectCmd: /git pull && npm install && pots service restart/,
      },
      {
        name: "global pnpm",
        overrides: { root: "/home/alice/.local/share/pnpm/global/5/.pnpm/pi-durable-bot@0.9.11/node_modules/pi-durable-bot" },
        responder: () => ({ status: 0, stdout: "/home/alice/.local/share/pnpm/global/5/node_modules\n" }),
        version: "0.9.12",
        expectCmd: /pnpm add -g pi-durable-bot@0\.9\.12/,
      },
      {
        name: "global bun",
        overrides: { root: "/home/alice/.bun/install/global/node_modules/pi-durable-bot", bun: true },
        expectCmd: /bun add -g pi-durable-bot@latest/,
      },
      {
        name: "global yarn",
        overrides: { root: "/home/alice/.config/yarn/global/node_modules/pi-durable-bot" },
        expectCmd: /yarn global add pi-durable-bot@latest/,
      },
      {
        name: "volta",
        overrides: { root: "/home/alice/.volta/tools/image/packages/pi-durable-bot/lib/node_modules/pi-durable-bot" },
        expectCmd: /volta install pi-durable-bot@latest/,
      },
      {
        name: "local project",
        overrides: { root: "/home/alice/my-app/node_modules/pi-durable-bot" },
        responder: (_cmd, args) => (args[0] === "root" ? { status: 0, stdout: "/usr/local/lib/node_modules\n" } : { status: 0, stdout: "" }),
        expectCmd: /cd \/home\/alice\/my-app && npm install pi-durable-bot@latest/,
      },
    ];

    for (const item of cases) {
      const { env, calls } = makeEnv(item.overrides, item.responder);
      await expect(runUpdate(env, item.version)).rejects.toThrow(item.expectCmd);
      expect(calls.some((call) => call.args[0] === "view" || call.args[0] === "install")).toBe(false);
    }

    await expect(runUpdate(makeEnv().env, "not-a-version")).rejects.toThrow(/Invalid version/);
  });
});

describe("readGatewayVersion", () => {
  it("retries while the gateway is starting, then returns version or failure reason", async () => {
    let tries = 0;
    const ok: GatewayVersionResult = await readGatewayVersion(() => {
      tries++;
      return Effect.succeed(tries < 2 ? { ok: false, why: "starting" } : { ok: true, result: { version: "0.9.12" } });
    }, 5_000);
    expect(ok).toEqual({ ok: true, version: "0.9.12" });
    expect(tries).toBe(2);

    expect(await readGatewayVersion(() => Effect.succeed({ ok: false, why: "not-running" }), 100)).toEqual({
      ok: false,
      reason: "no gateway is running",
    });
    expect(await readGatewayVersion(() => Effect.succeed({ ok: false, why: "old" }), 100)).toEqual({
      ok: false,
      reason: "the running gateway does not answer GET /version",
    });
    expect(await readGatewayVersion(() => Effect.succeed({ ok: false, why: "refused", error: "denied" }), 100)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(await readGatewayVersion(() => Effect.succeed({ ok: false, why: "starting" }), 0)).toEqual({
      ok: false,
      reason: "the gateway did not finish starting its control endpoint",
    });
  });
});

describe("pots update CLI integration", () => {
  it("supports --help, invalid version, and source checkout command printing without touching ~/.pots", async () => {
    const fakeHome = join(temp, "cli-home");
    mkdirSync(fakeHome, { recursive: true });
    const env = { ...process.env, POTS_HOME: fakeHome };

    const help = await runCli(potsCli, ["update", "--help"], env);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("[<version>]");
    expect(help.stdout).not.toContain("--check");

    const invalid = await runCli(potsCli, ["update", "not-a-version"], env);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Invalid version");

    const source = await runCli(potsCli, ["update"], env);
    expect(source.status).toBe(1);
    expect(source.stderr).toContain("git pull && npm install");
  });

  it.skipIf(process.platform === "win32")("updates an isolated managed ~/.pots/node install end-to-end without touching ~/.pots", async () => {
    const fakeHome = join(temp, "managed-home");
    const modDir = join(fakeHome, "node", "lib", "node_modules", "pi-durable-bot");
    const binDir = join(fakeHome, "node", "bin");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(modDir, { recursive: true });
    cpSync(join(repo, "dist"), join(modDir, "dist"), { recursive: true });
    copyFileSync(join(repo, "package.json"), join(modDir, "package.json"));
    symlinkSync(join(repo, "node_modules"), join(modDir, "node_modules"));
    symlinkSync(process.execPath, join(binDir, "node"));

    const fakeNpm = join(binDir, "npm");
    writeFileSync(
      fakeNpm,
      `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '99.0.0\\n'
  exit 0
fi
if [ "$1" = "install" ]; then
  "${join(binDir, "node")}" -e 'const fs=require("node:fs"),p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));j.version="99.0.0";fs.writeFileSync(p,JSON.stringify(j));' "${join(modDir, "package.json")}"
  exit 0
fi
exit 1
`,
    );
    chmodSync(fakeNpm, 0o755);

    const entry = join(modDir, "dist", "cli", "pots.js");
    const updated = await runCli(entry, ["update"], { ...process.env, POTS_HOME: fakeHome });
    expect(updated.status).toBe(0);
    expect(updated.stdout).toContain(`Pots ${pkgVersion} (managed install in ${join(fakeHome, "node")}).`);
    expect(updated.stdout).toContain(`Updated Pots on disk from ${pkgVersion} to 99.0.0.`);
    expect(updated.stdout).toContain("No service is installed");

    const ver = await runCli(entry, ["--version"], { ...process.env, POTS_HOME: fakeHome });
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe("pots v99.0.0");
  });
});
