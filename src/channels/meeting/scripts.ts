import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KIT = fileURLToPath(new URL("../../../kit/meeting/", import.meta.url));

const kitScript = (name: string) => readFile(join(KIT, name), "utf8").catch(() => undefined);

const KIT_TILE = { body: "pots.webp", parts: "pots-parts.webp", tab: "pots-tab.webp" };
const TILE_BYTES = 20 * 1024 * 1024;

export interface Tile extends Partial<Record<keyof typeof KIT_TILE, string>> {
  readonly own?: string;
}

export async function tileOf(file: string | undefined, showPots: boolean): Promise<{ tile: Tile; why?: string }> {
  const kit = Object.fromEntries(await Promise.all(Object.entries(KIT_TILE).map(async ([part, name]) => [part, await readFile(join(KIT, name), "base64")]))) as Tile;
  const { tab, ...rest } = kit;
  const tile = showPots ? { ...rest, tab: tab! } : rest;
  if (file === undefined) return { tile };
  try {
    if ((await stat(file)).size > TILE_BYTES) throw new Error("it is larger than 20 MB");
    return { tile: { ...tile, own: await readFile(file, "base64") } };
  } catch (error) {
    return { tile, why: error instanceof Error ? error.message : String(error) };
  }
}

const hash = (script: string) => createHash("sha256").update(script).digest("hex").slice(0, 12);

export async function siteScripts(folder: string, host: string, setup: Record<string, unknown>): Promise<{ source: string; note?: string }> {
  if (!/^[\w.-]+$/.test(host)) throw new Error(`${host} is not the name of a site`);
  const name = `${host}.js`;
  const ours = await kitScript(name);
  const known = join(folder, "scripts.json");
  const seen = JSON.parse(await readFile(known, "utf8").catch(() => "{}")) as Record<string, string>;
  let own = await readFile(join(folder, name), "utf8").catch(() => undefined);
  let note: string | undefined;
  if (own !== undefined && ours !== undefined && seen[name] !== undefined && seen[name] !== hash(ours)) {
    const aside = `${name}.before-${hash(ours)}`;
    await rename(join(folder, name), join(folder, aside));
    own = undefined;
    note = `Pots brought a newer script for ${host}, so it is used now; your own copy is kept as meeting/${aside}`;
  }
  const site = own ?? ours;
  if (site === undefined) throw new Error(`Pots does not know the meetings of ${host}, only those of meet.google.com. A script for it can be meeting/${name} in your folder: docs/meetings.md says what it must do`);
  if (ours !== undefined && seen[name] !== hash(ours)) {
    await mkdir(folder, { recursive: true });
    await writeFile(known, JSON.stringify({ ...seen, [name]: hash(ours) }));
  }
  const numbers = await readFile(join(KIT, "voices.f16"), "base64");
  const kit = await Promise.all(["voices.js", "speech.js", "utterances.js", "moves.js", "seat.js"].map(kitScript));
  const parts = [`window.potsSetup = ${JSON.stringify(setup)};`, `window.potsVoiceNumbers = "${numbers}";`, ...kit, site];
  return { source: parts.join("\n"), ...(note ? { note } : {}) };
}
