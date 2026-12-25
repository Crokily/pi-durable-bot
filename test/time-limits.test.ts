import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_MS, WAIT_MS } from "./support/limits.ts";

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
    expect(lines).toEqual(["src/channels/telegram/index.ts:2: a bare fetch, which can wait without end"]);
    expect(err).toContain("Use request() of src/core/request.ts, whose signal must hold a time limit: within(ms) or either(within(ms), signal).");
  });

  it("passes request(), a method with the name, and code outside the channels", () => {
    expect(
      inChannel(
        "import { request, within } from '../../core/request.ts';\nexport class A {\n  #fetch = () => request('x', { signal: within(5) });\n  fetch() { return this.#fetch(); }\n}\nexport const b = (inbox: A) => inbox.fetch();\n",
      ),
    ).toEqual({ status: 0, lines: [], err: "" });
    expect(check({ "src/core/request.ts": "export const request = () => fetch('x');\n", "src/agent/models.ts": "export const a = () => fetch('x');\n" }).status).toBe(0);
    expect(check({ "src/core/ask.ts": "export const ask = () => fetch('x');\n" }).status).toBe(1);
  });
});

describe("a limit that a test gives a slow computer", () => {
  const inTest = (...lines: string[]) => check({ "test/kit.browser.test.ts": `${lines.join("\n")}\n` });

  it("fails the limits that made CI red, and says to leave them out", () => {
    const { status, lines, err } = inTest(
      'describe.skipIf(!path)("the page helper in a browser", { timeout: 15_000 }, () => {',
      "  beforeAll(async () => {",
      "    chrome = await startChrome(path);",
      "  }, 30_000);",
      '  it("draws a line chart of 50,000 rows", { timeout: 20_000 }, async () => {',
      '    await vi.waitFor(() => expect(stored).toContain("update:1003"), { timeout: 5_000 });',
      '    await waitFor(() => !running(left.pid!), { what: "the left tunnel to stop", timeout: 5_000 });',
      "  });",
      "});",
    );
    expect(status).toBe(1);
    expect(lines).toEqual([
      "test/kit.browser.test.ts:1: 15000 ms for describe, less than TEST_MS",
      "test/kit.browser.test.ts:4: 30000 ms for beforeAll, less than TEST_MS",
      "test/kit.browser.test.ts:5: 20000 ms for it, less than TEST_MS",
      "test/kit.browser.test.ts:6: 5000 ms for waitFor, less than WAIT_MS",
      "test/kit.browser.test.ts:7: 5000 ms for waitFor, less than WAIT_MS",
    ]);
    expect(err).toContain("Leave it out: test/support/patience.ts gives WAIT_MS or TEST_MS of test/support/limits.ts.");
  });

  it("fails the limit after the test, for a table of cases and for a poll", () => {
    for (const text of ["it('x', async () => {}, 5_000);", "it.each([1])('x', async () => {}, 5_000);", "await vi.waitUntil(() => done, 5_000);", "await expect.poll(() => done, { timeout: 5_000 }).toBe(true);"]) {
      expect(inTest(text), text).toMatchObject({ status: 1, lines: [expect.stringMatching(/, less than (?:TEST|WAIT)_MS$/)] });
    }
  });

  it("passes a wait as long as the shared one, and what is no limit on the test", () => {
    expect(
      inTest(
        "it('x', { timeout: 120_000 }, async () => {});",
        "await waitFor(() => done, { what: 'the end', timeout: WAIT_MS });",
        "await connect({ timeout: 300 });",
      ),
    ).toEqual({ status: 0, lines: [], err: "" });
  });

  it("is the shared one where a test names none, for its hooks and polls too", ({ task }) => {
    const { config } = (globalThis as unknown as { __vitest_worker__: { config: { hookTimeout: number; expect: { poll?: { timeout?: number } } } } }).__vitest_worker__;
    expect({ test: task.timeout, hook: config.hookTimeout, poll: config.expect.poll?.timeout }).toEqual({ test: TEST_MS, hook: TEST_MS, poll: WAIT_MS });
  });
});
