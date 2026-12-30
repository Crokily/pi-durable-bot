import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../agent/agent.ts";
import type { Models } from "@earendil-works/pi-ai";
import { piLoginHelpers } from "../agent/models.ts";
import { BIN_DIR, SECRETS_DIR } from "../core/home.ts";
import { type Download, downloaded } from "../core/download.ts";
import { ensureCloudflared } from "../pages/cloudflared.ts";
import { PageHost, QUICK_TUNNEL_STARTING } from "../pages/host.ts";
import { sayWakes } from "../pages/links.ts";
import { LOGIN_MINUTES } from "../pages/login.ts";
import { readSettings, SETTINGS_FILE } from "../pages/settings.ts";
import { BotPages } from "../pages/store.ts";

export interface LinkInput {
  readonly provider?: string;
  readonly text?: string;
  readonly say: (line: string) => void;
  readonly signal?: AbortSignal;
}

class Ended extends Error {}

const TELL_MS = 45_000;

async function getCloudflared({ say, signal }: LinkInput): Promise<void> {
  let download: Download | undefined;
  const telling = setInterval(() => download && say(`Still downloading cloudflared, the program that makes the link (${downloaded(download)}).`), TELL_MS);
  await ensureCloudflared(BIN_DIR, { progress: (now) => (download = now), ...(signal ? { signal } : {}) }).finally(() => clearInterval(telling));
}

export async function loginLink(models: Models, input: LinkInput): Promise<void> {
  const settings = readSettings(SETTINGS_FILE);
  if (settings.publicUrl && settings.pagePort === undefined) {
    throw new Error(`${SETTINGS_FILE} has a publicUrl but no pagePort yet: start Pots once (pots start) so it chooses the page server's port, then try again.`);
  }
  const folder = mkdtempSync(join(tmpdir(), "pots-login-"));
  const settingsFile = join(folder, "settings.json");
  writeFileSync(settingsFile, JSON.stringify(settings.publicUrl ? { publicUrl: settings.publicUrl, pagePort: settings.pagePort } : {}));
  const quiet = () => {};
  let stop = () => {};
  const ended = new Promise<never>((_, reject) => {
    stop = () => reject(new Ended());
    if (input.signal?.aborted) stop();
  });
  ended.catch(() => {});
  input.signal?.addEventListener("abort", () => stop(), { once: true });
  const until = <T>(step: Promise<T>) => Promise.race([step, ended]);
  const sql = await openDatabase(join(folder, "links.sqlite"));
  let pages: BotPages | undefined;
  let making: Promise<unknown> | undefined;
  const host = new PageHost({ home: folder, settingsFile, binDir: BIN_DIR, print: quiet });
  try {
    pages = await BotPages.open({
      id: "pots-login",
      dir: folder,
      sql,
      secretsDir: SECRETS_DIR,
      name: () => "Pots",
      wakes: sayWakes(sql, (note) => input.say(note.replace(/^login page: /, ""))),
      print: quiet,
      login: { models: () => models, ...piLoginHelpers },
    });
    await host.start();
    if (input.signal?.aborted) throw new Ended();
    if (host.port === undefined) {
      throw new Error(
        `The page server could not listen: ${host.status().problem ?? "unknown"}. When the Pots gateway runs and serves pages at your publicUrl, ask a bot for the link instead: pots page login --bot <id>.`,
      );
    }
    host.register(pages);
    const linkEnded = new Promise<void>((resolve) => (pages!.login.onEnd = () => resolve()));
    const addresses = host.addresses();
    if (addresses.via === "quick-tunnel" && !addresses.address) {
      input.say(QUICK_TUNNEL_STARTING);
      await until(getCloudflared(input));
    }
    const login = host.login(pages, { ...(input.provider ? { provider: input.provider } : {}), ...(input.text ? { text: input.text } : {}) });
    making = login;
    const made = await until(login);
    input.say(`Open this link on any device to sign in. It works for an hour; after Start, for ${LOGIN_MINUTES} minutes, for one or more logins:\n  ${made.url}`);
    if (made.note) input.say(made.note);
    input.say("Waiting until they press Done or the link ends. Ctrl+C ends it now.");
    try {
      await until(linkEnded);
    } catch (error) {
      if (!(error instanceof Ended)) throw error;
      await pages.revoke(made.link);
    }
  } catch (error) {
    if (!(error instanceof Ended)) throw error;
  } finally {
    pages?.login.stop();
    await pages?.stopCleanup();
    await pages?.desktop.stop();
    await host.stop();
    await making?.catch(() => {});
    await sql.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
