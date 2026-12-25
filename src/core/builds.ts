import { readdir, realpath, rm, writeFile } from "node:fs/promises";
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

const held = (name: string) => {
  const [, by, pid, build] = /^(stage|gateway)-(\d+)(?:-(.+))?$/.exec(name) ?? [];
  return by === undefined ? undefined : { by, pid: Number(pid), build };
};

const list = (folder: string) => readdir(join(folder, BUILDS)).catch(() => []);
const remove = (folder: string, names: readonly string[]) =>
  Promise.all(names.map((name) => rm(join(folder, BUILDS, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})));

export async function holdBuild(root = ROOT): Promise<void> {
  if (basename(dirname(root)) !== BUILDS) return;
  const folder = dirname(dirname(root));
  await remove(
    folder,
    (await list(folder)).filter((name) => held(name)?.pid === process.pid),
  );
  await writeFile(join(folder, BUILDS, `gateway-${process.pid}-${basename(root)}`), "").catch(() => {});
}

export async function removeWhatDied(folder: string): Promise<void> {
  const dead = (await list(folder)).filter((name) => {
    const hold = held(name);
    return hold !== undefined && (hold.pid === process.pid ? hold.by === "stage" : !processRunning(hold.pid));
  });
  await remove(folder, dead);
}

export async function removeUnusedBuilds(root = ROOT): Promise<void> {
  const link = throughLink(root, root);
  const folder = dirname(link);
  if (basename(folder) !== "node_modules") return;
  await removeWhatDied(folder);
  const names = await list(folder);
  const holds = names.flatMap((name) => held(name) ?? []);
  const current = await realpath(link).catch(() => undefined);
  if (current === undefined || holds.some(({ by }) => by === "stage")) return;
  const used = new Set([basename(current), basename(root), ...holds.map(({ build }) => build)]);
  await remove(
    folder,
    names.filter((name) => !held(name) && !used.has(name)),
  );
}
