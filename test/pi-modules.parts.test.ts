import type { Models } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

// A feature built on a module of pi that the package does not export, when a pi upgrade moved the module: the feature is
// off, and the gateway's output says so once. Prompt cache warming stands for the others.

type Line = { message: string; data?: Record<string, unknown> };

/** CacheWarming.open from fresh modules, so that what an earlier case said once does not hide what this one says. */
async function opener() {
  vi.resetModules();
  const { CacheWarming } = await import("../src/agent/warming.ts");
  const lines: Line[] = [];
  const log = (message: string, data?: Record<string, unknown>) => lines.push({ message, ...(data ? { data } : {}) });
  const open = (load?: () => Promise<unknown>) => CacheWarming.open({} as Models, () => "idle", () => true, log, load);
  return { CacheWarming, lines, open };
}

const off = (error: unknown) => [{ message: "prompt cache warming is off: what it needs of pi was not found", data: { pi: expect.stringMatching(/^\d+\.\d+\.\d+/), error } }];

describe("pi's modules that pi does not export", () => {
  it("says nothing when the module is there", async () => {
    const { CacheWarming, lines, open } = await opener();
    expect(await open()).toBeInstanceOf(CacheWarming);
    expect(lines).toEqual([]);
  });

  it("turns the feature off with one line when the module has no such export, once per process", async () => {
    const { lines, open } = await opener();
    expect(await open(async () => ({}))).toBeUndefined();
    expect(lines).toEqual(off("pi's core/cache-warmer.js has no CacheWarmer"));
    // Every bot opens it; the next ones say nothing more.
    expect(await open(async () => ({}))).toBeUndefined();
    expect(lines).toHaveLength(1);
  });

  it("turns the feature off with one line when the module is not found, with the first line of the error only", async () => {
    const { lines, open } = await opener();
    expect(await open(() => import(new URL("./no-such-module.js", import.meta.url).href))).toBeUndefined();
    expect(lines).toEqual(off(expect.stringContaining("no-such-module.js")));
    expect(await open(() => Promise.reject(new Error("Cannot find module 'x'\nRequire stack:\n- /a/b.js")))).toBeUndefined();
    expect(lines).toHaveLength(1);
    const { lines: fresh, open: openFresh } = await opener();
    expect(await openFresh(() => Promise.reject(new Error("Cannot find module 'x'\nRequire stack:\n- /a/b.js")))).toBeUndefined();
    expect(fresh).toEqual(off("Cannot find module 'x'"));
  });
});
