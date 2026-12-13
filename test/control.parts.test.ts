import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ControlServer } from "../src/bot/control.ts";
import { socketAddress } from "../src/core/home.ts";

// A control endpoint on its own: where its socket goes, who may use it, and what a failed start leaves.

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-control-"));
  dirs.push(dir);
  return dir;
};
const unix = process.platform !== "win32";

describe("a control endpoint", () => {
  it.runIf(unix)("has its socket in its folder, or in the temporary directory for a folder too deep for a socket's path", () => {
    const dir = temp();
    expect(socketAddress(dir, "gateway.sock")).toBe(join(dir, "gateway.sock"));
    const deep = join(dir, "a".repeat(60), "b".repeat(60));
    const address = socketAddress(deep, "gateway.sock");
    expect(address.startsWith(tmpdir())).toBe(true);
    expect(Buffer.byteLength(address)).toBeLessThan(104);
    expect(socketAddress(deep, "gateway.sock")).toBe(address);
    expect(socketAddress(join(deep, "c"), "gateway.sock")).not.toBe(address);
  });

  it.runIf(unix)("answers on a socket only its owner can use, also in a deep folder", async () => {
    const deep = join(temp(), "a".repeat(60), "b".repeat(60));
    mkdirSync(deep, { recursive: true });
    const path = socketAddress(deep, "gateway.sock");
    const server = new ControlServer(path, { "GET /version": async () => ({ version: "1" }) });
    await server.start();
    try {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const answer = await new Promise<string>((resolve, reject) => {
        const req = request({ socketPath: path, method: "GET", path: "/version" }, (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          res.on("end", () => resolve(text));
        });
        req.on("error", reject);
        req.end();
      });
      expect(JSON.parse(answer)).toEqual({ ok: true, result: { version: "1" } });
    } finally {
      await server.stop();
    }
    expect(existsSync(path)).toBe(false);
  });

  it.runIf(unix)("leaves nothing listening or on disk, and the process's umask as it was, when it cannot start", async () => {
    const before = process.umask();
    const path = join(temp(), "missing", "gateway.sock");
    await expect(new ControlServer(path, {}).start()).rejects.toThrow();
    expect(process.umask()).toBe(before);
    expect(existsSync(path)).toBe(false);
  });

  it("says the kind of a failure the caller acts on", async () => {
    const dir = temp();
    const path = socketAddress(dir, "control.sock");
    const server = new ControlServer(path, {
      "POST /link": async () => {
        throw Object.assign(new Error("the Cloudflare Quick Tunnel had no address"), { controlCode: "address" });
      },
    });
    await server.start();
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        const req = request({ socketPath: path, method: "POST", path: "/link" }, (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          res.on("end", () => resolve(text));
        });
        req.on("error", reject);
        req.end();
      });
      expect(JSON.parse(answer)).toEqual({ ok: false, error: "the Cloudflare Quick Tunnel had no address", code: "address" });
    } finally {
      await server.stop();
    }
  });
});
