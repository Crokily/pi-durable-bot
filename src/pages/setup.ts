import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { ADD_AGY, addLocalModel, aiChoices, type AIChoices, LOCAL_SERVERS, localProblem, serverModels } from "../agent/ai-choices.ts";
import { modelRef } from "../agent/models.ts";
import { createBot, firstWake, idFor, listBots } from "../bot/new-bot.ts";
import type { Language } from "../core/language.ts";
import { noConnection } from "../core/proxy.ts";
import { safeReason } from "../core/safe-reason.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import { ENDED, STOPPING, Links, MISSING, refused, type Refused, scopeOf, type StartedRow } from "./links.ts";
import { SETUP_WORDS } from "./setup-words.ts";
import type { BotPages } from "./store.ts";

export const SETUP_UNOPENED_MS = 3_600_000;
export const SETUP_IDLE_MS = 3_600_000;
export const SETUP_COOKIE = "pots_setup";
export const SETUP_OWNER = "~setup";
export const setupPaths = (home: string) => ({ dir: join(home, "setup"), db: join(home, "setup", "setup.sqlite") });
export const setupTimes = { waitMs: 20_000 };

const MAX_NAME = 80;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS setup_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  made_for TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER,
  browser TEXT,
  ended_at INTEGER,
  woken_at INTEGER,
  local INTEGER NOT NULL,
  language TEXT NOT NULL,
  person TEXT NOT NULL,
  login TEXT,
  model TEXT,
  model_name TEXT,
  model_ok INTEGER,
  model_reason TEXT,
  bot TEXT,
  bot_name TEXT,
  chat TEXT,
  handoff TEXT
);
`;

export type SetupState = "open" | "started" | "made" | "cancelled" | "expired" | "revoked";

interface SetupRow extends StartedRow {
  state: SetupState;
  local: number;
  lan: number;
  language: Language;
  person: string;
  login: string | null;
  model: string | null;
  model_name: string | null;
  model_ok: number | null;
  model_reason: string | null;
  bot: string | null;
  bot_name: string | null;
  chat: string | null;
  handoff: string | null;
  creating: number;
}

export interface SetupView {
  readonly id: string;
  readonly state: SetupState;
  readonly mine: boolean;
  readonly expiresAt: number;
  readonly startedAt: number | null;
  readonly local: boolean;
  readonly lan: boolean;
  readonly language: Language;
  readonly person: string;
}

export interface SetupStateAnswer {
  readonly state: SetupState;
  readonly mine: boolean;
  readonly v: number;
  readonly now: number;
  readonly expires: number;
  readonly local: boolean;
  readonly login?: string | null;
  readonly choice?: { model: string; name: string; ok: boolean; reason?: string } | null;
  readonly bot?: { id: string; name: string; chat: string | null; handoff: string | null } | null;
  readonly reserved?: { id: string; name: string; model: string; modelName: string } | null;
}

type Answer<T> = ({ ok: true } & T) | Refused;

export interface SetupOptions {
  readonly sql: Sql;
  readonly pages: BotPages;
  readonly models: () => Models | undefined;
  readonly botsDir: string;
  readonly print: Print;
  readonly clock?: () => number;
  readonly defaultModel?: (provider: string) => Promise<string | undefined>;
  readonly tryModel: (models: Models, model: string) => Promise<string | undefined>;
  readonly addAgy: () => Promise<string[]>;
  readonly startBot: (id: string) => Promise<void>;
  readonly chatLink?: (bot: string, address: { local: boolean; lan: boolean }, replaces?: string) => Promise<{ token: string; handoff: string } | "ended" | undefined>;
}

const chatToken = (path: string | null) => (path ? /\/c\/([A-Za-z0-9_-]+)\/$/.exec(path)?.[1] : undefined);

function nameProblem(name: string): string | undefined {
  if (!name) return "Give it a name.";
  if (name.length > MAX_NAME) return `The name is longer than ${MAX_NAME} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(name)) return "The name must be on one line.";
  return undefined;
}

export class SetupLinks {
  readonly #options: SetupOptions;
  readonly #sql: Sql;
  readonly #clock: () => number;
  readonly #links: Links<SetupRow>;
  readonly #versions = new Map<number, { v: number; waiters: Set<() => void> }>();
  readonly #queues = new Map<number, Promise<void>>();
  #cleaning: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  private constructor(options: SetupOptions) {
    this.#options = options;
    this.#sql = options.sql;
    this.#clock = options.clock ?? Date.now;
    this.#links = new Links<SetupRow>({ sql: options.sql, table: "setup_links", prefix: "I", wakes: { add: async () => {}, added: () => {} }, clock: this.#clock, expire: () => this.checkExpiry() });
  }

  static async open(options: SetupOptions): Promise<SetupLinks> {
    await options.sql.exec(SCHEMA);
    await addMissingColumns(options.sql, [
      ["setup_links", "lan", "INTEGER NOT NULL DEFAULT 0"],
      ["setup_links", "creating", "INTEGER NOT NULL DEFAULT 0"],
    ]);
    return new SetupLinks(options);
  }

  #models(): Models {
    const models = this.#options.models();
    if (!models) throw new Error("pi's models are not loaded in this process");
    return models;
  }

  async create(input: { local: boolean; lan?: boolean; language: Language; person: string }): Promise<{ id: string; token: string; expiresAt: number }> {
    const made = await this.#links.make({ local: input.local ? 1 : 0, lan: input.lan ? 1 : 0, language: input.language, person: input.person }, this.#clock() + SETUP_UNOPENED_MS);
    this.#options.print("setup link made", { link: made.link, local: input.local });
    return { id: made.link, token: made.token, expiresAt: made.expiresAt };
  }

  #view(row: SetupRow, secret?: string): SetupView {
    return {
      id: this.#links.id(row),
      state: this.#links.state(row) as SetupState,
      mine: this.#links.mine(row, secret),
      expiresAt: row.expires_at,
      startedAt: row.started_at,
      local: row.local === 1,
      lan: row.lan === 1,
      language: row.language,
      person: row.person,
    };
  }

  async view(token: string, secret?: string): Promise<SetupView | undefined> {
    const row = await this.#links.row(token);
    if (!row) return undefined;
    if (this.#links.state(row) !== row.state) await this.checkExpiry();
    return this.#view(row, secret);
  }

  #version(id: number): { v: number; waiters: Set<() => void> } {
    let version = this.#versions.get(id);
    if (!version) {
      version = { v: this.#clock(), waiters: new Set() };
      this.#versions.set(id, version);
    }
    return version;
  }

  #bump(id: number): void {
    const version = this.#version(id);
    version.v = Math.max(version.v + 1, this.#clock());
    for (const waiter of [...version.waiters]) waiter();
  }

  async state(token: string, secret: string | undefined, after?: number): Promise<SetupStateAnswer | undefined> {
    let row = await this.#links.row(token);
    if (!row) return undefined;
    const live = this.#links.state(row) === "started" && !this.#stopped;
    const version = live ? this.#version(row.id) : { v: this.#versions.get(row.id)?.v ?? row.ended_at ?? row.created_at, waiters: new Set<() => void>() };
    if (after !== undefined && version.v <= after && live && this.#links.mine(row, secret)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          version.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, setupTimes.waitMs);
        version.waiters.add(done);
      });
      row = (await this.#links.row(token)) ?? row;
    }
    if (this.#links.state(row) !== row.state) await this.checkExpiry();
    const view = this.#view(row, secret);
    const base = { state: view.state, mine: view.mine, v: version.v, now: this.#clock(), expires: row.expires_at, local: view.local };
    if (!view.mine) return base;
    return {
      ...base,
      login: view.state === "started" ? row.login : null,
      choice: row.model ? { model: row.model, name: row.model_name ?? row.model, ok: row.model_ok === 1, ...(row.model_reason ? { reason: row.model_reason } : {}) } : null,
      bot: row.bot && view.state === "made" ? { id: row.bot, name: row.bot_name ?? row.bot, chat: row.chat, handoff: row.handoff } : null,
      reserved: row.bot && view.state === "started" && row.model ? { id: row.bot, name: row.bot_name ?? row.bot, model: row.model, modelName: row.model_name ?? row.model } : null,
    };
  }

  #serial<T>(id: number, work: () => Promise<T>): Promise<T> {
    const before = this.#queues.get(id) ?? Promise.resolve();
    const run = before.then(work);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.#queues.set(id, tail);
    void tail.then(() => {
      if (this.#queues.get(id) === tail) this.#queues.delete(id);
    });
    return run;
  }

  async #act<T>(token: string, secret: string | undefined, work: (own: SetupRow) => Promise<Answer<T>>): Promise<Answer<T>> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    return this.#serial(row.id, async () => {
      const own = await this.#own(token, secret);
      return "ok" in own ? own : work(own);
    });
  }

  async start(token: string, secret: string | undefined): Promise<Answer<{ secret: string; view: SetupView; login: string | null }>> {
    const found = await this.#links.row(token);
    if (!found) return MISSING;
    return this.#serial(found.id, async () => {
      const row = (await this.#links.byId(found.id))!;
      const bound = await this.#links.bind(row, secret, (_, now) => now + SETUP_IDLE_MS);
      if (!bound.ok) return bound;
      let current = bound.row;
      if (bound.secret !== secret) this.#options.print("setup page started", { link: this.#links.id(row) });
      if (!current.login) current = await this.#newLogin(current);
      return { ok: true as const, secret: bound.secret, view: this.#view(current, bound.secret), login: current.login };
    });
  }

  async #own(token: string, secret: string | undefined): Promise<SetupRow | Refused> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    if (!this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
    if (this.#stopped && this.#links.state(row) === "started") return STOPPING;
    if (this.#links.state(row) !== "started") return ENDED(this.#links.state(row));
    const until = this.#clock() + SETUP_IDLE_MS;
    if (!(await this.#links.touch(row, until))) return ENDED(this.#links.state((await this.#links.byId(row.id)) ?? row));
    return { ...row, expires_at: Math.max(row.expires_at, until) };
  }

  async #newLogin(row: SetupRow): Promise<SetupRow> {
    const made = await this.#options.pages.login.create({ text: "", local: row.local === 1, lan: row.lan === 1 });
    await this.#sql.run("UPDATE setup_links SET login = ? WHERE id = ?", made.token, row.id);
    if (row.login) await this.#options.pages.revoke(row.login);
    this.#bump(row.id);
    return { ...row, login: made.token };
  }

  async cancel(token: string, secret: string | undefined): Promise<Answer<object>> {
    const found = await this.#links.row(token);
    if (!found) return MISSING;
    return this.#serial(found.id, async () => {
      const row = (await this.#links.byId(found.id))!;
      const state = this.#links.state(row);
      if (state === "started" && !this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
      if (state !== "open" && state !== "started") return ENDED(state);
      if (row.creating === 1) return refused(409, "creating", "The bot is being made.");
      await this.#end(row.id, "cancelled");
      return { ok: true as const };
    });
  }

  async ais(token: string, secret: string | undefined, language: Language): Promise<Answer<AIChoices>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    return { ok: true, ...(await aiChoices(this.#models(), SETUP_WORDS[language])) };
  }

  async login(token: string, secret: string | undefined): Promise<Answer<{ login: string }>> {
    return this.#act(token, secret, async (own) => {
      const current = own.login ? await this.#options.pages.login.view(own.login) : undefined;
      if (own.login && (current?.state === "open" || current?.state === "started")) return { ok: true as const, login: own.login };
      const fresh = await this.#newLogin(own);
      return { ok: true as const, login: fresh.login! };
    });
  }

  async addAgy(token: string, secret: string | undefined): Promise<Answer<{ provider: string }>> {
    return this.#act(token, secret, async (own) => {
      try {
        const providers = await this.#options.addAgy();
        if (!providers.includes("agy")) return refused(502, "failed", `pi-agy brought no "agy" provider (it brought ${providers.join(", ") || "none"}).`);
      } catch (error) {
        return refused(502, "failed", `pi-agy could not be added: ${safeReason(error)}`);
      }
      this.#bump(own.id);
      return { ok: true as const, provider: "agy" };
    });
  }

  async models(token: string, secret: string | undefined, provider: string | undefined): Promise<Answer<{ models: { ref: string; name: string; recommended?: true }[] }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    if (provider === ADD_AGY) provider = "agy";
    // pi's getAvailable() without a provider answers from its snapshot: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L494-L510
    const available: readonly Model<Api>[] = await this.#models().getAvailableOfType("chat", provider);
    const preferred = provider ? await this.#options.defaultModel?.(provider).catch(() => undefined) : undefined;
    const list = available.map((model) => ({ ref: `${model.provider}/${model.id}`, name: model.name, ...(model.id === preferred ? { recommended: true as const } : {}) }));
    return { ok: true, models: [...list.filter((item) => item.recommended), ...list.filter((item) => !item.recommended)] };
  }

  async try(token: string, secret: string | undefined, model: string): Promise<Answer<{ model: string; name: string }>> {
    if (typeof model !== "string" || model.length > 400 || !/^[^/\s]+\/\S+$/.test(model)) return refused(400, "invalid", '"model" must be "provider/model".');
    return this.#act(token, secret, (own) => this.#try(own, model));
  }

  async #try(row: SetupRow, ref: string, typed: readonly string[] = []): Promise<Answer<{ model: string; name: string }>> {
    if (row.bot) return refused(409, "creating", "The bot is made with the model chosen before.");
    const models = this.#models();
    const { provider, modelId } = modelRef(ref);
    const found = models.getModel(provider, modelId);
    const name = found?.name ?? ref;
    await this.#sql.run("UPDATE setup_links SET model = ?, model_name = ?, model_ok = 0, model_reason = NULL WHERE id = ?", ref, name, row.id);
    this.#bump(row.id);
    const usable = found !== undefined && (await models.getAvailable(found.provider)).some((item) => item.id === found.id);
    let reason = usable ? undefined : `pi cannot use ${ref} on this computer: sign in or add a key first.`;
    if (!reason) {
      const safe = (problem: unknown) => safeReason(problem, typed, "the model did not answer");
      reason = await this.#options.tryModel(models, ref).then((problem) => (problem === undefined ? undefined : safe(problem)), safe);
    }
    await this.#sql.run("UPDATE setup_links SET model_ok = ?, model_reason = ? WHERE id = ? AND model = ?", reason ? 0 : 1, reason ?? null, row.id, ref);
    this.#bump(row.id);
    this.#options.print(reason ? "setup page: the model did not answer" : "setup page: the model answered", { link: this.#links.id(row), model: ref });
    return reason ? refused(502, noConnection(reason, found?.baseUrl) ? "no-connection" : "failed", reason) : { ok: true, model: ref, name };
  }

  async local(
    token: string,
    secret: string | undefined,
    input: { server: unknown; baseUrl: unknown; apiKey?: unknown; model?: unknown; contextWindow?: unknown; replace?: unknown },
  ): Promise<Answer<{ models: { id: string; name: string }[] } | { model: string; name: string }>> {
    const server = LOCAL_SERVERS.find((item) => item.provider === input.server);
    if (!server) return refused(400, "invalid", `"server" must be one of ${LOCAL_SERVERS.map((item) => item.provider).join(", ")}.`);
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const baseUrl = text(input.baseUrl);
    const apiKey = text(input.apiKey);
    const modelId = text(input.model);
    const contextWindow = input.contextWindow === undefined ? undefined : Number(input.contextWindow);
    const problem = localProblem({ baseUrl, apiKey, ...(modelId ? { modelId, ...(contextWindow !== undefined ? { contextWindow } : {}) } : {}) });
    if (problem) return refused(400, "invalid", problem);
    return this.#act(token, secret, async (own) => {
      if (!modelId) {
        const listed = await serverModels(baseUrl, apiKey || "none");
        if (listed.ok) return { ok: true as const, models: listed.models.map((id) => ({ id, name: id })) };
        if (listed.code === "unreachable") return refused(502, "unreachable", `Pots cannot reach ${baseUrl}.`);
        if (listed.code === "unauthorized") return refused(401, "unauthorized", `The server at ${baseUrl} does not accept this key.`);
        return refused(422, "no-list", `The server at ${baseUrl} gives no list of its models: type the model ID.`);
      }
      let added: Awaited<ReturnType<typeof addLocalModel>>;
      try {
        added = await addLocalModel(this.#models(), { provider: server.provider, baseUrl, apiKey, modelId, ...(contextWindow !== undefined ? { contextWindow } : {}), replace: input.replace === true });
      } catch (error) {
        return refused(400, "invalid", safeReason(error, [apiKey]));
      }
      if (!added.model) return refused(502, "failed", `pi does not find ${added.provider}/${modelId} in its models.json.`);
      return this.#try(own, `${added.provider}/${modelId}`, [apiKey]);
    });
  }

  async make(
    token: string,
    secret: string | undefined,
    name: string,
    language: Language,
    model?: string,
  ): Promise<Answer<{ bot: { id: string; name: string }; chat: string | null; handoff: string | null }>> {
    const given = typeof name === "string" ? name.trim() : "";
    return this.#act(token, secret, async (row) => {
      if (!row.bot) {
        const problem = nameProblem(given);
        if (problem) return refused(400, "invalid", problem);
        if (row.model_ok !== 1 || !row.model) return refused(409, "no-model", "Choose a model that answers first.");
        if (model !== row.model) return refused(409, "no-model", "The model changed on another page: choose it again.");
      }
      let id = row.bot;
      const botName = row.bot_name ?? given;
      try {
        if (!id) {
          id = this.#claimId(given);
          await this.#sql.run("UPDATE setup_links SET bot = ?, bot_name = ?, creating = 1 WHERE id = ?", id, botName, row.id);
          this.#options.print("setup page makes a bot", { link: this.#links.id(row), bot: id });
        } else await this.#sql.run("UPDATE setup_links SET creating = 1 WHERE id = ?", row.id);
        if (!existsSync(join(this.#options.botsDir, id, "bot.json"))) {
          const others = listBots(this.#options.botsDir).filter((each) => each !== id);
          const maker = { person: row.person, command: "pots init", page: scopeOf(row) } as const;
          createBot({ id, name: botName, model: row.model!, firstWake: firstWake({ id }, maker, others, { language }) }, this.#options.botsDir);
        }
        await this.#options.startBot(id);
      } catch (error) {
        await this.#sql.run("UPDATE setup_links SET creating = 0 WHERE id = ?", row.id);
        this.#bump(row.id);
        this.#options.print("setup page: the bot did not start", { link: this.#links.id(row), ...(id ? { bot: id } : {}), error: error instanceof Error ? error.message : String(error) });
        return refused(500, "failed", safeReason(error, [], "the bot did not start"));
      }
      const chat = await this.#handOff(row, id);
      await this.#end(row.id, "made");
      return { ok: true as const, bot: { id, name: botName }, ...(chat === "ended" ? { chat: null, handoff: null } : chat) };
    });
  }

  async #handOff(row: SetupRow, bot: string): Promise<{ chat: string | null; handoff: string | null } | "ended"> {
    let chat: { token: string; handoff: string } | "ended" | undefined;
    try {
      chat = await this.#options.chatLink?.(bot, { local: row.local === 1, lan: row.lan === 1 }, chatToken(row.chat));
    } catch (error) {
      this.#options.print("setup page: no chat link", { bot, error: error instanceof Error ? error.message : String(error) });
    }
    if (chat === "ended") return chat;
    if (!chat) return { chat: null, handoff: null };
    const path = `../../c/${chat.token}/`;
    await this.#sql.run("UPDATE setup_links SET chat = ?, handoff = ? WHERE id = ?", path, chat.handoff, row.id);
    return { chat: path, handoff: chat.handoff };
  }

  async handoff(token: string, secret: string | undefined): Promise<Answer<{ chat: string; handoff: string }>> {
    const found = await this.#links.row(token);
    if (!found) return MISSING;
    return this.#serial(found.id, async () => {
      const row = (await this.#links.byId(found.id))!;
      if (!this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
      const state = this.#links.state(row);
      if (state !== "made" || !row.bot || this.#clock() > (row.ended_at ?? 0) + SETUP_IDLE_MS) return ENDED(state);
      const chat = await this.#handOff(row, row.bot);
      if (chat === "ended") return ENDED(state);
      this.#bump(row.id);
      if (!chat.chat || !chat.handoff) return refused(503, "failed", "The bot has no chat page now: try again in a moment.");
      return { ok: true as const, chat: chat.chat, handoff: chat.handoff };
    });
  }

  #claimId(name: string): string {
    for (;;) {
      const id = idFor(name, this.#options.botsDir);
      try {
        mkdirSync(join(this.#options.botsDir, id), { mode: 0o700 });
        return id;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  async #end(id: number, state: Exclude<SetupState, "open" | "started">): Promise<void> {
    const ended = await this.#links.end(id, state, {}, () => "none");
    if (ended?.login) await this.#options.pages.revoke(ended.login).catch(() => undefined);
    if (ended) this.#options.print("setup link ended", { link: this.#links.id(ended), state });
    this.#bump(id);
    this.#versions.delete(id);
  }

  async checkExpiry(): Promise<void> {
    for (const row of await this.#links.due()) await this.#end(row.id, "expired");
  }

  async status(link: string): Promise<{ state: SetupState; bot?: { id: string; name: string } } | undefined> {
    const row = await this.#links.find(link);
    if (!row) return undefined;
    if (this.#links.state(row) !== row.state) await this.checkExpiry();
    const now = (await this.#links.byId(row.id)) ?? row;
    return { state: this.#links.state(now) as SetupState, ...(now.state === "made" && now.bot ? { bot: { id: now.bot, name: now.bot_name ?? now.bot } } : {}) };
  }

  async revoke(link: string): Promise<string | undefined> {
    const row = await this.#links.find(link);
    if (!row || (row.state !== "open" && row.state !== "started")) return undefined;
    await this.#end(row.id, "revoked");
    return this.#links.id(row);
  }

  async resume(): Promise<void> {
    for (const row of await this.#sql.all<SetupRow>("SELECT * FROM setup_links WHERE creating = 1")) {
      await this.#sql.run("UPDATE setup_links SET creating = 0 WHERE id = ?", row.id);
      if (row.state === "started" && row.bot && existsSync(join(this.#options.botsDir, row.bot, "bot.json"))) await this.#end(row.id, "made");
    }
    await this.#links.resume();
  }

  async lanLive(): Promise<boolean> {
    return (await this.#links.live()).some((row) => row.lan === 1 && this.#links.state(row) !== "expired");
  }

  async cleanup(): Promise<void> {
    await this.#links.forget("state NOT IN ('open', 'started')");
  }

  startCleanup(): void {
    const clean = () => void this.cleanup().catch((error: unknown) => this.#options.print("setup links cleanup failed", { error: String(error) }));
    clean();
    this.#cleaning = setInterval(clean, 86_400_000).unref();
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#cleaning);
    this.#links.stop();
    for (const version of this.#versions.values()) for (const waiter of [...version.waiters]) waiter();
    this.#versions.clear();
  }
}
