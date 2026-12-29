import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginning, Life, START } from "./support/life.ts";

let root: string;
let folders = 0;
const folder = () => join(root, String(folders++));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pots-stops-"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: START });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe.each([
  ["can", true],
  ["cannot", false],
])("three people write to a bot, on an app that %s tell whether a message arrived", (_, canLook) => {
  it("answers and logs each message once, wherever in its work it was stopped", async () => {
    const calm = new Life(beginning(folder()), { canLook, folderForMoment: folder });
    expect(await calm.live()).toEqual([]);

    const wrong: Record<string, string[]> = {};
    for (const [index, moment] of calm.moments.entries()) {
      vi.setSystemTime(moment.now + 5_000);
      const problems = await new Life(moment, { canLook }).live();
      if (problems.length) wrong[`stopped at moment ${index} of ${calm.moments.length}`] = problems;
      rmSync(moment.dir, { recursive: true, force: true });
    }
    expect(calm.moments.length).toBeGreaterThan(50);
    expect(wrong).toEqual({});
  });

  it("answers and logs each message once, whichever write of the bot the database did not take", async () => {
    const calm = new Life(beginning(folder()), { canLook });
    expect(await calm.live()).toEqual([]);

    const wrong: Record<string, string[]> = {};
    for (const { call, sql } of calm.writes) {
      vi.setSystemTime(START);
      const from = beginning(folder());
      const problems = await new Life(from, { canLook, failingCall: call }).live();
      if (problems.length) wrong[`call ${call} failed: ${sql}`] = problems;
      rmSync(from.dir, { recursive: true, force: true });
    }
    expect(calm.writes.length).toBeGreaterThan(50);
    expect(wrong).toEqual({});
  });
});
