import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Installed } from "../src/cli/update.ts";

const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "pots-update-")));
process.env.POTS_HOME = join(temp, "home");
const { update } = await import("../src/cli/update.ts");
const { ControlServer } = await import("../src/bot/control.ts");
const { gatewayControl, PID_FILE, POTS_HOME } = await import("../src/core/home.ts");

const lib = process.platform === "win32" ? [] : ["lib"];
const OLD = "0.9.11";
const NEW = "0.9.12";

let disk: string | undefined;
let gateway: string | undefined;
let newest: string;
let serviceInstalled: boolean;
let restartWorks: boolean;
let serviceRuns: string | undefined;
let npmInstall: (version: string) => boolean;
let globalFolder: string;
let installs: string[][];
let restarts: number;
let said: string[];

const server = new ControlServer(gatewayControl(process.pid), { "GET /version": async () => ({ version: gateway }) });

beforeEach(async () => {
  disk = OLD;
  gateway = OLD;
  newest = NEW;
  serviceInstalled = true;
  restartWorks = true;
  serviceRuns = undefined;
  npmInstall = (version) => {
    disk = version;
    return true;
  };
  globalFolder = join(temp, "global", ...lib, "node_modules");
  installs = [];
  restarts = 0;
  said = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
  mkdirSync(POTS_HOME, { recursive: true });
  writeFileSync(PID_FILE, String(process.pid));
  await server.start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.stop();
});

afterAll(() => rmSync(temp, { recursive: true, force: true }));

async function potsUpdate(asked?: string, folder = globalFolder): Promise<string> {
  const root = join(folder, "pi-durable-bot");
  mkdirSync(root, { recursive: true });
  const installed: Installed = {
    root,
    version: disk!,
    npm: (args) => {
      if (args[0] === "root") return { ok: true, out: globalFolder };
      if (args[0] === "view") return { ok: newest !== "", out: newest };
      installs.push([...args]);
      return { ok: npmInstall(args.at(-1)!.replace("pi-durable-bot@", "")), out: "" };
    },
    pots: (args) => {
      if (args[0] === "--version") return { ok: disk !== undefined, out: disk === undefined ? "" : `pots v${disk}` };
      restarts++;
      if (restartWorks) {
        gateway = serviceRuns ?? disk;
        writeFileSync(PID_FILE, String(process.pid));
      }
      return { ok: restartWorks, out: "" };
    },
    service: () => serviceInstalled,
  };
  said.length = 0;
  return Effect.runPromise(
    update(installed, asked).pipe(
      Effect.map(() => said.join("\n")),
      Effect.catch((error) => Effect.succeed(`failed: ${error.message}`)),
    ),
  );
}

describe("pots update", () => {
  it("installs the newest version where this Pots is, and restarts the service on it", async () => {
    expect(await potsUpdate()).toContain(`The gateway runs Pots ${NEW}.`);
    expect(installs).toHaveLength(1);
    expect(installs[0]!.slice(0, 4)).toEqual(["install", "--global", "--prefix", join(temp, "global")]);
    expect(installs[0]!.at(-1)).toBe(`pi-durable-bot@${NEW}`);
    expect(gateway).toBe(NEW);
  });

  it("installs the version it is asked for, also an older one", async () => {
    expect(await potsUpdate("0.9.10")).toContain("The gateway runs Pots 0.9.10.");
    expect(disk).toBe("0.9.10");
  });

  it("changes nothing when the newest version is installed and running", async () => {
    newest = OLD;
    expect(await potsUpdate()).toContain(`Pots ${OLD} is installed and running`);
    expect([installs.length, restarts]).toEqual([0, 0]);
  });

  it("does not go back to npm's newest version when a newer one is installed", async () => {
    newest = "0.9.10";
    await potsUpdate();
    expect(disk).toBe(OLD);
    expect(installs).toEqual([]);
  });

  it("restarts the service on its second run when the first run's restart failed", async () => {
    restartWorks = false;
    expect(await potsUpdate()).toContain(`failed: Pots ${NEW} is installed, but the service did not restart.`);
    expect([disk, gateway]).toEqual([NEW, OLD]);

    restartWorks = true;
    expect(await potsUpdate()).toContain(`The gateway runs Pots ${NEW}.`);
    expect(gateway).toBe(NEW);
    expect(installs).toHaveLength(1);
  });

  it("says to run it again with the version it was asked for", async () => {
    restartWorks = false;
    expect(await potsUpdate("0.9.10")).toContain("run pots update 0.9.10 again");
  });

  it("starts the service when the newest version is installed and no gateway runs", async () => {
    newest = OLD;
    gateway = undefined;
    rmSync(PID_FILE);
    expect(await potsUpdate()).toContain(`The gateway runs Pots ${OLD}.`);
    expect(installs).toEqual([]);
  });

  it("fails when the service runs another Pots after the restart", async () => {
    serviceRuns = "0.9.9";
    expect(await potsUpdate()).toContain(`failed: Pots ${NEW} is installed, but the gateway runs Pots 0.9.9.`);
  });

  it("says that the old version is still installed when npm put it back", async () => {
    npmInstall = () => false;
    expect(await potsUpdate()).toMatch(new RegExp(`^failed: npm did not install Pots ${NEW}.*Pots ${OLD} is still installed`));
    expect(restarts).toBe(0);
  });

  it("names the install line when npm left a Pots that does not run", async () => {
    npmInstall = () => {
      disk = undefined;
      return false;
    };
    const result = await potsUpdate();
    expect(result).toContain("does not run now");
    expect(result).toContain("https://pots.sh/install.");
    expect(restarts).toBe(0);
  });

  it("changes nothing when npm does not say which version is the newest", async () => {
    newest = "";
    expect(await potsUpdate()).toContain("Nothing was changed.");
    expect([installs.length, restarts]).toEqual([0, 0]);
  });

  it("leaves a Pots outside npm's global folder to what installed it", async () => {
    const result = await potsUpdate(undefined, join(temp, "elsewhere", "node_modules"));
    expect(result).toContain("Update it with what installed it, then run pots service install.");
    expect([installs.length, restarts]).toEqual([0, 0]);
  });

  it("updates the Pots of the install line, whatever npm's global folder is", async () => {
    const own = join(POTS_HOME, "node", ...lib, "node_modules");
    expect(await potsUpdate(undefined, own)).toContain(`The gateway runs Pots ${NEW}.`);
    expect(installs[0]).toContain(join(POTS_HOME, "node"));
  });

  it("names a gateway that is not a service, and leaves it running", async () => {
    serviceInstalled = false;
    expect(await potsUpdate()).toContain(`The gateway (process ${process.pid}) is not a service of this user`);
    expect([disk, restarts]).toEqual([NEW, 0]);
  });

  it("refuses a version that is not one", async () => {
    expect(await potsUpdate("latest")).toContain('failed: "latest" is not a version');
    expect(installs).toEqual([]);
  });
});
