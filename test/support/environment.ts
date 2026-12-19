import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { firefox, webkit } from "playwright-core";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    browserPaths: Record<string, string>;
  }
}

export default function setup(project: TestProject): () => void {
  const browserPaths: Record<string, string> = {};
  for (const engine of [firefox, webkit]) {
    try {
      browserPaths[engine.name()] = engine.executablePath();
    } catch (error) {
      // Playwright has no build for some platforms. Only the browser tests need it.
      if (process.env.POTS_TEST_BROWSERS === "1") throw error;
    }
  }
  project.provide("browserPaths", browserPaths);

  for (const key of Object.keys(process.env)) if (key.startsWith("POTS_") && !key.startsWith("POTS_TEST_")) delete process.env[key];

  delete process.env.LC_ALL;
  process.env.LC_MESSAGES = "C";

  // The sign-in tests get a login page's address, which pots opens with $BROWSER or xdg-open, and pi (pots mcp login)
  // with xdg-open or macOS's open. On a desktop such as XFCE or GNOME, xdg-open ignores $BROWSER and asks the desktop,
  // and a browser that is already running opens the page even with no DISPLAY. So BROWSER is a command that does
  // nothing, an xdg-open and an open that do nothing come first on PATH, and the desktop's variables are taken out.
  // (pi's opener on Windows, rundll32, cannot be replaced this way.)
  for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"]) delete process.env[key];
  const folder = mkdtempSync(join(tmpdir(), "pots-test-env-"));
  const bin = join(folder, "bin");
  mkdirSync(bin);
  for (const name of ["xdg-open", "open"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  process.env.BROWSER = "true";

  const home = join(folder, "home");
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return () => rmSync(folder, { recursive: true, force: true });
}
