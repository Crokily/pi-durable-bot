import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { processRunning } from "./home.ts";

const STAGE = /^\.pots-update-(\d+)$/;

export const stageIn = (folder: string, pid = process.pid) => join(folder, `.pots-update-${pid}`);

export async function removeDeadStages(folder: string): Promise<void> {
  const names = await readdir(folder).catch(() => []);
  const dead = names.filter((name) => {
    const pid = Number(STAGE.exec(name)?.[1] ?? Number.NaN);
    return !Number.isNaN(pid) && (pid === process.pid || !processRunning(pid));
  });
  await Promise.all(dead.map((name) => rm(join(folder, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})));
}
