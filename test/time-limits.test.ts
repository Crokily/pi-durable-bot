import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WAIT_MS } from "./support/limits.ts";

const CLI = fileURLToPath(new URL("../scripts/time-limits.ts", import.meta.url));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function check(files: Record<string, string>): { status: number | null; lines: string[]; err: string } {
  const root = mkdtempSync(join(tmpdir(), "pots-time-limits-"));
  folders.push(root);
  for (const folder of ["src", "scripts", "test"]) mkdirSync(join(root, folder));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const { status, stderr } = spawnSync(process.execPath, [CLI], { cwd: root, encoding: "utf8", timeout: WAIT_MS });
  return { status, lines: stderr.split("\n").filter((line) => /^\S+:\d+: /.test(line)), err: stderr };
}

describe("a request in a channel's code", () => {
  const inChannel = (text: string) => check({ "src/channels/telegram/index.ts": text });

  it("fails the request that held up Telegram's sends, and says what to use", () => {
    const { status, lines, err } = inChannel(
      "export async function api(url: string, signal?: AbortSignal) {\n  return fetch(url, {\n    method: \"POST\",\n    ...(signal ? { signal } : {}),\n  });\n}\n",
    );
    expect(status).toBe(1);
    expect(lines).toEqual(["src/channels/telegram/index.ts:2: fetch without a time limit"]);
    expect(err).toContain("Use request() of src/core/request.ts: its signal must hold a time limit, within(ms) or either(within(ms), signal).");
  });

  it("fails the other ways to the same request, also in what channels share", () => {
    for (const text of [
      "const get = fetch;\nexport const a = () => get('x');\n",
      "export const a = () => globalThis.fetch('x');\n",
      "const { fetch: get } = globalThis;\nexport const a = () => get('x');\n",
      "export const a = { fetch };\n",
      "import { request } from 'node:https';\nexport const a = () => request('x');\n",
      "import https from 'https';\nexport const a = () => https.get('x');\n",
      "import { fetch as get } from 'undici';\nexport const a = () => get('x');\n",
    ]) {
      expect(inChannel(text), text).toMatchObject({ status: 1, lines: [expect.stringMatching(/without a time limit$/)] });
    }
    expect(check({ "src/core/ask.ts": "export const ask = () => fetch('x');\n" }).lines).toEqual(["src/core/ask.ts:1: fetch without a time limit"]);
  });

  it("fails a cast that calls a signal a time limit", () => {
    for (const signal of ["signal as TimeLimit", "signal as any", "signal as unknown as TimeLimit"]) {
      const { status, lines } = inChannel(`import { request, type TimeLimit } from "../../core/request.ts";\nexport const a = (signal: AbortSignal) => request("x", { signal: ${signal} });\n`);
      expect({ status, lines }, signal).toEqual({ status: 1, lines: ["src/channels/telegram/index.ts:2: a cast in place of a time limit"] });
    }
  });

  it("fails a call whose options or whose type errors hide that it has no limit", () => {
    const calling = (call: string) => inChannel(`import { download, request as ask } from "../../core/request.ts";\nexport const a = (options: any, signal: AbortSignal) =>\n  ${call};\n`).lines;
    for (const call of ['ask("x", {})', 'ask("x", {} as never)', 'ask("x", options)', 'ask("x", { ...options })', 'ask("x")']) {
      expect(calling(call), call).toEqual(["src/channels/telegram/index.ts:3: ask() whose signal is not written in the call"]);
    }
    expect(calling('download("X", "x", 5, options)')).toEqual(["src/channels/telegram/index.ts:3: download() whose signal is not written in the call"]);
    for (const off of ["// @ts-expect-error", "// @ts-ignore", "/* @ts-expect-error */"]) {
      expect(calling(`${off}\n  ask("x", { signal })`), off).toEqual(["src/channels/telegram/index.ts:3: a type error switched off in place of a time limit"]);
    }
    expect(inChannel('// @ts-nocheck\nimport { request } from "../../core/request.ts";\n\nexport const a = (signal: AbortSignal) => request("x", { signal });\n').lines).toEqual([
      "src/channels/telegram/index.ts:1: a type error switched off in place of a time limit",
    ]);
  });

  it("passes request() and what only has the name", () => {
    expect(
      inChannel(
        "import { createServer, type IncomingMessage } from 'node:http';\nimport { request, within } from '../../core/request.ts';\n" +
          "export class A {\n  #fetch = () => request('x', { signal: within(5) });\n  fetch() { return this.#fetch(); }\n}\n" +
          "export const inbox = { fetch: async () => createServer() };\nexport const b = (_: IncomingMessage) => inbox.fetch();\n",
      ),
    ).toEqual({ status: 0, lines: [], err: "" });
    expect(check({ "src/core/request.ts": "export const request = () => fetch('x');\n", "src/agent/models.ts": "export const a = () => fetch('x');\n" }).status).toBe(0);
  });
});
