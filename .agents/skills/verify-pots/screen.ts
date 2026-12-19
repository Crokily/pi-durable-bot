// The shared desktop's Chrome, where a person is signed in to Slack, Discord and others: open a window of the run's
// own, take screenshots of it, close it. Other agents use the same screen, so the run touches only its own windows.
// The run's window is an app window (--app): one page, no tabs, so a link that anyone else opens in this Chrome goes
// to a window with tabs, never into the run's window or its screenshots.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { evidenceFile, fail, save, type Flags, type Run } from "./lib.ts";

const DISPLAY = process.env.POTS_VERIFY_DISPLAY ?? ":0";
const CHROME = process.env.POTS_VERIFY_CHROME ?? "google-chrome";

function x(command: string, args: string[]): string {
  return execFileSync(command, args, { env: { ...process.env, DISPLAY }, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function titled(tag: string): string | undefined {
  try {
    return x("xdotool", ["search", "--onlyvisible", "--name", tag]).split("\n").find(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * The window opens on a local page whose title is a tag that only this command knows, and goes on to the URL once the
 * command has found it by that title. So a window that another agent opens at the same moment is never taken for it.
 */
async function open(run: Run, url: string): Promise<void> {
  const tag = `pots-verify-${randomUUID()}`;
  let found = () => {};
  const go = new Promise<void>((done) => (found = done));
  let sent = () => {};
  const gone = new Promise<void>((done) => (sent = done));
  const server = createServer((req, res) => {
    if (req.url === "/go") void go.then(() => res.end(url, sent));
    else res.setHeader("content-type", "text/html").end(`<title>${tag}</title><script>fetch("/go").then((r) => r.text()).then((url) => location.replace(url))</script>`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  spawn(CHROME, [`--app=http://127.0.0.1:${(server.address() as AddressInfo).port}/`], { env: { ...process.env, DISPLAY }, detached: true, stdio: "ignore" }).unref();
  let window: string | undefined;
  for (let i = 0; i < 100 && !window; i++) {
    await new Promise((done) => setTimeout(done, 200));
    window = titled(tag);
  }
  if (!window) {
    server.close();
    server.closeAllConnections();
    fail(`no Chrome window titled ${tag} came: is Chrome running on the display?`);
  }
  run.windows.push(window);
  save(run);
  found();
  await Promise.race([gone, new Promise((done) => setTimeout(done, 10_000))]);
  server.close();
  server.closeAllConnections();
  x("xdotool", ["windowactivate", "--sync", window]);
  console.log(window);
}

function shot(run: Run, name: string, window: string | undefined): void {
  const id = window ?? run.windows.at(-1);
  if (!id) fail("no window of this run: screen <id> open <url>");
  if (!run.windows.includes(id)) fail(`window ${id} is not one this run opened (${run.windows.join(", ") || "none"})`);
  x("xdotool", ["windowactivate", "--sync", id]);
  // xwininfo, as xdotool's position of a window in a window manager's frame counts the frame twice.
  const info = x("xwininfo", ["-id", id]);
  const value = (label: string) => Number(new RegExp(`${label}:\\s*(-?\\d+)`).exec(info)![1]);
  const [windowLeft, windowTop] = [value("Absolute upper-left X"), value("Absolute upper-left Y")];
  const file = evidenceFile(run, name.endsWith(".png") ? name : `${name}.png`);
  // The part of the window on the screen: a maximized window's frame can reach past the screen's edge.
  const [screenWidth, screenHeight] = x("xdotool", ["getdisplaygeometry"]).split(" ").map(Number) as [number, number];
  const [left, top] = [Math.max(0, windowLeft), Math.max(0, windowTop)];
  const size = `${Math.min(windowLeft + value("Width"), screenWidth) - left}x${Math.min(windowTop + value("Height"), screenHeight) - top}`;
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "x11grab", "-video_size", size, "-i", `${DISPLAY}+${left},${top}`, "-frames:v", "1", file], { timeout: 30_000 });
  console.log(file);
}

const exists = (id: string) => {
  try {
    x("xdotool", ["getwindowname", id]);
    return true;
  } catch {
    return false;
  }
};

/**
 * Close the run's windows as a person does, with the window manager's close (wmctrl), so Chrome closes the window and
 * its page. Destroying the X window would leave the page running in Chrome, unseen.
 */
export async function closeWindows(run: Run): Promise<void> {
  // A window that cannot be looked at counts as closed, so the display must answer first.
  try {
    x("xdotool", ["getdisplaygeometry"]);
  } catch {
    fail(`cannot reach the display ${DISPLAY} to close window ${run.windows.join(", ")}: run this where the screen is`);
  }
  for (const id of run.windows) {
    if (exists(id)) x("wmctrl", ["-i", "-c", id]);
  }
  for (let i = 0; i < 50 && run.windows.some(exists); i++) await new Promise((done) => setTimeout(done, 200));
  run.windows = run.windows.filter(exists);
  save(run);
  if (run.windows.length) fail(`window ${run.windows.join(", ")} of the run did not close: a page may ask to stay; close it on the screen`);
}

export async function screen(run: Run, args: string[], flags: Flags): Promise<void> {
  if (args[0] === "open" && args[1]) await open(run, args[1]);
  else if (args[0] === "shot" && args[1]) shot(run, args[1], flags.one("window"));
  else if (args[0] === "close") await closeWindows(run);
  else fail("screen <id> open <url>|shot <name> [--window <id>]|close");
}
