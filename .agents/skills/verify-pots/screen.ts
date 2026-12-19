// The shared desktop's Chrome, where a person is signed in to Slack, Discord and others: open a window of the run's
// own, take screenshots of it, close it. Other agents use the same screen, so the run touches only its own windows.
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { fail, save, type Flags, type Run } from "./lib.ts";

const DISPLAY = process.env.POTS_VERIFY_DISPLAY ?? ":0";
const CHROME = process.env.POTS_VERIFY_CHROME ?? "google-chrome";

function x(command: string, args: string[]): string {
  return execFileSync(command, args, { env: { ...process.env, DISPLAY }, encoding: "utf8", timeout: 20_000 }).trim();
}

function chromeWindows(): string[] {
  try {
    return x("xdotool", ["search", "--onlyvisible", "--class", "google-chrome"]).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function open(run: Run, url: string): Promise<void> {
  const before = new Set(chromeWindows());
  spawn(CHROME, ["--new-window", url], { env: { ...process.env, DISPLAY }, detached: true, stdio: "ignore" }).unref();
  let window: string | undefined;
  for (let i = 0; i < 50 && !window; i++) {
    await new Promise((done) => setTimeout(done, 200));
    window = chromeWindows().find((id) => !before.has(id));
  }
  if (!window) fail("no new Chrome window came: is Chrome running on the display?");
  run.windows.push(window);
  save(run);
  x("xdotool", ["windowactivate", "--sync", window]);
  console.log(window);
}

function shot(run: Run, name: string, window: string | undefined): void {
  const id = window ?? run.windows.at(-1);
  if (!id) fail("no window of this run: screen <id> open <url>");
  const geometry = x("xdotool", ["getwindowgeometry", "--shell", id]);
  const value = (key: string) => Number(new RegExp(`^${key}=(\\d+)`, "m").exec(geometry)![1]);
  x("xdotool", ["windowactivate", "--sync", id]);
  const file = join(run.evidence, name.endsWith(".png") ? name : `${name}.png`);
  // The part of the window on the screen: a maximized window's frame can reach past the screen's edge.
  const [screenWidth, screenHeight] = x("xdotool", ["getdisplaygeometry"]).split(" ").map(Number) as [number, number];
  const [left, top] = [Math.max(0, value("X")), Math.max(0, value("Y"))];
  const size = `${Math.min(value("WIDTH"), screenWidth - left)}x${Math.min(value("HEIGHT"), screenHeight - top)}`;
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "x11grab", "-video_size", size, "-i", `${DISPLAY}+${left},${top}`, "-frames:v", "1", file], { timeout: 30_000 });
  console.log(file);
}

export function closeWindows(run: Run): void {
  for (const id of run.windows) {
    try {
      x("xdotool", ["windowclose", id]);
    } catch {
      // closed already
    }
  }
  run.windows = [];
  save(run);
}

export async function screen(run: Run, args: string[], flags: Flags): Promise<void> {
  if (args[0] === "open" && args[1]) await open(run, args[1]);
  else if (args[0] === "shot" && args[1]) shot(run, args[1], flags.one("window"));
  else if (args[0] === "close") closeWindows(run);
  else fail("screen <id> open <url>|shot <name> [--window <id>]|close");
}
