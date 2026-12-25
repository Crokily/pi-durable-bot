import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILDS, holdBuild, removeUnusedBuilds, removeWhatDied, stageFor, throughLink } from "../src/core/builds.ts";
import { pause } from "./support/gateway.ts";

const PLACE = fileURLToPath(new URL("../src/cli/place.ts", import.meta.url));
const windows = process.platform === "win32";
const PARTS = 200;

let folder: string;
let link: string;
let stagePid: number;

beforeEach(() => {
  folder = join(realpathSync.native(mkdtempSync(join(tmpdir(), "pots-place-"))), "node_modules");
  link = join(folder, "pi-durable-bot");
  stagePid = 2_000_000_000;
});

afterEach(() => rmSync(dirname(folder), { recursive: true, force: true }));

function makePots(dir: string, version: string, starts = true): void {
  mkdirSync(join(dir, "dist", "cli"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-durable-bot", version }));
  writeFileSync(join(dir, "dist", "cli", "pots.js"), starts ? `console.log("pots v${version}");` : 'throw new Error("a file is missing");');
  for (let n = 0; n < PARTS; n++) writeFileSync(join(dir, "dist", `part-${n}.js`), version);
}

function stage(version: string, starts?: boolean): string {
  const path = stageFor(folder, ++stagePid);
  makePots(join(path, ...(windows ? [] : ["lib"]), "node_modules", "pi-durable-bot"), version, starts);
  return path;
}

const place = (path: string) => spawnSync(process.execPath, [PLACE, path], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });

function wholeVersion(dir = link): string {
  const versions = new Set(Array.from({ length: PARTS }, (_, n) => readFileSync(join(dir, "dist", `part-${n}.js`), "utf8")));
  versions.add((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version);
  expect([...versions]).toHaveLength(1);
  return [...versions][0]!;
}

const builds = () => (existsSync(join(folder, BUILDS)) ? readdirSync(join(folder, BUILDS)).sort() : []);

describe("a new Pots takes the place of the old one", () => {
  it("replaces npm's own folder with a link, and then only moves the link", () => {
    makePots(link, "1.0.0");
    expect(place(stage("1.0.1"))).toMatchObject({ status: 0, stderr: "" });
    expect([lstatSync(link).isSymbolicLink(), wholeVersion(), builds()]).toEqual([true, "1.0.1", ["1.0.1"]]);

    expect(place(stage("1.0.2")).status).toBe(0);
    expect([wholeVersion(), builds()]).toEqual(["1.0.2", ["1.0.1", "1.0.2"]]);
    expect(wholeVersion(join(folder, BUILDS, "1.0.1"))).toBe("1.0.1");
  });

  it("puts a fresh build of the same version in place of a damaged one", () => {
    place(stage("1.0.1"));
    rmSync(join(link, "dist", "part-7.js"));
    expect(place(stage("1.0.1")).status).toBe(0);
    expect([wholeVersion(), builds()]).toEqual(["1.0.1", ["1.0.1", "1.0.1-2"]]);
  });

  it("changes nothing when the new version does not start, and says why", () => {
    makePots(link, "1.0.0");
    const { status, stderr } = place(stage("1.0.1", false));
    expect(status).toBe(1);
    expect(stderr).toMatch(/the new Pots 1\.0\.1 does not start:[^]*a file is missing/);
    expect([wholeVersion(), builds()]).toEqual(["1.0.0", []]);
  });

  it.skipIf(windows)("changes nothing when the new Pots does not start from where it will be", () => {
    makePots(link, "1.0.0");
    const checkout = join(dirname(folder), "checkout");
    makePots(checkout, "1.0.1");
    const path = stage("1.0.1");
    const built = join(path, "lib", "node_modules", "pi-durable-bot");
    rmSync(built, { recursive: true });
    symlinkSync(relative(dirname(built), checkout), built, "dir");
    expect(place(path).status).toBe(1);
    expect([wholeVersion(), builds(), wholeVersion(checkout)]).toEqual(["1.0.0", [], "1.0.1"]);
  });

  it.skipIf(windows)("leaves a whole Pots wherever it is killed", { timeout: 120_000 }, async () => {
    place(stage("1.0.0"));
    const seen = new Set<string>();
    for (let n = 1; n <= 24; n++) {
      const before = wholeVersion();
      const child: ChildProcess = spawn(process.execPath, [PLACE, stage(`1.0.${n}`)], { stdio: "ignore" });
      const ended = new Promise((resolve) => child.once("exit", resolve));
      if (n % 4 !== 0) {
        const marks = [() => existsSync(join(folder, BUILDS, `1.0.${n}`)), () => realpathSync(link).endsWith(`1.0.${n}`), () => true];
        while (!marks[n % 4 === 3 ? 2 : (n % 4) - 1]!() && child.exitCode === null) await new Promise(setImmediate);
        if (n % 4 === 3) await pause(n * 12);
        child.kill("SIGKILL");
      }
      await ended;
      const now = wholeVersion();
      expect([before, `1.0.${n}`]).toContain(now);
      seen.add(now === before ? "old" : "new");
    }
    expect([...seen].sort()).toEqual(["new", "old"]);
  });
});

describe("what is beside Pots", () => {
  const isLive = () => stageFor(folder, process.ppid);

  it("goes when nothing uses it: not the build in use, not one a gateway runs from, not an update under way", async () => {
    for (const version of ["1.0.0", "1.0.1", "1.0.2"]) place(stage(version));
    stage("1.0.3");
    const running = join(folder, BUILDS, "1.0.1");
    mkdirSync(isLive());
    await removeUnusedBuilds(running);
    expect(builds()).toEqual(["1.0.0", "1.0.1", "1.0.2", basename(isLive())]);

    rmSync(isLive(), { recursive: true });
    await removeUnusedBuilds(running);
    expect([builds(), wholeVersion()]).toEqual([["1.0.1", "1.0.2"], "1.0.2"]);

    await removeUnusedBuilds(join(folder, BUILDS, "1.0.2"));
    expect(builds()).toEqual(["1.0.2"]);
  });

  it("stays while another gateway runs from it, such as one with a POTS_HOME of its own", async () => {
    for (const version of ["1.0.0", "1.0.1", "1.0.2"]) place(stage(version));
    const of = (pid: number, version: string) => `gateway-${pid}-${version}`;
    await holdBuild(join(folder, BUILDS, "1.0.0"));
    await holdBuild(join(folder, BUILDS, "1.0.1"));
    writeFileSync(join(folder, BUILDS, of(2_000_000_000, "1.0.0")), "");
    await removeUnusedBuilds(join(folder, BUILDS, "1.0.2"));
    expect(builds()).toEqual(["1.0.1", "1.0.2", of(process.pid, "1.0.1")]);
  });

  it("goes as a whole when npm put a folder of its own in the link's place", async () => {
    place(stage("1.0.1"));
    rmSync(link);
    makePots(link, "1.0.2");
    await removeUnusedBuilds(link);
    expect([builds(), wholeVersion()]).toEqual([[], "1.0.2"]);
  });

  it("stays as it is when no link says which build is in use", async () => {
    place(stage("1.0.1"));
    place(stage("1.0.2"));
    rmSync(link);
    await removeUnusedBuilds(join(folder, BUILDS, "1.0.1"));
    expect(builds()).toEqual(["1.0.1", "1.0.2"]);
  });

  it("is not looked for beside a Pots that npm did not install", async () => {
    const checkout = join(dirname(folder), "pi-durable-bot");
    const theirs = join(dirname(folder), BUILDS, "something");
    mkdirSync(theirs, { recursive: true });
    mkdirSync(checkout);
    await removeUnusedBuilds(checkout);
    expect(existsSync(theirs)).toBe(true);
  });

  it("loses the stages of updates that broke off, and keeps the builds", async () => {
    place(stage("1.0.1"));
    place(stage("1.0.2"));
    stage("1.0.3");
    await removeWhatDied(folder);
    expect(builds()).toEqual(["1.0.1", "1.0.2"]);
  });
});

it("names a file of a build by the link, which every version keeps", () => {
  const build = join(folder, BUILDS, "1.0.1");
  expect(throughLink(join(build, "dist", "cli", "pots.js"), build)).toBe(join(link, "dist", "cli", "pots.js"));
  expect(throughLink(join(link, "skills"), link)).toBe(join(link, "skills"));
});
