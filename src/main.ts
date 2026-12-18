import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { Availability } from "./agent/availability.ts";
import { loadAddedExtensions, openModels, piSettings, refreshExtensionModels } from "./agent/models.ts";
import { foundScopeSupport, stopAllScopes, stoppingOnPurpose } from "./agent/scopes.ts";
import { Bot } from "./bot/bot.ts";
import { ControlServer } from "./bot/control.ts";
import { BOT_ID, botPaths, readDefinition } from "./bot/definition.ts";
import { BIN_DIR, BOTS_DIR, gatewayControl, PID_FILE, POTS_HOME, runningGateway, SECRETS_DIR } from "./core/home.ts";
import { TIME_SCALE } from "./core/time.ts";
import { VERSION } from "./core/version.ts";
import { PageHost } from "./pages/host.ts";
import { openSetupStore } from "./pages/setup-store.ts";
import { SETTINGS_FILE } from "./pages/settings.ts";
import type { WindowsLock } from "./windows/lock.ts";
import type { PotsVnc } from "./windows/ultravnc.ts";

// The gateway: runs every bot folder in ~/.pots/bots. A folder with a bot.json is a bot. Checks the folders every few
// seconds, so a new folder starts a bot, a removed one stops it, and a changed bot.json applies while running. A pi
// extension added to settings.json in the meantime is loaded first, so a bot can use its provider at once.

const SCAN_MS = 5_000;
/** A bot that failed to start is tried again after this long (for example while the network is not up yet). */
const RETRY_MS = 60_000 * TIME_SCALE;
/** The `pots` command line next to this file: src/cli/pots.ts, or dist/cli/pots.js in the built package. */
const potsEntry = fileURLToPath(new URL(`./cli/pots${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url));

function print(bot: string | undefined) {
  return (message: string, data?: Record<string, unknown>) => {
    console.log(JSON.stringify({ time: new Date().toISOString(), ...(bot ? { bot } : {}), message, ...data }));
  };
}

/**
 * Write the `pots` command that the bots' shells and scheduled jobs use: this node and this package, so it works where
 * PATH has neither (cron, Git Bash on Windows). On Windows also pots.cmd, for cmd.exe and PowerShell, such as the
 * commands of an agent CLI behind a provider: they would hand the file without an extension to Windows to open, which
 * asks on the screen which app should open it, and the command waits until someone answers.
 */
function writePotsCommand(): string {
  mkdirSync(BIN_DIR, { recursive: true });
  const path = (file: string) => (process.platform === "win32" ? file.replaceAll("\\", "/") : file);
  const command = join(BIN_DIR, "pots");
  // On Windows, Git Bash changes words that look like paths, such as /v, before a program of Windows gets them; pots admin
  // passes its words on to a command, as they were typed.
  const admin = process.platform === "win32" ? `[ "$1" = admin ] && export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'\n` : "";
  writeFileSync(command, `#!/bin/sh\n${admin}exec "${path(process.execPath)}" "${path(potsEntry)}" "$@"\n`, { mode: 0o755 });
  if (process.platform === "win32") writeFileSync(`${command}.cmd`, `@"${process.execPath}" "${potsEntry}" %*\r\n`);
  return command;
}

/** Run the gateway until SIGTERM or SIGINT, or on Windows a stop request. Only one gateway runs per POTS_HOME. */
export async function runGateway(): Promise<void> {
  mkdirSync(BOTS_DIR, { recursive: true, mode: 0o700 });
  const other = runningGateway();
  if (other !== undefined && other !== process.pid) throw new Error(`a gateway is already running for ${POTS_HOME} (process ${other})`);
  writeFileSync(PID_FILE, `${process.pid}\n`);
  // A stop is taken from the start: one that comes while the gateway starts, when its bots may already run commands,
  // stops it as a later one does, once what it stops is there. Without a handler, Node would end the process at once.
  let stopAsked: string | undefined;
  let onStop = (signal: string): void => void (stopAsked ??= signal);
  process.on("SIGTERM", () => onStop("SIGTERM"));
  process.on("SIGINT", () => onStop("SIGINT"));
  const potsCommand = writePotsCommand();
  const log = print(undefined);
  // One watch on every model request of the process: a wait time a provider names, and a model Pots stopped asking,
  // hold for every bot, child and judge, and a new login in pi's auth.json ends them.
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const availability = new Availability({ authFile: join(getAgentDir(), "auth.json") });
  availability.start();
  const models = availability.wrap(await openModels(log));
  // In the background: the bots start with the models pi has stored, and a pi extension's provider adds those it learns now.
  void refreshExtensionModels(models).then(
    (errors) => {
      for (const [provider, error] of errors) log("a pi extension's provider could not list its models", { provider, error: error.message });
    },
    (error: unknown) => log("the models of pi extensions could not be refreshed", { error: String(error) }),
  );
  const settings = await piSettings();
  // One page server for every bot, on its kept port; a port that is taken is reported, and the bots run without it.
  const pages = new PageHost({ home: POTS_HOME, settingsFile: SETTINGS_FILE, binDir: BIN_DIR, print: log, botsDir: BOTS_DIR, secretsDir: SECRETS_DIR });
  await pages.start();
  const windows = process.platform === "win32" ? await windowsParts(log) : undefined;
  const mac = process.platform === "darwin" ? new (await import("./macos/lock.ts")).MacLock() : undefined;
  /** The running bots and the bot.json text they run, which is none after an apply that failed. */
  const running = new Map<string, { bot: Bot; text: string | undefined }>();
  /** Bots whose bot.json could not be read (the error) or used (the bot.json text and when it failed). */
  const invalid = new Map<string, string>();
  const failed = new Map<string, { text: string; at: number }>();
  let scanning: Promise<void> = Promise.resolve();
  let stopping = false;
  let control: ControlServer | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let setupStore: Awaited<ReturnType<typeof openSetupStore>> | undefined;

  /** The last reason settings.json could not be read for its extensions, so it is printed once. */
  let settingsError: string | undefined;

  /** Load the pi extensions added to settings.json since the start, and list the models their providers learn now. */
  async function loadExtensions(): Promise<void> {
    let loaded: Awaited<ReturnType<typeof loadAddedExtensions>>;
    try {
      loaded = await loadAddedExtensions(models);
      settingsError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (settingsError !== message) log("settings.json could not be read; no pi extension added to it is loaded", { error: message });
      settingsError = message;
      return;
    }
    for (const { source, providers, error } of loaded) {
      if (error !== undefined) log("a pi extension added to settings.json could not be loaded", { source, error });
      else log(providers.length > 0 ? "pi extension loaded" : "pi extension loaded, with no provider", { source, providers });
      if (providers.length === 0) continue;
      void models.refresh({ providers }).then(
        (result) => {
          for (const [provider, error] of result.errors) log("a pi extension's provider could not list its models", { provider, error: error.message });
        },
        (error: unknown) => log("the models of a pi extension could not be refreshed", { source, error: String(error) }),
      );
    }
  }

  async function scan(): Promise<void> {
    await loadExtensions();
    const ids = existsSync(BOTS_DIR)
      ? readdirSync(BOTS_DIR, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && BOT_ID.test(entry.name) && existsSync(join(BOTS_DIR, entry.name, "bot.json")))
          .map((entry) => entry.name)
      : [];
    for (const [id, entry] of running) {
      if (ids.includes(id)) continue;
      running.delete(id);
      await entry.bot.stop().catch((error) => log("bot stop failed", { bot: id, error: String(error) }));
    }
    for (const id of ids) {
      if (stopping) return;
      const paths = botPaths(join(BOTS_DIR, id));
      let read: ReturnType<typeof readDefinition>;
      try {
        read = readDefinition(paths.definition);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (invalid.get(id) !== message) {
          invalid.set(id, message);
          print(id)("bot.json is not valid; keeping the running definition", { error: message });
          await writeWhole(paths.definitionError, `${message}\n`);
        }
        continue;
      }
      invalid.delete(id);
      const current = running.get(id);
      if (current && current.text === read.text) {
        // Back to the definition that runs: nothing to apply, and no error left.
        failed.delete(id);
        if (existsSync(paths.definitionError)) await unlink(paths.definitionError).catch(() => {});
        continue;
      }
      const failure = failed.get(id);
      // A running bot whose apply failed keeps its definition, and tries the file again when it changes: trying it on a
      // timer would stop a working channel each time to try its replacement again.
      if (failure && failure.text === read.text && (current || Date.now() - failure.at < RETRY_MS)) continue;
      try {
        if (current) {
          await current.bot.applyDefinition(read.definition);
          current.text = read.text;
        } else {
          const bot = await Bot.start(
            id,
            paths.dir,
            read.definition,
            { botsDir: BOTS_DIR, potsCommand, models, cacheWarming: () => settings().getCacheWarmingMode(), pages, availability, windows, mac },
            print(id),
          );
          running.set(id, { bot, text: read.text });
        }
        failed.delete(id);
        if (read.notice) print(id)(read.notice);
        if (existsSync(paths.definitionError)) await unlink(paths.definitionError).catch(() => {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.set(id, { text: read.text, at: Date.now() });
        // Part of it may have been applied: the next reload applies the file, also when it is back to the text that ran.
        if (current) current.text = undefined;
        print(id)(current ? "applying bot.json failed" : "bot start failed", { error: message });
        await writeWhole(paths.definitionError, `${message}\n`);
      }
    }
  }

  function rescan(): Promise<void> {
    scanning = scanning.then(() => (stopping ? undefined : scan())).catch((error) => log("scan failed", { error: String(error) }));
    return scanning;
  }

  /**
   * Start the bot of this folder now, for the setup page: a scan at once, not at the next one. A start that failed is
   * tried again. Resolves when the bot runs; else throws why it does not, as its bot.json.error says.
   */
  async function startNow(id: string): Promise<void> {
    failed.delete(id);
    await rescan();
    if (running.has(id)) return;
    const paths = botPaths(join(BOTS_DIR, id));
    const why = existsSync(paths.definitionError) ? readFileSync(paths.definitionError, "utf8").trim() : "";
    throw new Error(why || (stopping ? "Pots is stopping" : "the bot did not start"));
  }

  async function shutdown(signal: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    log("shutdown", { signal });
    clearInterval(timer);
    const deadline = setTimeout(() => process.exit(1), 25_000);
    // Pots' service stopped on purpose, not restarted: what the bots' commands left running stops too, once they stopped.
    const support = await foundScopeSupport();
    const onPurpose = signal === "SIGTERM" ? stoppingOnPurpose(support) : Promise.resolve(false);
    await scanning;
    await Promise.allSettled([...running.values()].map((entry) => entry.bot.stop()));
    availability.close();
    if (support && (await onPurpose)) {
      log("stopped on purpose: stopping what the commands left running", { slice: support.slice });
      await stopAllScopes(support);
    }
    await control?.stop().catch(() => {});
    await setupStore?.stop().catch(() => {});
    await pages.stop().catch((error: unknown) => log("page server stop failed", { error: String(error) }));
    await mac?.stop();
    await windows?.lock.stop();
    await windows?.vnc.close().catch((error: unknown) => log("could not stop Pots' VNC server", { error: String(error) }));
    clearTimeout(deadline);
    if (runningGateway() === process.pid) await unlink(PID_FILE).catch(() => {});
    process.exit(0);
  }
  onStop = (signal) => void shutdown(signal);
  if (stopAsked) return void shutdown(stopAsked);

  await rescan();
  if (stopping) return;
  // A screen that the last gateway unlocked and did not lock again, before a crash, is locked once nobody holds it: looked
  // at once the bots run, so that a person who held the screen through a desktop page holds it again.
  void windows?.lock.start().catch((error: unknown) => log("could not take up the last gateway's relock", { error: String(error) }));
  timer = setInterval(() => void rescan(), SCAN_MS);
  // The gateway's own pages: the setup links of pots init, before any bot exists.
  setupStore = await openSetupStore({ home: POTS_HOME, botsDir: BOTS_DIR, secretsDir: SECRETS_DIR, models, print: log, startBot: startNow, chatLink: async (id, address, replaces) => running.get(id)?.bot.setupChat(address, replaces) }).catch((error: unknown) => {
    log("setup pages failed", { error: String(error) });
    return undefined;
  });
  if (stopping) return;
  if (setupStore) {
    pages.register(setupStore.pages);
    pages.serveSetup(setupStore.setup);
  }

  process.on("unhandledRejection", (error) => log("unhandled rejection", { error: String(error) }));
  // The gateway's own control endpoint, as the bots have theirs: the pots command asks it for what only this process
  // can do. Windows has no SIGTERM: pots service asks over the named pipe instead, and waits for this process to end.
  // The shutdown begins once the answer is written.
  control = new ControlServer(gatewayControl(process.pid), {
    "POST /stop": async () => {
      setImmediate(() => void shutdown("stop request"));
      return "stopping";
    },
    "GET /version": async () => ({ version: VERSION }),
    // pots init and pots chat --link: how a link for another device would go, before it asks for one, so it can say so first.
    "GET /setup/address": async () => pages.addresses(),
    // pots init: a setup link, for this computer's browser (local), over the local network (lan), or for any device.
    "POST /setup/link": async (body) => {
      const language = body.language === "zh" || body.language === "pt" ? body.language : "en";
      return pages.setupLink({ local: body.local === true, lan: body.lan === true, language, person: userInfo().username });
    },
    // pots init, while it waits: what happens to its link.
    "POST /setup/state": async (body) => pages.setupState(String(body.link ?? "")),
  });
  await control.start().catch((error: unknown) => {
    log("control endpoint failed", { error: String(error) });
    control = undefined;
  });
  if (stopping) return;
  log("started", { home: POTS_HOME, bots: [...running.keys()] });
}

/**
 * On Windows, what every bot shares: Pots' own VNC server and the lock screen. The launcher of pots admin's task is
 * written again, so the task runs this node and this package after an upgrade.
 */
async function windowsParts(log: (message: string, data?: Record<string, unknown>) => void): Promise<{ vnc: PotsVnc; lock: WindowsLock }> {
  const { writeAdminLauncher } = await import("./windows/admin.ts");
  const { PotsVnc } = await import("./windows/ultravnc.ts");
  const { WindowsLock } = await import("./windows/lock.ts");
  const { ScreenLeases } = await import("./agent/screen.ts");
  try {
    writeAdminLauncher();
  } catch (error) {
    log("could not write the launcher of pots admin", { error: String(error) });
  }
  const vnc = new PotsVnc({ print: log });
  void vnc.adoptLeftovers().catch((error: unknown) => log("could not look for what Pots' VNC server left", { error: String(error) }));
  return { vnc, lock: new WindowsLock({ vnc: () => vnc, leases: () => ScreenLeases.shared(), screen: "windows", print: log }) };
}

/** Write a file whole: to a part file first, then renamed, so that no reader sees it half written. */
async function writeWhole(path: string, text: string): Promise<void> {
  const part = `${path}.part`;
  await writeFile(part, text)
    .then(() => rename(part, path))
    .catch(() => {});
}
