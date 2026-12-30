import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WAIT_MS } from "./support/limits.ts";

const SCRIPTS = fileURLToPath(new URL("../scripts/", import.meta.url));
const lockfile = (imapflow: string, esbuild: string) =>
  JSON.stringify(
    {
      packages: {
        "node_modules/imapflow": { version: imapflow, resolved: `https://registry.npmjs.org/imapflow/-/imapflow-${imapflow}.tgz` },
        "node_modules/@esbuild/darwin-arm64": { version: esbuild, resolved: `https://registry.npmjs.org/@esbuild/darwin-arm64/-/darwin-arm64-${esbuild}.tgz`, os: ["darwin"] },
      },
    },
    null,
    2,
  );
const BEFORE = {
  "src/main.ts": 'export const mac = process.platform === "darwin";\nexport const port = 8080;\n',
  "src/bot/bot.ts": 'export const name = "Ada";\n',
  "src/cli/service.ts": 'export const manager = process.platform === "darwin" ? "launchd" : "systemd";\n',
  "src/bot/machine.ts": "export const cores = 8;\n",
  "src/channels/imessage/mac.ts": "export const AGAIN_MS = 2_000;\n",
  "src/channels/imessage/imsg.ts": 'export const command = "imsg";\n',
  "src/channels/imessage/photon.ts": "export const PAGE_SIZE = 200;\n",
  "AGENTS.md": "A pull request waits for macOS when it changes a file that names `darwin`.\n",
  "package-lock.json": lockfile("2.12.2", "0.25.0"),
};

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function write(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) rmSync(join(root, file));
    else {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  }
}

function macos(after: Record<string, string | null>, base = "main"): string | undefined {
  const root = mkdtempSync(join(tmpdir(), "pots-changes-"));
  folders.push(root);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "spec"));
  for (const script of ["changes.ts", "checks.ts", "docs.ts"]) copyFileSync(join(SCRIPTS, script), join(root, "scripts", script));
  write(root, { "package.json": '{ "type": "module" }\n', ...BEFORE });
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "before");
  git(root, "switch", "-q", "-c", "change");
  write(root, after);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "change");
  const { stdout } = spawnSync(process.execPath, ["scripts/changes.ts", base], { cwd: root, encoding: "utf8", timeout: WAIT_MS });
  return /^macos=(.*)$/m.exec(stdout)?.[1];
}

describe("whether a pull request's tests wait for macOS", () => {
  it("not for a file that does not name darwin, nor for a package of every system in package-lock.json", () => {
    expect(macos({ "src/bot/bot.ts": 'export const name = "Grace";\n' })).toBe("false");
    expect(macos({ "src/channels/telegram/index.ts": "export const limit = 4096;\n" })).toBe("false");
    expect(macos({ "src/bot/machine.ts": "export const cores = 16;\n" })).toBe("false");
    expect(macos({ "src/channels/imessage/photon.ts": "export const PAGE_SIZE = 100;\n" })).toBe("false");
    expect(macos({ "package-lock.json": lockfile("2.15.2", "0.25.0") })).toBe("false");
  });

  it("not for Markdown that names darwin", () => {
    expect(macos({ "src/bot/bot.ts": 'export const name = "Grace";\n', "AGENTS.md": "A pull request waits for macOS when a file names `darwin`.\n" })).toBe("false");
  });

  it("for a file that names darwin before or after the change, also on a line the change leaves alone", () => {
    expect(macos({ "src/main.ts": 'export const mac = process.platform === "darwin";\nexport const port = 8081;\n' })).toBe("true");
    expect(macos({ "src/cli/service.ts": 'export const manager = "systemd";\n' })).toBe("true");
    expect(macos({ "src/cli/service.ts": null })).toBe("true");
    expect(macos({ "src/bot/bot.ts": 'export const name = process.platform === "darwin" ? "Mac" : "Ada";\n' })).toBe("true");
  });

  it("for a file whose path names mac, macos or imsg, and for a line of package-lock.json that names darwin", () => {
    expect(macos({ "src/macos/lock.ts": "export const locked = false;\n" })).toBe("true");
    expect(macos({ "src/channels/imessage/mac.ts": "export const AGAIN_MS = 2_500;\n" })).toBe("true");
    expect(macos({ "src/channels/imessage/imsg.ts": 'export const command = "/opt/homebrew/bin/imsg";\n' })).toBe("true");
    expect(macos({ "test/imessage-mac.test.ts": "export const chats = 2;\n" })).toBe("true");
    expect(macos({ "package-lock.json": lockfile("2.12.2", "0.25.1") })).toBe("true");
  });

  it("always on main and in a release, which compare with nothing", () => {
    expect(macos({ "src/bot/bot.ts": 'export const name = "Grace";\n' }, "--all")).toBe("true");
  });
});
