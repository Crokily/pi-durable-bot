import type { Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { CacheWarming } from "../src/agent/warming.ts";

// A feature built on a module of pi that the package does not export, when a pi upgrade moved the module: the feature is
// off, and the gateway's output says so once. Prompt cache warming stands for the others.

const models = {} as Models;
const open = (log: (message: string, data?: Record<string, unknown>) => void, load?: () => Promise<unknown>) =>
  CacheWarming.open(models, () => "idle", () => true, log, load);

describe("pi's modules that pi does not export", () => {
  it("turns a feature off with one line when its module or export is not found, and says nothing when it is there", async () => {
    const lines: { message: string; data?: Record<string, unknown> }[] = [];
    const log = (message: string, data?: Record<string, unknown>) => lines.push({ message, data });

    expect(await open(log)).toBeInstanceOf(CacheWarming);
    expect(lines).toEqual([]);

    expect(await open(log, async () => ({}))).toBeUndefined();
    expect(lines).toEqual([
      {
        message: "prompt cache warming is off: what it needs of pi was not found",
        data: { pi: expect.stringMatching(/^\d+\.\d+\.\d+/), error: "pi's core/cache-warmer.js has no CacheWarmer" },
      },
    ]);

    // Once per process: every bot opens it, and the next ones say nothing more.
    expect(await open(log, () => import(new URL("./no-such-module.js", import.meta.url).href))).toBeUndefined();
    expect(lines).toHaveLength(1);
  });
});
