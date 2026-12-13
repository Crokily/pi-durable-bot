import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { POTS_HOME } from "../core/home.ts";
import { openBrowser } from "./ai.ts";

// How pots init and pots chat give a person a page: opened in this computer's browser, or printed with a QR code for
// another device.

/** Redirect files older than this are deleted at the next open. */
const KEEP_MS = 10 * 60_000;

/**
 * Whether a browser on this computer can show a page now: macOS and Windows, or Linux with a display; never over SSH,
 * where the person sits at another computer.
 */
export function hasDesktop(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * Open a link in this computer's browser through a file that only this user can read, which sends the browser on to
 * it, so the link's token never shows in the list of processes, where another user of the computer could read it.
 */
export function openLink(url: string, home: string = POTS_HOME): string {
  const dir = join(home, "setup");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    if (!/^open-[\w-]+\.html$/.test(name)) continue;
    const file = join(dir, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > KEEP_MS) rmSync(file, { force: true });
    } catch {
      // Gone meanwhile.
    }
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

/** A QR code of the link for a terminal, in characters that draw two rows each. */
export async function qrCode(url: string): Promise<string> {
  const { renderUnicodeCompact } = await import("uqr");
  return renderUnicodeCompact(url, { border: 1 });
}
