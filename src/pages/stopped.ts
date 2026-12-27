import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { botPaths } from "../bot/definition.ts";
import { identity, pageFolder, withoutDevice } from "./files.ts";
import type { LinkRow } from "./links.ts";
import { SETUP_OWNER } from "./setup.ts";

export type LinkTable = "bot_chat_links" | "bot_login_links" | "bot_desktop_links" | "bot_secret_links" | "setup_links";

export type StoppedRow = LinkRow & { local?: number; lan?: number };

interface PageLinkRow {
  page: string;
  revoked_at: number | null;
  folder?: string | null;
}

export interface StoppedLink<Row = StoppedRow> {
  readonly bot: string;
  readonly name: string;
  readonly row: Row;
}

export class StoppedLinks {
  readonly botsDir: string;
  readonly running: (id: string) => boolean;
  readonly #setupDb: string;
  readonly #owners = new Map<string, string>();

  constructor(options: { botsDir: string; setupDb: string; running: (id: string) => boolean }) {
    this.botsDir = options.botsDir;
    this.running = options.running;
    this.#setupDb = options.setupDb;
  }

  find<Row = StoppedRow>(table: LinkTable | "bot_page_links", token: string): StoppedLink<Row> | undefined {
    const owner = this.#owners.get(token);
    for (const bot of owner ? [owner] : [...this.#ids(), SETUP_OWNER]) {
      if (this.running(bot)) continue;
      const row = this.#row<Row>(bot, table, token);
      if (!row) continue;
      if (this.#owners.size > 10_000) this.#owners.clear();
      this.#owners.set(token, bot);
      return { bot, name: this.#name(bot), row };
    }
    if (owner) this.#owners.delete(token);
    return undefined;
  }

  live(table: LinkTable, token: string): StoppedLink | undefined {
    const found = this.find(table, token);
    return found && (found.row.state === "open" || found.row.state === "started") && found.row.expires_at > Date.now() ? found : undefined;
  }

  async livePage(token: string): Promise<StoppedLink<PageLinkRow> | undefined> {
    const found = this.find<PageLinkRow>("bot_page_links", token);
    if (!found || found.row.revoked_at !== null) return undefined;
    const folder = await pageFolder(join(this.botsDir, found.bot), found.row.page);
    const current = folder && (await identity(folder));
    return current && withoutDevice(found.row.folder ?? current) === withoutDevice(current) ? found : undefined;
  }

  #ids(): string[] {
    try {
      return readdirSync(this.botsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  #row<Row>(bot: string, table: LinkTable | "bot_page_links", token: string): Row | undefined {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(bot === SETUP_OWNER ? this.#setupDb : botPaths(join(this.botsDir, bot)).db, { readOnly: true, timeout: 2_000 });
      return db.prepare(`SELECT * FROM ${table} WHERE token = ?`).get(token) as Row | undefined;
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  }

  #name(bot: string): string {
    if (bot === SETUP_OWNER) return "Pots";
    try {
      const name = (JSON.parse(readFileSync(botPaths(join(this.botsDir, bot)).definition, "utf8")) as { name?: unknown }).name;
      return typeof name === "string" && name.trim() ? name : bot;
    } catch {
      return bot;
    }
  }
}
