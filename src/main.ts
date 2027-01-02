import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { Availability } from "./agent/availability.ts";
import { loadAddedExtensions, openModels, piSettings, refreshExtensionModels, within } from "./agent/models.ts";
import { foundScopeSupport, stopAllScopes, stoppingOnPurpose } from "./agent/scopes.ts";
import { Bot } from "./bot/bot.ts";
import { ControlServer } from "./bot/control.ts";
import { BOT_ID, type BotDefinition, botPaths, readDefinition } from "./bot/definition.ts";
import { renderReleaseNotice } from "./bot/prompt.ts";
import { DailyCount } from "./core/count.ts";
import { BIN_DIR, BOTS_DIR, gatewayControl, PID_FILE, POTS_HOME, runningGateway, SECRETS_DIR } from "./core/home.ts";
import { shownProxy } from "./core/proxy.ts";
import { ReleaseWatch } from "./core/release.ts";
import { TIME_SCALE } from "./core/time.ts";
import { VERSION } from "./core/version.ts";
import { PageHost } from "./pages/host.ts";
import { openSetupStore } from "./pages/setup-store.ts";
import { readSettings, SETTINGS_FILE } from "./pages/settings.ts";
import type { WindowsLock } from "./windows/lock.ts";
import { potsCmd } from "./windows/pots-cmd.ts";
import type { PotsVnc } from "./windows/ultravnc.ts";

const SCAN_MS = 5_000;
const RETRY_MS = 60_000 * TIME_SCALE;
const MOST_RETRY_MS = 30 * RETRY_MS;
// pi ends a login refresh after 15 seconds if the provider heeds its signal: https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/src/auth/resolve.ts#L103
const CREDENTIAL_WRITES_END_MS = 20_000;
const potsEntry = fileURLToPath(new URL(`./cli/pots${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url));

interface Definition {
  readonly definition: BotDefinition;
  readonly text: string | undefined;
}

function print(bot: string | undefined) {
  return (message: string, data?: Record<string, unknown>) => {
    console.log(JSON.stringify({ time: new Date().toISOString(), ...(bot ? { bot } : {}), message, ...data }));
  };
}

function writePotsCommand(): string {
  mkdirSync(BIN_DIR, { recursive: true });
  const path = (file: string) => (process.platform === "win32" ? file.replaceAll("\\", "/") : file);
  const command = join(BIN_DIR, "pots");
  /*
   * MSYS2 converts arguments that look like Unix paths; MSYS2_ARG_CONV_EXCL='*' excludes every argument.
   * https://www.msys2.org/docs/filesystem-paths/#process-arguments
   */
  const admin = process.platform === "win32" ? `[ "$1" = admin ] && export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'\n` : "";
  writeFileSync(command, `#!/bin/sh\n${admin}exec "${path(process.execPath)}" "${path(potsEntry)}" "$@"\n`, { mode: 0o755 });
  if (process.platform === "win32") writeFileSync(`${command}.cmd`, potsCmd(BIN_DIR, process.execPath, potsEntry));
  return command;
}

export async function runGateway(): Promise<void> {
  mkdirSync(BOTS_DIR, { recursive: true, mode: 0o700 });
  const other = runningGateway();
  if (other !== undefined && other !== process.pid) throw new Error(`a gateway is already running for ${POTS_HOME} (process ${other})`);
  writeFileSync(PID_FILE, `${process.pid}\n`);
  let stopAsked: string | undefined;
  let onStop = (signal: string): void => void (stopAsked ??= signal);
  process.on("SIGTERM", () => onStop("SIGTERM"));
  process.on("SIGINT", () => onStop("SIGINT"));
  const potsCommand = writePotsCommand();
  const log = print(undefined);
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const availability = new Availability({ authFile: join(getAgentDir(), "auth.json") });
  availability.start();
  const opened = await openModels(log);
  const models = availability.wrap(opened);
  void refreshExtensionModels(models).then(
    (errors) => {
      for (const [provider, error] of errors) log("a pi extension's provider could not list its models", { provider, error: error.message });
    },
    (error: unknown) => log("the models of pi extensions could not be refreshed", { error: String(error) }),
  );
  const settings = await piSettings();
  const pages = new PageHost({ home: POTS_HOME, settingsFile: SETTINGS_FILE, binDir: BIN_DIR, print: log, botsDir: BOTS_DIR, secretsDir: SECRETS_DIR });
  await pages.start();
  const windows = process.platform === "win32" ? await windowsParts(log) : undefined;
  const mac = process.platform === "darwin" ? new (await import("./macos/lock.ts")).MacLock() : undefined;
  const running = new Map<string, { bot: Bot; text: string | undefined; startedAt: number; restarts: number; failedAt?: number }>();
  const ending = new Map<string, Promise<void>>();
  const releases = new ReleaseWatch(log);
  const count = new DailyCount({ home: POTS_HOME, on: () => readSettings().count !== false, print: log });
  const invalid = new Map<string, string>();
  const failed = new Map<string, { text: string | undefined; at: number; inUse?: Definition; restarts?: number }>();
  let scanning: Promise<void> = Promise.resolve();
  let stopping = false;
  let control: ControlServer | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let setupStore: Awaited<ReturnType<typeof openSetupStore>> | undefined;

  let settingsError: string | undefined;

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

  async function start(id: string, { definition, text }: Definition, restarts = 0): Promise<void> {
    const startedAt = Date.now();
    const bot = await Bot.start(
      id,
      join(BOTS_DIR, id),
      definition,
      {
        botsDir: BOTS_DIR,
        potsCommand,
        models,
        cacheWarming: () => settings().getCacheWarmingMode(),
        pages,
        availability,
        windows,
        mac,
        releaseNotice: () => {
          const latest = releases.notice(POTS_HOME, id);
          return latest && renderReleaseNotice(latest, VERSION, [...running.keys()]);
        },
      },
      print(id),
    );
    running.set(id, { bot, text, startedAt, restarts });
  }

  function end(id: string, bot: Bot): void {
    running.delete(id);
    const ended = bot.stop().catch((error: unknown) => log("bot stop failed", { bot: id, error: String(error) }));
    ending.set(id, ended);
    void ended.then(() => {
      ending.delete(id);
      return rescan();
    });
  }

  async function scan(): Promise<void> {
    await loadExtensions();
    const ids = existsSync(BOTS_DIR)
      ? readdirSync(BOTS_DIR, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && BOT_ID.test(entry.name) && existsSync(join(BOTS_DIR, entry.name, "bot.json")))
          .map((entry) => entry.name)
      : [];
    for (const [id, entry] of running) {
      const { bot, text } = entry;
      if (ids.includes(id)) {
        if (!bot.failure) continue;
        if (entry.failedAt === undefined) print(id)("the bot cannot go on after a storage error; it starts again once it can write", { error: String(bot.failure) });
        entry.failedAt ??= Date.now();
        const wait = Math.min(RETRY_MS * 2 ** entry.restarts, MOST_RETRY_MS);
        if (Date.now() - entry.startedAt < wait || !(await bot.canWrite())) continue;
        const again = entry.failedAt - entry.startedAt < 2 * RETRY_MS;
        failed.set(id, { text, at: 0, inUse: { definition: bot.definition, text }, restarts: again ? entry.restarts + 1 : 0 });
      }
      end(id, bot);
    }
    for (const id of ids) {
      if (stopping) return;
      if (ending.has(id)) continue;
      const paths = botPaths(join(BOTS_DIR, id));
      let read: ReturnType<typeof readDefinition> | undefined;
      try {
        read = readDefinition(paths.definition);
        invalid.delete(id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (invalid.get(id) !== message) {
          invalid.set(id, message);
          print(id)("bot.json is not valid; keeping the running definition", { error: message });
          await writeWhole(paths.definitionError, `${message}\n`);
        }
      }
      const current = running.get(id);
      const failure = failed.get(id);
      const inUse = current ? undefined : failure?.inUse;
      const next: Definition | undefined = inUse ?? read;
      if (!next) continue;
      if (current && current.text === next.text) {
        failed.delete(id);
        if (existsSync(paths.definitionError)) await unlink(paths.definitionError).catch(() => {});
        continue;
      }
      if (failure && failure.text === next.text && (current || Date.now() - failure.at < RETRY_MS)) continue;
      try {
        if (current) {
          await current.bot.applyDefinition(next.definition);
          current.text = next.text;
        } else {
          await start(id, next, failure?.restarts).catch((error: unknown) => {
            if (!read || read.text === next.text) throw error;
            return start(id, read, failure?.restarts);
          });
        }
        failed.delete(id);
        if (!read || running.get(id)?.text !== read.text) continue;
        if (read.notice) print(id)(read.notice);
        if (existsSync(paths.definitionError)) await unlink(paths.definitionError).catch(() => {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.set(id, { ...(inUse ? failure : {}), text: next.text, at: Date.now() });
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
    releases.stop();
    count.stop();
    const credentialWritesEnd = Date.now() + CREDENTIAL_WRITES_END_MS;
    const deadline = setTimeout(() => process.exit(1), 25_000);
    const support = await foundScopeSupport();
    const onPurpose = signal === "SIGTERM" ? stoppingOnPurpose(support) : Promise.resolve(false);
    await scanning;
    await Promise.allSettled([...ending.values(), ...[...running.values()].map((entry) => entry.bot.stop())]);
    availability.close();
    if (support && (await onPurpose)) {
      log("stopped on purpose: stopping what the commands left running", { slice: support.slice });
      await stopAllScopes(support).catch((error: unknown) => log("could not stop the command scopes", { error: String(error) }));
    }
    await control?.stop().catch(() => {});
    await setupStore?.stop().catch(() => {});
    await pages.stop().catch((error: unknown) => log("page server stop failed", { error: String(error) }));
    await mac?.stop();
    await windows?.lock.stop();
    await windows?.vnc.close().catch((error: unknown) => log("could not stop Pots' VNC server", { error: String(error) }));
    const saved = opened.dispose().then(
      () => true,
      (error: unknown) => {
        log("pi's credential writes did not finish", { error: String(error) });
        return true;
      },
    );
    if (!(await within(saved, credentialWritesEnd - Date.now()))) log("stopped without waiting longer for pi's credential writes");
    clearTimeout(deadline);
    if (runningGateway() === process.pid) await unlink(PID_FILE).catch(() => {});
    process.exit(0);
  }
  onStop = (signal) => void shutdown(signal);
  if (stopAsked) return void shutdown(stopAsked);

  await rescan();
  if (stopping) return;
  void windows?.lock.start().catch((error: unknown) => log("could not take up the last gateway's relock", { error: String(error) }));
  timer = setInterval(() => void rescan(), SCAN_MS);
  releases.start();
  count.start();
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
  control = new ControlServer(gatewayControl(process.pid), {
    "POST /stop": async () => {
      setImmediate(() => void shutdown("stop request"));
      return "stopping";
    },
    "GET /version": async () => ({ version: VERSION, available: releases.available }),
    "GET /setup/address": async () => pages.addresses(),
    "POST /setup/link": async (body) => {
      const language = body.language === "zh" || body.language === "pt" ? body.language : "en";
      return pages.setupLink({ local: body.local === true, lan: body.lan === true, language, person: userInfo().username });
    },
    "POST /setup/state": async (body) => pages.setupState(String(body.link ?? "")),
  });
  await control.start().catch((error: unknown) => {
    log("control endpoint failed", { error: String(error) });
    control = undefined;
  });
  if (stopping) return;
  const proxy = shownProxy();
  log("started", { version: VERSION, home: POTS_HOME, bots: [...running.keys()], ...(proxy ? { proxy } : {}) });
}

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

async function writeWhole(path: string, text: string): Promise<void> {
  const part = `${path}.part`;
  await writeFile(part, text)
    .then(() => rename(part, path))
    .catch(() => unlink(part))
    .catch(() => {});
}
