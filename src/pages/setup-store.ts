import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { openDatabase } from "../agent/agent.ts";
import { addExtension, PI_AGY, piLoginHelpers } from "../agent/models.ts";
import type { Print } from "../gateway/config.ts";
import { sayWakes } from "./links.ts";
import { SETUP_OWNER, SetupLinks } from "./setup.ts";
import { BotPages } from "./store.ts";

// The gateway's own store of pages, in ~/.pots/setup/: its setup links, and the login links the setup page signs in
// with. It has no bot to wake: what a bot would be told goes to the gateway's log.

export interface SetupStore {
  readonly setup: SetupLinks;
  readonly pages: BotPages;
  stop(): Promise<void>;
}

export async function openSetupStore(options: {
  home: string;
  botsDir: string;
  secretsDir: string;
  models: Models;
  print: Print;
  startBot: (id: string) => Promise<void>;
  chatLink?: (bot: string, address: { local: boolean; lan: boolean }) => Promise<{ token: string; handoff: string } | undefined>;
}): Promise<SetupStore> {
  const dir = join(options.home, "setup");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sql = await openDatabase(join(dir, "setup.sqlite"));
  const print: Print = (message, data) => options.print(message, { store: "setup", ...data });
  const pages = await BotPages.open({
    id: SETUP_OWNER,
    dir,
    sql,
    secretsDir: options.secretsDir,
    name: () => "Pots",
    wakes: sayWakes(sql, (note) => print("setup page news", { note })),
    print,
    login: { models: () => options.models, ...piLoginHelpers },
  });
  await pages.resume();
  pages.startCleanup();
  const setup = await SetupLinks.open({
    sql,
    pages,
    models: () => options.models,
    botsDir: options.botsDir,
    print,
    defaultModel: piLoginHelpers.defaultModel,
    tryModel: piLoginHelpers.tryModel,
    addAgy: () => addExtension(options.models, PI_AGY.source),
    startBot: options.startBot,
    ...(options.chatLink ? { chatLink: options.chatLink } : {}),
  });
  await setup.resume();
  void setup.cleanup().catch((error: unknown) => print("setup links cleanup failed", { error: String(error) }));
  return {
    setup,
    pages,
    stop: async () => {
      setup.stop();
      await pages.stopCleanup();
      await pages.desktop.stop();
      pages.login.stop();
      pages.chat.stop();
      await sql.close().catch(() => {});
    },
  };
}
