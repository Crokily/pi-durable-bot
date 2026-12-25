import { readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { processRunning } from "./home.ts";
import { PACKAGE_NAME } from "./version.ts";

export const BUILDS = ".pots-builds";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** Node gives a program the real path of its files, so a build names itself without the link that leads to it: https://nodejs.org/api/cli.html#--preserve-symlinks-main */
export function throughLink(file: string, root = ROOT): string {
  return basename(dirname(root)) === BUILDS ? join(dirname(dirname(root)), PACKAGE_NAME, relative(root, file)) : file;
}

export const stageFor = (folder: string, pid = process.pid) => join(folder, BUILDS, `stage-${pid}`);

const stagePid = (name: string) => {
  const pid = /^stage-(\d+)$/.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
};

const removeAll = (builds: string, names: readonly string[]) => Promise.all(names.map((name) => rm(join(builds, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})));

export async function removeDeadStages(folder: string): Promise<void> {
  const builds = join(folder, BUILDS);
  const names = await readdir(builds).catch(() => []);
  await removeAll(
    builds,
    names.filter((name) => {
      const pid = stagePid(name);
      return pid !== undefined && (pid === process.pid || !processRunning(pid));
    }),
  );
}

export async function removeUnusedBuilds(root = ROOT): Promise<void> {
  const link = throughLink(root, root);
  const folder = dirname(link);
  if (basename(folder) !== "node_modules") return;
  await removeDeadStages(folder);
  const builds = join(folder, BUILDS);
  const names = await readdir(builds).catch(() => []);
  const current = await realpath(link).catch(() => undefined);
  if (current === undefined || names.some((name) => stagePid(name) !== undefined)) return;
  const used = [current, root].filter((dir) => basename(dirname(dir)) === BUILDS).map((dir) => basename(dir));
  await removeAll(
    builds,
    names.filter((name) => !used.includes(name)),
  );
}
