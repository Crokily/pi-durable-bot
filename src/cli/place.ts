import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { removeUnusedBuilds } from "../core/builds.ts";
import { PACKAGE_NAME } from "../core/version.ts";

const windows = process.platform === "win32";
const FLUSHES_AT_ONCE = 32;
process.env.UV_THREADPOOL_SIZE ??= String(FLUSHES_AT_ONCE);

/** Windows refuses these for as long as a virus scanner reads a new file: https://github.com/isaacs/node-graceful-fs#improvements-over-fs-module */
async function patiently<T>(work: () => T | Promise<T>): Promise<T> {
  for (let left = windows ? 100 : 0; ; left--) {
    try {
      return await work();
    } catch (error) {
      if (left === 0 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await sleep(100);
    }
  }
}

function flushFolder(folder: string): void {
  if (windows) return;
  const file = openSync(folder, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

async function flush(root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).values();
  await Promise.all(
    Array.from({ length: FLUSHES_AT_ONCE }, async () => {
      for (const entry of files) {
        const file = await patiently(() => open(join(entry.parentPath, entry.name), windows ? "r+" : "r"));
        try {
          await file.sync();
        } finally {
          await file.close();
        }
      }
    }),
  );
  for (const entry of entries) if (entry.isDirectory()) flushFolder(join(entry.parentPath, entry.name));
  flushFolder(root);
}

function checkItStarts(root: string, version: string): void {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "dist", "cli", "pots.js"), "--version"], { encoding: "utf8", windowsHide: true });
  if (status !== 0 || stdout.trim() !== `pots v${version}`) throw new Error(`the new Pots ${version} does not start: ${(stderr || stdout).trim()}`);
}

function freeName(folder: string, name: string): string {
  for (let n = 1; ; n++) {
    const path = join(folder, n === 1 ? name : `${name}-${n}`);
    if (!existsSync(path)) return path;
  }
}

async function moveLink(link: string, build: string, stage: string): Promise<void> {
  const next = join(stage, "next");
  symlinkSync(windows ? build : relative(dirname(link), build), next, "junction");
  const now = lstatSync(link, { throwIfNoEntry: false });
  if (!now || (now.isSymbolicLink() && !windows)) return renameSync(next, link);
  const old = join(stage, "old");
  try {
    await patiently(() => renameSync(link, old));
  } catch (error) {
    // In a container, a folder of the image cannot be renamed: https://docs.kernel.org/filesystems/overlayfs.html#renaming-directories
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    rmSync(link, { recursive: true });
    return renameSync(next, link);
  }
  try {
    await patiently(() => renameSync(next, link));
  } catch (error) {
    await patiently(() => renameSync(old, link));
    throw error;
  }
  if (now.isSymbolicLink()) unlinkSync(old);
}

const linkOf = (stage: string) => join(dirname(dirname(stage)), PACKAGE_NAME);

async function place(stage: string): Promise<void> {
  const builds = dirname(stage);
  const built = join(stage, ...(windows ? [] : ["lib"]), "node_modules", PACKAGE_NAME);
  const { version } = JSON.parse(readFileSync(join(built, "package.json"), "utf8")) as { version: string };
  const build = freeName(builds, version);
  await patiently(() => renameSync(built, build));
  try {
    checkItStarts(build, version);
    await flush(build);
  } catch (error) {
    rmSync(build, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
  flushFolder(builds);
  await moveLink(linkOf(stage), build, stage);
  flushFolder(dirname(builds));
}

const stage = resolve(process.argv[2]!);
try {
  await place(stage);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
if (existsSync(linkOf(stage))) {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  await removeUnusedBuilds(dirname(linkOf(stage)));
}
