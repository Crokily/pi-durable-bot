import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
let next: string;
let views: string[];
let serviceInstalled: boolean;
let restartWorks: boolean;
let serviceRuns: string | undefined;
let npmInstall: (version: string) => boolean;
let placeWorks: boolean;
let stages: Map<string, string>;
let globalFolder: string;
let installs: string[][];
let restarts: number;
let said: string[];

const server = new ControlServer(gatewayControl(process.pid), { "GET /version": async () => ({ version: gateway }) });

beforeEach(async () => {
  disk = OLD;
  gateway = OLD;
  newest = NEW;
  next = "";
  views = [];
  serviceInstalled = true;
  restartWorks = true;
  serviceRuns = undefined;
  npmInstall = () => true;
  placeWorks = true;
  stages = new Map();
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
      if (args[0] === "config") return { ok: true, out: join(args.at(-1)!, "etc", "npmrc") };
      if (args[0] === "view") {
        views.push(args[1]!);
        const tag = args[1] === "pi-durable-bot@next" ? next : args[1] === "pi-durable-bot@latest" ? newest : "";
        return { ok: tag !== "", out: tag };
      }
      installs.push([...args]);
      const stage = args[args.indexOf("--prefix") + 1]!;
      const version = args.at(-1)!.replace("pi-durable-bot@", "");
      mkdirSync(stage, { recursive: true });
      stages.set(stage, version);
      return { ok: npmInstall(version), out: "" };
    },
    place: ([stage]) => {
      if (placeWorks) disk = stages.get(stage!);
      rmSync(stage!, { recursive: true });
      return { ok: placeWorks, out: "" };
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
  it("has npm build the newest version beside this Pots, puts it in its place, and restarts the service on it", async () => {
    expect(await potsUpdate()).toContain(`The gateway runs Pots ${NEW}.`);
    expect(installs).toHaveLength(1);
    expect(installs[0]!.slice(0, 4)).toEqual(["install", "--global", "--prefix", join(globalFolder, `.pots-update-${process.pid}`)]);
    expect(installs[0]!.at(-1)).toBe(`pi-durable-bot@${NEW}`);
    expect(gateway).toBe(NEW);
  });

  it("gives npm a new cache, which goes away with the folder it builds in", async () => {
    await potsUpdate();
    expect(installs[0]).toEqual(expect.arrayContaining(["--cache", join(globalFolder, `.pots-update-${process.pid}`, "cache")]));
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

  it.each([
    ["npm cannot build the new version", () => (npmInstall = () => false)],
    ["the new version cannot take its place", () => (placeWorks = false)],
  ])("keeps the old version when %s, and leaves nothing beside it", async (_what, breaks) => {
    breaks();
    expect(await potsUpdate()).toMatch(new RegExp(`^failed: Pots ${NEW} was not installed.*Pots ${OLD} is installed`));
    expect([disk, restarts]).toEqual([OLD, 0]);
    expect([...stages.keys()].filter((stage) => existsSync(stage))).toEqual([]);
  });

  it("lets npm read the settings of this Pots' prefix, such as a registry of a company's own", async () => {
    await potsUpdate();
    expect(installs[0]!.join(" ")).toContain(`--globalconfig ${join(temp, "global", "etc", "npmrc")}`);
  });

  it("does not put a second build in place when another update was faster", async () => {
    npmInstall = (version) => {
      disk = version;
      return true;
    };
    placeWorks = false;
    expect(await potsUpdate()).toContain(`The gateway runs Pots ${NEW}.`);
    expect([...stages.keys()].filter((stage) => existsSync(stage))).toEqual([]);
  });

  it("does not go back when another update put a newer version there, and says which one is there", async () => {
    npmInstall = () => {
      disk = "0.9.13";
      return true;
    };
    expect(await potsUpdate()).toMatch(new RegExp(`^failed: Pots ${NEW} was not installed.*Pots 0\\.9\\.13 is installed`));
    expect(disk).toBe("0.9.13");
  });

  it("does not undo a move to the stable version that another update made while it worked", async () => {
    disk = gateway = "0.9.13-next.42.gabcdef2";
    next = "0.9.13-next.43.gabcdef3";
    npmInstall = () => {
      disk = "0.9.12";
      return true;
    };
    expect(await potsUpdate()).toMatch(/^failed: Pots 0\.9\.13-next\.43\.gabcdef3 was not installed.*Pots 0\.9\.12 is installed/);
    expect(disk).toBe("0.9.12");
  });

  it("names the install line when no Pots runs any more", async () => {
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
    expect(installs[0]).toContain(join(own, `.pots-update-${process.pid}`));
  });

  it("names a gateway that is not a service, and leaves it running", async () => {
    serviceInstalled = false;
    expect(await potsUpdate()).toContain(`The gateway (process ${process.pid}) is not a service of this user`);
    expect([disk, restarts]).toEqual([NEW, 0]);
  });

  it("moves to the experimental builds with next, and then follows them, also past a stable version cut from an older commit", async () => {
    next = "0.9.12-next.40.gabcdef0";
    const moved = await potsUpdate("next");
    expect(moved).toContain("From now on, pots update installs the newest experimental build.");
    expect(moved).toContain(`The gateway runs Pots ${next}.`);

    next = "0.9.12-next.41.gabcdef1";
    newest = "0.9.12";
    expect(await potsUpdate()).toContain(`The gateway runs Pots ${next}.`);
    expect(views.at(-1)).toBe("pi-durable-bot@next");
    expect(installs.at(-1)!.at(-1)).toBe(`pi-durable-bot@${next}`);
  });

  it("moves back to the stable version with stable, also when it is older, and says what is left out", async () => {
    disk = gateway = "0.9.13-next.42.gabcdef2";
    const back = await potsUpdate("stable");
    expect(back).toContain(`Pots ${NEW}, the stable version, is older than 0.9.13-next.42.gabcdef2: what came after it is left out.`);
    expect(back).toContain("From now on, pots update installs the newest stable version.");
    expect(back).toContain(`The gateway runs Pots ${NEW}.`);
    expect(views).toEqual(["pi-durable-bot@latest"]);
  });

  it("refuses a version that is not one", async () => {
    expect(await potsUpdate("latest")).toContain('failed: "latest" is not a version');
    expect(installs).toEqual([]);
  });
});
