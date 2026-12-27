import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Screen, ScreenLeases } from "../agent/screen.ts";
import type { VncSetting } from "../bot/definition.ts";
import { CLAIM_LINE, removeClaim, writeSecrets } from "../core/env-file.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import type { OwnVnc } from "../windows/ultravnc.ts";
import type { StatusFacts } from "../bot/status-facts.ts";
import { BotChats } from "./chat.ts";
import { BotDesktop } from "./desktop.ts";
import { folderVersion, identity, listPageNames, pageFolder, pageNameProblem, withoutDevice } from "./files.ts";
import { type LinkWakes, Links, newToken } from "./links.ts";
import { BotLogins, type LoginOptions } from "./login.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_pages (
  name TEXT PRIMARY KEY,
  version TEXT,
  changed_at INTEGER NOT NULL,
  opened_at INTEGER
);
CREATE TABLE IF NOT EXISTS bot_page_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  page TEXT NOT NULL,
  made_for TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  folder TEXT
);
CREATE INDEX IF NOT EXISTS bot_page_links_page ON bot_page_links (page);
CREATE TABLE IF NOT EXISTS bot_secret_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  file TEXT NOT NULL,
  keys TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  made_for TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  claimed_at INTEGER,
  used_at INTEGER,
  woken_at INTEGER,
  claim TEXT
);
`;

const ADDED_COLUMNS = [
  ["bot_page_links", "folder", "TEXT"],
  ["bot_secret_links", "claim", "TEXT"],
] as const;

const DAY_MS = 86_400_000;
export const PAGE_DAYS = 30;
export const SECRET_LINK_MS = 3_600_000;
const OPEN_WRITE_MS = 60_000;

const SECRET_FILE = /^\w[\w.-]{0,99}$/;
const SECRET_KEY = /^[A-Za-z_]\w{0,99}$/;
const MAX_KEYS = 20;
const MAX_TEXT = 2_000;

interface PageRow {
  name: string;
  version: string | null;
  changed_at: number;
  opened_at: number | null;
}

const PAGE_ACTIVITY = "SELECT p.*, (SELECT MAX(l.created_at) FROM bot_page_links l WHERE l.page = p.name) AS linked_at FROM bot_pages p";

interface LinkRow {
  id: number;
  token: string;
  page: string;
  made_for: string | null;
  created_at: number;
  folder: string | null;
}

interface SecretRow {
  id: number;
  token: string;
  file: string;
  keys: string;
  text: string;
  made_for: string | null;
  created_at: number;
  expires_at: number;
  state: "open" | "writing" | "used" | "revoked";
  claimed_at: number | null;
  used_at: number | null;
  woken_at: number | null;
  claim: string | null;
}

export interface OpenedLink {
  readonly id: string;
  readonly page: string;
  readonly madeFor: string | null;
}

export interface SecretView {
  readonly id: string;
  readonly file: string;
  readonly keys: readonly string[];
  readonly text: string;
  readonly expiresAt: number;
  readonly state: "open" | "used" | "expired";
}

export type SecretResult = "saved" | "used" | "expired" | "missing" | { readonly problem: string };

export interface PageListing {
  pages: {
    page: string;
    kept: boolean;
    version: string | null;
    lastOpened: number | null;
    lastChanged: number | null;
    links: { link: string; token: string; for: string | null; created: number }[];
  }[];
  secretLinks: { link: string; token: string; file: string; keys: string[]; for: string | null; created: number; expires: number; state: "open" | "used" | "expired" }[];
  desktopLinks: Awaited<ReturnType<BotDesktop["list"]>>;
  loginLinks: Awaited<ReturnType<BotLogins["list"]>>;
  chatLinks: Awaited<ReturnType<BotChats["list"]>>;
}

export interface BotPagesOptions {
  readonly id: string;
  readonly dir: string;
  readonly sql: Sql;
  readonly secretsDir: string;
  readonly name: () => string;
  readonly wakes: LinkWakes;
  readonly print: Print;
  readonly clock?: () => number;
  readonly desktop?: {
    readonly vnc: () => VncSetting | undefined;
    readonly screen: () => Screen | undefined;
    readonly leases?: () => ScreenLeases;
    readonly ownVnc?: () => OwnVnc | undefined;
    readonly checkScreenSharing?: (port: number, clientPort: number) => Promise<void>;
  };
  readonly login?: Omit<LoginOptions, "sql" | "wakes" | "print" | "clock">;
  readonly chat?: { readonly status: () => Promise<StatusFacts>; readonly terminal?: () => string | undefined };
}

const madeFor = (person: string | null) => person ?? "anyone";

const linkId = (row: { id: number }) => `L${row.id}`;
const secretId = (row: { id: number }) => `S${row.id}`;

export class BotPages {
  readonly id: string;
  readonly dir: string;
  readonly desktop: BotDesktop;
  readonly login: BotLogins;
  readonly chat: BotChats;
  readonly #sql: Sql;
  readonly #options: BotPagesOptions;
  readonly #clock: () => number;
  readonly #secrets: Links<SecretRow>;
  readonly #submitting = new Set<number>();
  #cleaning: ReturnType<typeof setInterval> | undefined;
  #cleanup: Promise<void> = Promise.resolve();
  readonly #locks = new Map<string, Promise<void>>();
  readonly crashTests = { beforeSecretWrite: () => {}, afterSecretWrite: () => {}, afterSecretUsed: () => {} };

  private constructor(options: BotPagesOptions, desktop: BotDesktop, login: BotLogins, chat: BotChats) {
    this.id = options.id;
    this.dir = options.dir;
    this.desktop = desktop;
    this.login = login;
    this.chat = chat;
    this.#sql = options.sql;
    this.#options = options;
    this.#clock = options.clock ?? Date.now;
    this.#secrets = new Links<SecretRow>({ sql: options.sql, table: "bot_secret_links", prefix: "S", wakes: options.wakes, clock: this.#clock, finish: () => this.#finishSecrets(), print: options.print });
  }

  static async open(options: BotPagesOptions): Promise<BotPages> {
    await options.sql.exec(SCHEMA);
    await addMissingColumns(options.sql, ADDED_COLUMNS);
    const desktop = await BotDesktop.open({
      sql: options.sql,
      dir: options.dir,
      name: options.name,
      vnc: options.desktop?.vnc ?? (() => undefined),
      screen: options.desktop?.screen ?? (() => undefined),
      ...(options.desktop?.leases ? { leases: options.desktop.leases } : {}),
      ...(options.desktop?.ownVnc ? { ownVnc: options.desktop.ownVnc } : {}),
      ...(options.desktop?.checkScreenSharing ? { checkScreenSharing: options.desktop.checkScreenSharing } : {}),
      secretsDir: options.secretsDir,
      wakes: options.wakes,
      print: options.print,
      ...(options.clock ? { clock: options.clock } : {}),
    });
    const login = await BotLogins.open({
      models: () => undefined,
      ...options.login,
      sql: options.sql,
      wakes: options.wakes,
      print: options.print,
      ...(options.clock ? { clock: options.clock } : {}),
    });
    const chat = await BotChats.open({
      sql: options.sql,
      dir: options.dir,
      secretsDir: options.secretsDir,
      wakes: options.wakes,
      print: options.print,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.chat ? { status: options.chat.status } : {}),
      ...(options.chat?.terminal ? { terminal: options.chat.terminal } : {}),
    });
    return new BotPages(options, desktop, login, chat);
  }

  async #withPage<T>(page: string, work: () => Promise<T>): Promise<T> {
    const before = this.#locks.get(page) ?? Promise.resolve();
    const run = before.then(work);
    const after = run.then(
      () => {},
      () => {},
    );
    this.#locks.set(page, after);
    try {
      return await run;
    } finally {
      if (this.#locks.get(page) === after) this.#locks.delete(page);
    }
  }

  async #settle(page: string): Promise<string | undefined> {
    const folder = await pageFolder(this.dir, page);
    const current = folder ? await identity(folder) : undefined;
    const now = this.#clock();
    await this.#sql.transaction(async (tx) => {
      if (current === undefined) {
        await tx.run("UPDATE bot_page_links SET revoked_at = ? WHERE page = ? AND revoked_at IS NULL", now, page);
        return;
      }
      await tx.run("UPDATE bot_page_links SET folder = ? WHERE page = ? AND revoked_at IS NULL AND folder IS NULL", current, page);
      await tx.run("UPDATE bot_page_links SET revoked_at = ? WHERE page = ? AND revoked_at IS NULL AND substr(folder, instr(folder, ':')) != ?", now, page, withoutDevice(current));
    });
    return current;
  }

  get botName(): string {
    return this.#options.name();
  }

  async resume(): Promise<void> {
    await this.desktop.resume();
    await this.login.resume();
    await this.chat.resume();
    await this.#secrets.resume();
  }

  async #finishSecrets(): Promise<void> {
    for (const row of await this.#sql.all<SecretRow>("SELECT * FROM bot_secret_links WHERE state = 'writing'")) {
      if (this.#submitting.has(row.id)) continue;
      if (await this.#hasClaimLine(row)) await this.#used(row).catch((error: unknown) => this.#wakeFailed(row, error));
      else await this.#sql.run("UPDATE bot_secret_links SET state = 'open', claimed_at = NULL, claim = NULL WHERE id = ?", row.id);
    }
    for (const row of await this.#sql.all<SecretRow>("SELECT * FROM bot_secret_links WHERE state = 'used' AND woken_at IS NULL")) {
      try {
        await this.#sql.transaction((tx) => this.#secrets.wakeIn(tx, row, secretNote(row), `secret:${secretId(row)}`));
        this.#secrets.woke();
      } catch (error) {
        this.#wakeFailed(row, error);
      }
    }
    for (const row of await this.#sql.all<SecretRow>("SELECT * FROM bot_secret_links WHERE state = 'used' AND claim IS NOT NULL")) await this.#removeClaim(row);
  }

  startCleanup(): void {
    const clean = () => {
      this.#cleanup = this.#cleanup
        .then(() => this.cleanup())
        .then(
          () => {},
          (error: unknown) => this.#options.print("pages cleanup failed", { error: String(error) }),
        );
    };
    clean();
    this.#cleaning = setInterval(clean, DAY_MS).unref();
  }

  stopCleanup(): Promise<void> {
    clearInterval(this.#cleaning);
    return this.#cleanup;
  }

  async createLink(page: string, person?: string): Promise<{ id: string; token: string }> {
    const problem = pageNameProblem(page);
    if (problem) throw new Error(problem);
    const forPerson = validPerson(person);
    return this.#withPage(page, async () => {
      const folder = await this.#settle(page);
      if (!folder) throw new Error(`there is no page folder pages/${page}/ (or it is a symbolic link); write pages/${page}/index.html first`);
      await this.#observe(page);
      const token = newToken();
      const now = this.#clock();
      const id = await this.#sql.transaction(async (tx) => {
        await tx.run("INSERT INTO bot_page_links (token, page, made_for, created_at, folder) VALUES (?, ?, ?, ?, ?)", token, page, forPerson, now, folder);
        return (await tx.get<{ id: number }>("SELECT last_insert_rowid() AS id"))!.id;
      });
      return { id: linkId({ id }), token };
    });
  }

  async createSecretLink(input: { file: string; keys: readonly string[]; text?: string; person?: string }): Promise<{ id: string; token: string; expiresAt: number }> {
    if (!SECRET_FILE.test(input.file)) throw new Error(`bad --file ${JSON.stringify(input.file)}: a file name in the secrets folder, such as slack.env`);
    if (input.keys.length === 0 || input.keys.length > MAX_KEYS) throw new Error(`give 1 to ${MAX_KEYS} keys with --keys, such as SLACK_APP_TOKEN,SLACK_BOT_TOKEN`);
    for (const key of input.keys) if (!SECRET_KEY.test(key)) throw new Error(`bad key ${JSON.stringify(key)}: letters, digits and "_", not starting with a digit`);
    if (new Set(input.keys).size !== input.keys.length) throw new Error("a key is given twice");
    const text = input.text ?? "";
    if (text.length > MAX_TEXT) throw new Error(`--text is longer than ${MAX_TEXT} characters`);
    const forPerson = validPerson(input.person);
    const made = await this.#secrets.make({ file: input.file, keys: JSON.stringify(input.keys), text, made_for: forPerson }, this.#clock() + SECRET_LINK_MS);
    return { id: made.link, token: made.token, expiresAt: made.expiresAt };
  }

  async revoke(link: string): Promise<string | undefined> {
    const desktop = await this.desktop.revoke(link);
    if (desktop) return desktop;
    const login = await this.login.revoke(link);
    if (login) return login;
    const chat = await this.chat.revoke(link);
    if (chat) return chat;
    const now = this.#clock();
    return this.#sql.transaction(async (tx) => {
      const number = /^([LS])(\d+)$/.exec(link);
      const page = number?.[1] === "L" ? await tx.get<LinkRow>("SELECT * FROM bot_page_links WHERE id = ? AND revoked_at IS NULL", Number(number[2])) : undefined;
      const byToken = number ? undefined : await tx.get<LinkRow>("SELECT * FROM bot_page_links WHERE token = ? AND revoked_at IS NULL", link);
      const found = page ?? byToken;
      if (found) {
        await tx.run("UPDATE bot_page_links SET revoked_at = ? WHERE id = ?", now, found.id);
        return linkId(found);
      }
      const secret =
        number?.[1] === "S"
          ? await tx.get<SecretRow>("SELECT * FROM bot_secret_links WHERE id = ? AND state != 'revoked'", Number(number[2]))
          : number
            ? undefined
            : await tx.get<SecretRow>("SELECT * FROM bot_secret_links WHERE token = ? AND state != 'revoked'", link);
      if (!secret) return undefined;
      if (secret.state === "open") await tx.run("UPDATE bot_secret_links SET state = 'revoked' WHERE id = ?", secret.id);
      return secretId(secret);
    });
  }

  async list(): Promise<PageListing> {
    const names = new Set(await listPageNames(this.dir));
    for (const name of names) await this.#observe(name);
    for (const { page } of await this.#sql.all<{ page: string }>("SELECT DISTINCT page FROM bot_page_links WHERE revoked_at IS NULL")) {
      await this.#withPage(page, () => this.#settle(page));
    }
    const rows = await this.#sql.all<PageRow>("SELECT * FROM bot_pages ORDER BY name");
    const links = await this.#sql.all<LinkRow>("SELECT * FROM bot_page_links WHERE revoked_at IS NULL ORDER BY id");
    const pages: PageListing["pages"] = [];
    for (const name of [...new Set([...names, ...rows.map((row) => row.name)])].sort()) {
      const row = rows.find((item) => item.name === name);
      pages.push({
        page: name,
        kept: name.startsWith("keep/"),
        version: names.has(name) ? (row?.version ?? null) : null,
        lastOpened: row?.opened_at ?? null,
        lastChanged: row?.changed_at ?? null,
        links: links.filter((link) => link.page === name).map((link) => ({ link: linkId(link), token: link.token, for: link.made_for, created: link.created_at })),
      });
    }
    const now = this.#clock();
    const secrets = await this.#sql.all<SecretRow>("SELECT * FROM bot_secret_links WHERE state != 'revoked' ORDER BY id");
    return {
      pages,
      secretLinks: secrets.map((row) => ({
        link: secretId(row),
        token: row.token,
        file: row.file,
        keys: JSON.parse(row.keys) as string[],
        for: row.made_for,
        created: row.created_at,
        expires: row.expires_at,
        state: secretState(row, now),
      })),
      desktopLinks: await this.desktop.list(),
      loginLinks: await this.login.list(),
      chatLinks: await this.chat.list(),
    };
  }

  async openLink(token: string): Promise<OpenedLink | undefined> {
    const found = await this.#sql.get<LinkRow>("SELECT * FROM bot_page_links WHERE token = ? AND revoked_at IS NULL", token);
    if (!found) return undefined;
    return this.#withPage(found.page, async () => {
      await this.#settle(found.page);
      const now = this.#clock();
      return this.#sql.transaction(async (tx) => {
        const link = await tx.get<LinkRow>("SELECT * FROM bot_page_links WHERE token = ? AND revoked_at IS NULL", token);
        if (!link) return undefined;
        await tx.run("UPDATE bot_pages SET opened_at = ? WHERE name = ? AND (opened_at IS NULL OR opened_at < ?)", now, link.page, now - OPEN_WRITE_MS);
        return { id: linkId(link), page: link.page, madeFor: link.made_for };
      });
    });
  }

  version(page: string): Promise<string | undefined> {
    return this.#observe(page);
  }

  async answer(link: OpenedLink, submission: string, version: string, answers: Record<string, unknown>, partial = false): Promise<void> {
    const note = `page answer${partial ? " (partial: some answers now, more may follow)" : ""}: someone used link ${link.id} (made for ${madeFor(link.madeFor)}) on page ${link.page} (version ${version}): ${JSON.stringify(answers)}`;
    await this.#sql.transaction((tx) => this.#options.wakes.add(tx, note, `page:${link.id}:${submission}`));
    this.#options.wakes.added();
    this.#options.print("page answer", { link: link.id, page: link.page, ...(partial ? { partial } : {}) });
  }

  async secretLink(token: string): Promise<SecretView | undefined> {
    const row = await this.#sql.get<SecretRow>("SELECT * FROM bot_secret_links WHERE token = ? AND state != 'revoked'", token);
    if (!row) return undefined;
    return { id: secretId(row), file: row.file, keys: JSON.parse(row.keys) as string[], text: row.text, expiresAt: row.expires_at, state: secretState(row, this.#clock()) };
  }

  async submitSecret(token: string, form: URLSearchParams): Promise<SecretResult> {
    const now = this.#clock();
    const claim = randomBytes(12).toString("hex");
    const claimed = await this.#sql.transaction(async (tx): Promise<SecretRow | SecretResult> => {
      const row = await tx.get<SecretRow>("SELECT * FROM bot_secret_links WHERE token = ?", token);
      if (!row || row.state === "revoked") return "missing";
      if (row.state !== "open") return "used";
      if (row.expires_at <= now) return "expired";
      const problem = valuesProblem(JSON.parse(row.keys) as string[], form);
      if (problem) return { problem };
      await tx.run("UPDATE bot_secret_links SET state = 'writing', claimed_at = ?, claim = ? WHERE id = ?", now, claim, row.id);
      return row;
    });
    if (typeof claimed === "string" || "problem" in claimed) return claimed;
    this.#submitting.add(claimed.id);
    try {
      return await this.#write(claimed, form, claim);
    } finally {
      this.#submitting.delete(claimed.id);
    }
  }

  async #write(claimed: SecretRow, form: URLSearchParams, claim: string): Promise<SecretResult> {
    const keys = JSON.parse(claimed.keys) as string[];
    this.crashTests.beforeSecretWrite();
    try {
      writeSecrets(join(this.#options.secretsDir, claimed.file), Object.fromEntries(keys.map((key) => [key, form.get(key)!.trim()])), claim);
    } catch (error) {
      await this.#sql.run("UPDATE bot_secret_links SET state = 'open', claimed_at = NULL, claim = NULL WHERE id = ? AND state = 'writing'", claimed.id);
      throw new Error(`could not write ${claimed.file} in the secrets folder: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.crashTests.afterSecretWrite();
    try {
      await this.#used(claimed);
    } catch (error) {
      this.#wakeFailed(claimed, error);
      return "saved";
    }
    this.crashTests.afterSecretUsed();
    await this.#removeClaim({ ...claimed, claim });
    return "saved";
  }

  #wakeFailed(row: SecretRow, error: unknown): void {
    this.#options.print("secret page wake failed; Pots tries again", { link: secretId(row), error: error instanceof Error ? error.message : String(error) });
    this.#secrets.later();
  }

  async #used(row: SecretRow): Promise<void> {
    await this.#sql.transaction(async (tx) => {
      await tx.run("UPDATE bot_secret_links SET state = 'used', used_at = ? WHERE id = ?", this.#clock(), row.id);
      await this.#secrets.wakeIn(tx, row, secretNote(row), `secret:${secretId(row)}`);
    });
    this.#secrets.woke();
    this.#options.print("secret page used", { link: secretId(row), file: row.file, keys: JSON.parse(row.keys) as string[] });
  }

  async #removeClaim(row: SecretRow): Promise<void> {
    try {
      removeClaim(join(this.#options.secretsDir, row.file), row.claim!);
    } catch (error) {
      this.#options.print("could not remove a password page's claim line", { file: row.file, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    await this.#sql.run("UPDATE bot_secret_links SET claim = NULL WHERE id = ?", row.id);
  }

  async #hasClaimLine(row: SecretRow): Promise<boolean> {
    if (!row.claim) return false;
    const text = await readFile(join(this.#options.secretsDir, row.file), "utf8").catch(() => "");
    return text.split("\n").includes(`${CLAIM_LINE}${row.claim}`);
  }

  async #observe(page: string): Promise<string | undefined> {
    const folder = await pageFolder(this.dir, page);
    const version = folder ? await folderVersion(folder) : undefined;
    if (version === undefined) return undefined;
    const now = this.#clock();
    await this.#sql.run(
      "INSERT INTO bot_pages (name, version, changed_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version, changed_at = excluded.changed_at WHERE bot_pages.version IS NOT excluded.version",
      page,
      version,
      now,
    );
    return version;
  }

  async cleanup(hooks: { beforeDelete?: (page: string) => Promise<void>; beforeRemove?: (page: string) => Promise<void> } = {}): Promise<string[]> {
    for (const name of await listPageNames(this.dir)) await this.#observe(name);
    type Activity = PageRow & { linked_at: number | null };
    const stale = (row: Activity, now: number) => Math.max(row.opened_at ?? 0, row.changed_at, row.linked_at ?? 0) < now - PAGE_DAYS * DAY_MS;
    const candidates = (await this.#sql.all<Activity>(PAGE_ACTIVITY)).filter((row) => !row.name.startsWith("keep/") && stale(row, this.#clock()));
    const deleted: string[] = [];
    for (const candidate of candidates) {
      await hooks.beforeDelete?.(candidate.name);
      const gone = await this.#withPage(candidate.name, async () => {
        await this.#observe(candidate.name);
        const row = await this.#sql.get<Activity>(`${PAGE_ACTIVITY} WHERE p.name = ?`, candidate.name);
        if (!row || !stale(row, this.#clock())) return false;
        await hooks.beforeRemove?.(candidate.name);
        const folder = await pageFolder(this.dir, candidate.name);
        if (folder) await rm(folder, { recursive: true, force: true });
        await this.#sql.transaction(async (tx) => {
          await tx.run("DELETE FROM bot_page_links WHERE page = ?", candidate.name);
          await tx.run("DELETE FROM bot_pages WHERE name = ?", candidate.name);
        });
        return true;
      });
      if (!gone) continue;
      deleted.push(candidate.name);
      this.#options.print("page deleted", { page: candidate.name, days: PAGE_DAYS });
    }
    await this.#secrets.forget("state IN ('open', 'used', 'revoked') AND (state != 'used' OR woken_at IS NOT NULL)");
    await this.desktop.cleanup();
    await this.login.cleanup();
    await this.chat.cleanup();
    return deleted;
  }
}

function secretNote(row: SecretRow): string {
  const keys = JSON.parse(row.keys) as string[];
  return `secret page: someone used link ${secretId(row)} (made for ${madeFor(row.made_for)}) and wrote ${keys.join(", ")} to ${row.file} in the secrets folder`;
}

function secretState(row: SecretRow, now: number): "open" | "used" | "expired" {
  if (row.state === "used" || row.state === "writing") return "used";
  return row.expires_at <= now ? "expired" : "open";
}

function validPerson(person: string | undefined): string | null {
  if (person === undefined || person === "") return null;
  if (person.length > 200 || /[\u0000-\u001f\u007f]/.test(person)) throw new Error("bad --for: a person's address, on one line");
  return person;
}

function valuesProblem(keys: readonly string[], form: URLSearchParams): string | undefined {
  for (const key of keys) {
    const value = form.get(key)?.trim();
    if (!value) return "Fill in every value.";
    if (/[\u0000-\u001f\u007f]/.test(value)) return `The value of ${key} has a line break or another control character; paste it again.`;
  }
  return undefined;
}

export function secretCrashTests(dir: string, print: Print): BotPages["crashTests"] {
  const crash = (file: string, message: string) => () => {
    const path = join(dir, file);
    if (!existsSync(path)) return;
    unlinkSync(path);
    print(message);
    process.kill(process.pid, "SIGKILL");
  };
  return {
    beforeSecretWrite: crash("crash-before-secret-write", "crash test: dying after the secret link was claimed, before its file was written"),
    afterSecretWrite: crash("crash-after-secret-write", "crash test: dying after the secret file was written"),
    afterSecretUsed: crash("crash-after-secret-used", "crash test: dying after the secret link was marked used"),
  };
}
