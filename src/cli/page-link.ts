import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Console, Effect } from "effect";
import { Prompt } from "effect/cli";
import { POTS_HOME } from "../core/home.ts";
import { type Download, downloaded } from "../pages/cloudflared.ts";
import { confirmWords, openBrowser } from "./ai.ts";
import { gatewayCall } from "./control.ts";
import { words } from "./words.ts";

const KEEP_MS = 10 * 60_000;

export function hasDesktop(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function openLink(url: string, home: string = POTS_HOME): string {
  const dir = join(home, "setup");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    if (!/^open-[\w-]+\.html$/.test(name)) continue;
    const file = join(dir, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > KEEP_MS) rmSync(file, { force: true });
    } catch {}
  }
  const file = join(dir, `open-${randomBytes(9).toString("base64url")}.html`);
  const href = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  writeFileSync(
    file,
    `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${href}"><title>Pots</title><a href="${href}">Pots</a>\n`,
    { mode: 0o600 },
  );
  openBrowser(pathToFileURL(file).href);
  return file;
}

export const onceDownloaded = <A extends { ok: boolean; code?: string }>(askForLink: Effect.Effect<A>) =>
  Effect.gen(function* () {
    for (;;) {
      const answer = yield* askForLink;
      if (answer.ok || answer.code !== "downloading") return answer;
      const addresses = yield* gatewayCall("GET", "/setup/address");
      const download = addresses.ok ? (addresses.result as { download?: Download }).download : undefined;
      if (download) yield* Console.log(words().tunnelDownloading(downloaded(download)));
    }
  });

export const offerLan = (lan: string | undefined, error: string) =>
  Effect.gen(function* () {
    if (!lan || process.stdin.isTTY !== true) return undefined;
    const w = words();
    yield* Console.log(w.linkFailed(error));
    return yield* Prompt.run(Prompt.Confirm({ message: w.useLan, initial: false, ...confirmWords(w) }));
  });

const UPPER_HALF_BLOCK = "\u2580";
const BLACK = 16;
const WHITE = 231;

export async function qrCode(url: string, colour = !process.env.NO_COLOR): Promise<string> {
  const { encode, renderUnicodeCompact } = await import("uqr");
  if (!colour) return renderUnicodeCompact(url, { border: 4 });
  const { data, size } = encode(url, { border: 4 });
  const dark = (x: number, y: number) => y < size && data[y]![x] === true;
  const shade = (on: boolean) => (on ? BLACK : WHITE);
  const lines: string[] = [];
  for (let y = 0; y < size; y += 2) {
    let line = "";
    for (let x = 0; x < size; x++) line += `\x1b[38;5;${shade(dark(x, y))};48;5;${shade(dark(x, y + 1))}m${UPPER_HALF_BLOCK}`;
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}
