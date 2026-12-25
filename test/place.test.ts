import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeDeadStages, stageIn } from "../src/core/stage.ts";
import { pause } from "./support/gateway.ts";

const PLACE = fileURLToPath(new URL("../src/cli/place.ts", import.meta.url));
const windows = process.platform === "win32";
const PARTS = 200;
const NO_PROCESS = 2_000_000_000;

let folder: string;
let installed: string;
let stagePid: number;

beforeEach(() => {
  folder = join(realpathSync.native(mkdtempSync(join(tmpdir(), "pots-place-"))), "node_modules");
  installed = join(folder, "pi-durable-bot");
  stagePid = NO_PROCESS;
  makePots(installed, "1.0.0");
});

afterEach(() => rmSync(dirname(folder), { recursive: true, force: true }));

function makePots(dir: string, version: string, starts = true): void {
  mkdirSync(join(dir, "dist", "cli"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-durable-bot", version }));
  writeFileSync(join(dir, "dist", "cli", "pots.js"), starts ? `console.log("pots v${version}");` : 'throw new Error("a file is missing");');
  for (let n = 0; n < PARTS; n++) writeFileSync(join(dir, "dist", `part-${n}.js`), version);
}

const builtIn = (stage: string) => join(stage, ...(windows ? [] : ["lib"]), "node_modules", "pi-durable-bot");

function stage(version: string, starts?: boolean): string {
  const path = stageIn(folder, ++stagePid);
  makePots(builtIn(path), version, starts);
  return path;
}

const place = (path: string) => spawnSync(process.execPath, [PLACE, path], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });

function wholeVersion(dir = installed): string {
  const versions = new Set(Array.from({ length: PARTS }, (_, n) => readFileSync(join(dir, "dist", `part-${n}.js`), "utf8")));
  versions.add((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version);
  expect([...versions]).toHaveLength(1);
  return [...versions][0]!;
}

const beside = () => readdirSync(folder).filter((name) => name !== "pi-durable-bot");

describe("a new Pots takes the place of the old one", () => {
  it("is npm's own kind of folder there, and nothing is left beside it", () => {
    expect(place(stage("1.0.1"))).toMatchObject({ status: 0, stderr: "" });
    expect([lstatSync(installed).isDirectory(), wholeVersion(), beside()]).toEqual([true, "1.0.1", []]);
  });

  it("puts a whole one of the same version in place of a damaged one", () => {
    rmSync(join(installed, "dist", "part-7.js"));
    expect(place(stage("1.0.0")).status).toBe(0);
    expect([wholeVersion(), beside()]).toEqual(["1.0.0", []]);
  });

  it("changes nothing when the new version does not start, and says why", () => {
    const { status, stderr } = place(stage("1.0.1", false));
    expect(status).toBe(1);
    expect(stderr).toMatch(/the new Pots 1\.0\.1 does not start:[^]*a file is missing/);
    expect([wholeVersion(), beside()]).toEqual(["1.0.0", []]);
  });

  it.skipIf(windows)("changes nothing when npm made a link to the new version, which leads nowhere from the old one's place", () => {
    const checkout = join(dirname(folder), "checkout");
    makePots(checkout, "1.0.1");
    const path = stage("1.0.1");
    rmSync(builtIn(path), { recursive: true });
    symlinkSync(relative(dirname(builtIn(path)), checkout), builtIn(path), "dir");
    expect(place(path).status).toBe(1);
    expect([wholeVersion(), beside(), wholeVersion(checkout)]).toEqual(["1.0.0", [], "1.0.1"]);
  });

  it.runIf(windows)("changes nothing while a program has a file of the old one open, and says so", { timeout: 60_000 }, () => {
    const file = openSync(join(installed, "dist", "part-1.js"), "r");
    const { status, stderr } = place(stage("1.0.1"));
    closeSync(file);
    expect(status).toBe(1);
    expect(stderr).toContain("while a program has a file in it open");
    expect([wholeVersion(), beside()]).toEqual(["1.0.0", []]);
    expect(place(stage("1.0.1")).status).toBe(0);
    expect(wholeVersion()).toBe("1.0.1");
  });

  it("leaves a whole Pots wherever it is killed: in its place, or between the two moves both beside each other", { timeout: 120_000 }, async () => {
    const seen = new Set<string>();
    for (let n = 1; n <= 24; n++) {
      const before = wholeVersion();
      const path = stage(`1.0.${n}`);
      const child = spawn(process.execPath, [PLACE, path], { stdio: "ignore" });
      const ended = new Promise((resolve) => child.once("exit", resolve));
      if (n % 3 === 0) while (!existsSync(join(path, "old")) && child.exitCode === null) await new Promise(setImmediate);
      else await pause(n * 12);
      child.kill("SIGKILL");
      await ended;
      if (!existsSync(installed)) {
        expect([wholeVersion(join(path, "old")), wholeVersion(join(path, "new"))]).toEqual([before, `1.0.${n}`]);
        renameSync(join(path, "new"), installed);
      }
      const now = wholeVersion();
      expect([before, `1.0.${n}`]).toContain(now);
      seen.add(now === before ? "old" : "new");
    }
    expect([...seen].sort()).toEqual(["new", "old"]);
  });
});

it("removes the stages of updates that died, and leaves one under way and everything else in the folder", async () => {
  const underWay = stageIn(folder, process.ppid);
  stage("1.0.1");
  mkdirSync(underWay);
  mkdirSync(join(folder, ".pots-update-notes"));
  mkdirSync(join(folder, "typescript"));
  await removeDeadStages(folder);
  expect(beside().sort()).toEqual([relative(folder, underWay), ".pots-update-notes", "typescript"].sort());

  place(stage("1.0.2"));
  expect(beside()).toHaveLength(3);
});
