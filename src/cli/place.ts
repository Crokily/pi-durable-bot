import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { removeDeadStages } from "../core/stage.ts";
import { PACKAGE_NAME } from "../core/version.ts";

const windows = process.platform === "win32";
const FLUSHES_AT_ONCE = 32;
process.env.UV_THREADPOOL_SIZE ??= String(FLUSHES_AT_ONCE);

const inUse = (error: unknown) => windows && ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Windows refuses these for as long as a virus scanner reads a new file: https://github.com/isaacs/node-graceful-fs#improvements-over-fs-module */
async function patiently<T>(work: () => T | Promise<T>): Promise<T> {
  for (let left = 100; ; left--) {
    try {
      return await work();
    } catch (error) {
      if (left === 0 || !inUse(error)) throw error;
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

function checkItStarts(root: string): void {
  if (lstatSync(root).isSymbolicLink()) throw new Error("npm made a link to the new Pots, not a copy of it");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "dist", "cli", "pots.js"), "--version"], { encoding: "utf8", windowsHide: true });
  if (status !== 0 || stdout.trim() !== `pots v${version}`) throw new Error(`the new Pots ${version} does not start: ${(stderr || stdout).trim()}`);
}

async function swap(installed: string, ready: string, old: string): Promise<void> {
  const now = lstatSync(installed, { throwIfNoEntry: false });
  let kept = now !== undefined;
  try {
    if (kept) await patiently(() => renameSync(installed, old));
  } catch (error) {
    if (inUse(error)) throw new Error(`Windows does not move ${installed} while a program has a file in it open. Close that program, then update again.`);
    // In a container, a folder of the image cannot be renamed: https://docs.kernel.org/filesystems/overlayfs.html#renaming-directories
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    rmSync(installed, { recursive: true });
    kept = false;
  }
  try {
    await patiently(() => renameSync(ready, installed));
  } catch (error) {
    if (kept) await patiently(() => renameSync(old, installed));
    throw error;
  }
  if (kept && now?.isSymbolicLink()) unlinkSync(old);
}

const stage = resolve(process.argv[2]!);
const folder = dirname(stage);
const installed = join(folder, PACKAGE_NAME);
try {
  const built = join(stage, ...(windows ? [] : ["lib"]), "node_modules", PACKAGE_NAME);
  checkItStarts(built);
  await flush(built);
  const ready = join(stage, "new");
  await patiently(() => renameSync(built, ready));
  flushFolder(folder);
  await swap(installed, ready, join(stage, "old"));
  flushFolder(folder);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
if (existsSync(installed)) rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
await removeDeadStages(folder);
