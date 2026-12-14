import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopLayout } from "./rfb.ts";

/** A display in the VNC framebuffer, in pixels from its top left. No screen IDs, flags or names go to the page. */
export interface Display {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the bot needs to mark a control in the whole picture, without the VNC screen IDs or flags. */
export interface DesktopGeometry {
  desktop: { width: number; height: number };
  displays?: Display[];
}

export async function desktopGeometry(layout: DesktopLayout): Promise<DesktopGeometry> {
  const { width, height } = layout;
  return { desktop: { width, height }, displays: await desktopDisplays(layout) };
}

/** noVNC can request a new size for one screen. Even an unrecognised multi-screen layout must not become one. */
export function canResize(layout: DesktopLayout | null): boolean {
  return !!layout?.screens && Buffer.byteLength(layout.screens, "base64") === 16;
}

/** The displays need not fill the desktop, but their bounding box must be exactly the desktop VNC serves. */
function checked(layout: DesktopLayout, displays: Display[]): Display[] | undefined {
  if (displays.length < 2 || displays.length > 255) return;
  for (const d of displays) {
    if (![d.x, d.y, d.width, d.height].every(Number.isSafeInteger) || d.x < 0 || d.y < 0 || d.width <= 0 || d.height <= 0) return;
    if (displays.some((b) => b !== d && d.x < b.x + b.width && b.x < d.x + d.width && d.y < b.y + b.height && b.y < d.y + d.height)) return;
  }
  if (!displays.some((d) => d.x === 0) || !displays.some((d) => d.y === 0)) return;
  if (Math.max(...displays.map((d) => d.x + d.width)) !== layout.width || Math.max(...displays.map((d) => d.y + d.height)) !== layout.height) return;
  return displays.sort((a, b) => a.x - b.x || a.y - b.y);
}

// Screen Sharing can give just the size. Core Graphics has the arrangement (top left, in points) and AppKit the
// number of backing pixels per point on each display. Neither needs to read the screen or control an app.
const MAC_SCREENS = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
JSON.stringify(ObjC.unwrap($.NSScreen.screens).map(screen => {
  const id = ObjC.unwrap(screen.deviceDescription.objectForKey('NSScreenNumber'));
  const { origin, size } = $.CGDisplayBounds(id);
  return { x: origin.x, y: origin.y, width: size.width, height: size.height, scale: screen.backingScaleFactor };
}));`;

/** Match the Mac's layout to this framebuffer, not necessarily the desktop of the process that runs Pots. */
export function macDisplays(layout: DesktopLayout, screens: (Display & { scale: number })[]): Display[] | undefined {
  if (!Array.isArray(screens) || screens.length < 2 || screens.length > 255) return;
  if (screens.some((s) => !s || ![s.x, s.y, s.width, s.height, s.scale].every(Number.isSafeInteger) || s.width <= 0 || s.height <= 0 || s.scale < 1)) return;
  const left = Math.min(...screens.map((s) => s.x));
  const top = Math.min(...screens.map((s) => s.y));
  const points = screens.map((s) => ({ x: s.x - left, y: s.y - top, width: s.width, height: s.height }));
  const scale = screens[0]!.scale;
  if (screens.every((s) => s.scale === scale)) {
    return checked(layout, points.map((d) => ({ x: d.x * scale, y: d.y * scale, width: d.width * scale, height: d.height * scale })));
  }
  // A Retina screen next to a 1x screen: the shared edge moves by the full pixel width (or height) of the first
  // display. Screen Sharing keeps the offset along that edge in desktop coordinates. Don't extrapolate to chains.
  if (points.length !== 2) return;
  const pixels = points.map((p, i) => ({ x: p.x, y: p.y, width: p.width * screens[i]!.scale, height: p.height * screens[i]!.scale }));
  for (const i of [0, 1]) {
    const a = points[i]!;
    const b = points[1 - i]!;
    if (a.x === b.x + b.width && a.y < b.y + b.height && b.y < a.y + a.height) pixels[i]!.x = pixels[1 - i]!.width;
    else if (a.y === b.y + b.height && a.x < b.x + b.width && b.x < a.x + a.width) pixels[i]!.y = pixels[1 - i]!.height;
    else continue;
    return checked(layout, pixels);
  }
}

const execFileAsync = promisify(execFile);

/** Prefer the VNC server's ExtendedDesktopSize. A missing or uncertain layout leaves the page its overview. */
export async function desktopDisplays(layout: DesktopLayout): Promise<Display[] | undefined> {
  if (layout.screens !== undefined) {
    const bytes = Buffer.from(layout.screens, "base64");
    if (bytes.length % 16 !== 0 || bytes.length > 255 * 16) return;
    const screens: Display[] = [];
    for (let i = 0; i < bytes.length; i += 16) {
      screens.push({ x: bytes.readUInt16BE(i + 4), y: bytes.readUInt16BE(i + 6), width: bytes.readUInt16BE(i + 8), height: bytes.readUInt16BE(i + 10) });
    }
    return checked(layout, screens);
  }
  // connectVnc in rfb.ts only connects to 127.0.0.1; bot.json cannot name a different host.
  if (process.platform !== "darwin") return;
  try {
    const { stdout } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_SCREENS], { timeout: 1_500, maxBuffer: 16_384, killSignal: "SIGKILL" });
    return macDisplays(layout, JSON.parse(stdout));
  } catch {
    return undefined;
  }
}
