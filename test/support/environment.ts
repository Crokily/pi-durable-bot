import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { firefox, webkit } from "playwright-core";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    browserPaths: Record<string, string>;
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  const browserPaths: Record<string, string> = {};
  for (const engine of [firefox, webkit]) {
    try {
      browserPaths[engine.name()] = engine.executablePath();
    } catch (error) {
      // Playwright has no build of some browsers for some platforms (https://github.com/microsoft/playwright/blob/v1.66.0/packages/playwright-core/src/server/registry/index.ts#L516-L518).
      if (process.env.POTS_TEST_BROWSERS === "1") throw error;
    }
  }
  project.provide("browserPaths", browserPaths);

  for (const key of Object.keys(process.env)) if (key.startsWith("POTS_") && !key.startsWith("POTS_TEST_")) delete process.env[key];

  delete process.env.LC_ALL;
  process.env.LC_MESSAGES = "C";

  // pi opens a sign-in page with open, rundll32 or xdg-open (https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/utils/open-browser.ts#L11-L16).
  // On GNOME or XFCE, xdg-open asks the desktop and does not read $BROWSER (https://gitlab.freedesktop.org/xdg/xdg-utils/-/blob/v1.2.1/scripts/xdg-open.in#L611-L634).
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

  const counts = createServer((request, response) => request.resume().on("end", () => response.writeHead(204).end()));
  await new Promise<void>((resolve) => counts.listen(0, "127.0.0.1", resolve));
  counts.unref();
  process.env.POTS_TEST_COUNT_URL = `http://127.0.0.1:${(counts.address() as AddressInfo).port}/count`;
  return () => {
    counts.close();
    rmSync(folder, { recursive: true, force: true });
  };
}
