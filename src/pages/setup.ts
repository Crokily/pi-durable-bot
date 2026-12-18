import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { ADD_AGY, addLocalModel, aiChoices, type AIChoices, LOCAL_SERVERS, localProblem, serverModels } from "../agent/ai-choices.ts";
import { modelRef } from "../agent/models.ts";
import { createBot, firstWake, idFor, listBots } from "../bot/new-bot.ts";
import type { Language } from "../core/language.ts";
import { safeReason } from "../core/safe-reason.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import { ENDED, STOPPING, Links, MISSING, refused, type Refused, scopeOf, type StartedRow } from "./links.ts";
import { SETUP_WORDS } from "./setup-words.ts";
import type { BotPages } from "./store.ts";

// The setup links of the gateway (/i/<token>/), in its own store in ~/.pots/setup/: the setup page, before any bot
// exists. pots init asks the gateway for one. Start is the consent's "OK, continue": it binds the link to the browser
// and makes the login link (/g/) the page signs in with. The link keeps one current model and the result of its last
// try; create makes the bot with it, and the link keeps the bot's ID, so a press again after a failed start only starts
// the same bot again. The link ends when the bot is made, when the person says no, or an hour after the last action.
// The actions of one link run one after another, in this process (the gateway is one process): a Cancel never meets a
// create half done, and a try never changes the model under a create. While a create runs, the link says so in its
// row ("creating"), so a restart in the middle finishes as made when the bot's folder is whole, and Cancel is refused.

/** A setup link that nobody started stops working after this long. */
export const SETUP_UNOPENED_MS = 3_600_000;
/** A started setup link ends this long after the person's last action. */
export const SETUP_IDLE_MS = 3_600_000;
/** The name of the cookie that binds a setup link to the browser that pressed Start. */
export const SETUP_COOKIE = "pots_setup";
/** The owner ID of the setup store with the PageHost: a bot ID never starts with "~". */
export const SETUP_OWNER = "~setup";
/** How long a page's question for news waits. For tests: change it. */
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
  /** 1: the link is opened on this computer, at 127.0.0.1. */
  local: number;
  /** 1: the link is opened over the local network, at this computer's LAN address. */
  lan: number;
  /** The computer's language, as pots init gave it: the page's language when the browser names none Pots speaks. */
  language: Language;
  /** Who sets up: the user of this computer the gateway runs as. */
  person: string;
  /** The token of the page's login link (/g/), in the setup store. */
  login: string | null;
  /** The current model choice and its last try: ok 1 when it answered. */
  model: string | null;
  model_name: string | null;
  model_ok: number | null;
  model_reason: string | null;
  /** The bot this link made, once its folder was begun. */
  bot: string | null;
  bot_name: string | null;
  /** The chat link's path from this page, and its one-time hand-off code. */
  chat: string | null;
  handoff: string | null;
  /** 1 while a create runs: the bot is being made. */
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
  /** The bot a create began and did not start, with the model it was made with: a press again starts it. */
  readonly reserved?: { id: string; name: string; model: string; modelName: string } | null;
}

type Answer<T> = ({ ok: true } & T) | Refused;

export interface SetupOptions {
  readonly sql: Sql;
  /** The setup store's pages: its login links. */
  readonly pages: BotPages;
  readonly models: () => Models | undefined;
  readonly botsDir: string;
  readonly print: Print;
  readonly clock?: () => number;
  /** pi's default model of a provider, recommended first. */
  readonly defaultModel?: (provider: string) => Promise<string | undefined>;
  /** Ask a model for a word: why it cannot answer, or undefined. */
  readonly tryModel: (models: Models, model: string) => Promise<string | undefined>;
  /** Add pi-agy, for a Google AI subscription: the providers it brought. */
  readonly addAgy: () => Promise<string[]>;
  /** Start the bot of this folder now, in the gateway: resolves when it runs, or throws why it does not. */
  readonly startBot: (id: string) => Promise<void>;
  /**
   * The bot's chat link for the page that made it, with a one-time hand-off code; undefined where there is none.
   * replaces: the token of the hand-off link given before, which ends.
   */
  readonly chatLink?: (bot: string, address: { local: boolean; lan: boolean }, replaces?: string) => Promise<{ token: string; handoff: string } | undefined>;
}

/** The token in a chat link's path from this page (../../c/<token>/). */
const chatToken = (path: string | null) => (path ? /\/c\/([A-Za-z0-9_-]+)\/$/.exec(path)?.[1] : undefined);

/** A name for a bot: on one line, 1 to 80 characters. */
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
  /** A version per live link, for the page's long poll: from the clock, so it grows across restarts too. */
  readonly #versions = new Map<number, { v: number; waiters: Set<() => void> }>();
  /** The actions of each link, one after another: the last one queued. */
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

  /** A new setup link, written before it is given out. */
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

  /** The link with this token, for its page; undefined when there is none. Looking never starts it. */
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

  /** The link's state for its page. after: the v the page has; the answer waits, up to setupTimes.waitMs, for a change. */
  async state(token: string, secret: string | undefined, after?: number): Promise<SetupStateAnswer | undefined> {
    let row = await this.#links.row(token);
    if (!row) return undefined;
    // Only a live link keeps a version in memory: an ended one answers with the version it ended at.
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

  /** The actions of one link, one after another; work runs after the ones queued before it, also after one that failed. */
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

  /** An action on a started link of this browser, after the actions queued before it. */
  async #act<T>(token: string, secret: string | undefined, work: (own: SetupRow) => Promise<Answer<T>>): Promise<Answer<T>> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    return this.#serial(row.id, async () => {
      const own = await this.#own(token, secret);
      return "ok" in own ? own : work(own);
    });
  }

  /** The consent's "OK, continue": the first browser keeps the link, and its login link is made. */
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

  /** A started link of this browser, which the person acts on now: its end moves to an hour from now. */
  async #own(token: string, secret: string | undefined): Promise<SetupRow | Refused> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    if (!this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
    if (this.#stopped && this.#links.state(row) === "started") return STOPPING;
    if (this.#links.state(row) !== "started") return ENDED(this.#links.state(row));
    const until = this.#clock() + SETUP_IDLE_MS;
    // The link ended or reached its time since it was read: the action is refused, as on a link that ended.
    if (!(await this.#links.touch(row, until))) return ENDED(this.#links.state((await this.#links.byId(row.id)) ?? row));
    return { ...row, expires_at: Math.max(row.expires_at, until) };
  }

  /** A login link for the page, in the setup store; the link keeps its token. */
  async #newLogin(row: SetupRow): Promise<SetupRow> {
    const made = await this.#options.pages.login.create({ text: "", local: row.local === 1, lan: row.lan === 1 });
    await this.#sql.run("UPDATE setup_links SET login = ? WHERE id = ?", made.token, row.id);
    if (row.login) await this.#options.pages.revoke(row.login);
    this.#bump(row.id);
    return { ...row, login: made.token };
  }

  /** The person says no on the consent screen: the link ends, and nothing is made. */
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

  /** What pots init offers, in its order, in the page's language. */
  async ais(token: string, secret: string | undefined, language: Language): Promise<Answer<AIChoices>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    return { ok: true, ...(await aiChoices(this.#models(), SETUP_WORDS[language])) };
  }

  /** A fresh login link, when the last one ended (15 minutes after its Start). */
  async login(token: string, secret: string | undefined): Promise<Answer<{ login: string }>> {
    return this.#act(token, secret, async (own) => {
      const current = own.login ? await this.#options.pages.login.view(own.login) : undefined;
      if (own.login && (current?.state === "open" || current?.state === "started")) return { ok: true as const, login: own.login };
      const fresh = await this.#newLogin(own);
      return { ok: true as const, login: fresh.login! };
    });
  }

  /** pi-agy, for a Google AI subscription: Pots adds it, and the page signs in to its provider. */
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

  /** The models pi can use, of a provider or all, pi's default for the provider first. */
  async models(token: string, secret: string | undefined, provider: string | undefined): Promise<Answer<{ models: { ref: string; name: string; recommended?: true }[] }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    if (provider === ADD_AGY) provider = "agy";
    // Not getAvailable(), which without a provider can answer from an older list (aiChoices says why).
    const available: readonly Model<Api>[] = await this.#models().getAvailableOfType("chat", provider);
    const preferred = provider ? await this.#options.defaultModel?.(provider).catch(() => undefined) : undefined;
    const list = available.map((model) => ({ ref: `${model.provider}/${model.id}`, name: model.name, ...(model.id === preferred ? { recommended: true as const } : {}) }));
    return { ok: true, models: [...list.filter((item) => item.recommended), ...list.filter((item) => !item.recommended)] };
  }

  /** Ask the model for a word: one that answers is the current choice; one that does not clears it. */
  async try(token: string, secret: string | undefined, model: string): Promise<Answer<{ model: string; name: string }>> {
    if (typeof model !== "string" || model.length > 400 || !/^[^/\s]+\/\S+$/.test(model)) return refused(400, "invalid", '"model" must be "provider/model".');
    return this.#act(token, secret, (own) => this.#try(own, model));
  }

  /**
   * Try a model: it is the current choice, not good yet, from the moment the try begins, and good only when it answered.
   * typed: what the person typed for it (a server's key), which its reason never shows. A link whose bot is begun keeps
   * the model of that bot.
   */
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
    return reason ? refused(502, "failed", reason) : { ok: true, model: ref, name };
  }

  /**
   * A local server: without a model, the models it lists; with one, it is added to pi's models.json (its own provider
   * ID unless replace) and tried as try() does.
   */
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

  /**
   * Make the bot with the current choice, and start it in the gateway. model: the model the page shows, which must be
   * the current one that answered. The link keeps the bot's ID before its folder is written: a press again, after a
   * failed start or a lost answer, only finishes the same bot, with the name and model it was begun with, and starts it
   * again.
   */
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
      return { ok: true as const, bot: { id, name: botName }, ...chat };
    });
  }

  /**
   * A chat link for the bot this link made, with a one-time hand-off code, kept in the link; the one given before ends.
   * Without one (the bot has no chat page now), the page asks again with handoff().
   */
  async #handOff(row: SetupRow, bot: string): Promise<{ chat: string | null; handoff: string | null }> {
    let chat: { token: string; handoff: string } | undefined;
    try {
      chat = await this.#options.chatLink?.(bot, { local: row.local === 1, lan: row.lan === 1 }, chatToken(row.chat));
    } catch (error) {
      this.#options.print("setup page: no chat link", { bot, error: error instanceof Error ? error.message : String(error) });
    }
    const path = chat ? `../../c/${chat.token}/` : null;
    await this.#sql.run("UPDATE setup_links SET chat = ?, handoff = ? WHERE id = ?", path, chat?.handoff ?? null, row.id);
    return { chat: path, handoff: chat?.handoff ?? null };
  }

  /**
   * A fresh hand-off to the chat of the bot this link made, for the browser that made it: when the first chat link could
   * not be made, or its Start's answer was lost. The hand-off given before ends. Within an hour after the bot was made.
   */
  async handoff(token: string, secret: string | undefined): Promise<Answer<{ chat: string; handoff: string }>> {
    const found = await this.#links.row(token);
    if (!found) return MISSING;
    return this.#serial(found.id, async () => {
      const row = (await this.#links.byId(found.id))!;
      if (!this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
      const state = this.#links.state(row);
      if (state !== "made" || !row.bot || this.#clock() > (row.ended_at ?? 0) + SETUP_IDLE_MS) return ENDED(state);
      const chat = await this.#handOff(row, row.bot);
      this.#bump(row.id);
      if (!chat.chat || !chat.handoff) return refused(503, "failed", "The bot has no chat page now: try again in a moment.");
      return { ok: true as const, chat: chat.chat, handoff: chat.handoff };
    });
  }

  /** A free bot ID for the name, its folder made at once, so two pages at the same time never take the same one. */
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

  /** The link ends, and its login link with it. */
  async #end(id: number, state: Exclude<SetupState, "open" | "started">): Promise<void> {
    const ended = await this.#links.end(id, state, {}, () => "none");
    if (ended?.login) await this.#options.pages.revoke(ended.login).catch(() => undefined);
    if (ended) this.#options.print("setup link ended", { link: this.#links.id(ended), state });
    this.#bump(id);
    // The pages that waited heard of it; an ended link keeps no version in memory.
    this.#versions.delete(id);
  }

  /** End the links whose time has come. */
  async checkExpiry(): Promise<void> {
    for (const row of await this.#links.due()) await this.#end(row.id, "expired");
  }

  /** For pots init, which waits and says what happens: the link's state, and the bot once it is made. */
  async status(link: string): Promise<{ state: SetupState; bot?: { id: string; name: string } } | undefined> {
    const row = await this.#links.find(link);
    if (!row) return undefined;
    if (this.#links.state(row) !== row.state) await this.checkExpiry();
    const now = (await this.#links.byId(row.id)) ?? row;
    return { state: this.#links.state(now) as SetupState, ...(now.state === "made" && now.bot ? { bot: { id: now.bot, name: now.bot_name ?? now.bot } } : {}) };
  }

  /** pots service, or a new pots init: end a link. */
  async revoke(link: string): Promise<string | undefined> {
    const row = await this.#links.find(link);
    if (!row || (row.state !== "open" && row.state !== "started")) return undefined;
    await this.#end(row.id, "revoked");
    return this.#links.id(row);
  }

  /**
   * After a start: a create that a stop or a crash cut off. When the bot's folder is whole, the gateway starts it now as
   * every bot, so the link ends as made, and the page asks for its hand-off; else the page's press again finishes it.
   */
  async resume(): Promise<void> {
    for (const row of await this.#sql.all<SetupRow>("SELECT * FROM setup_links WHERE creating = 1")) {
      await this.#sql.run("UPDATE setup_links SET creating = 0 WHERE id = ?", row.id);
      if (row.state === "started" && row.bot && existsSync(join(this.#options.botsDir, row.bot, "bot.json"))) await this.#end(row.id, "made");
    }
    await this.#links.resume();
  }

  /** Whether a link over the local network is live: the page server listens on the LAN address while one is. */
  async lanLive(): Promise<boolean> {
    return (await this.#links.live()).some((row) => row.lan === 1 && this.#links.state(row) !== "expired");
  }

  /** Forget links that ended a week ago. */
  async cleanup(): Promise<void> {
    await this.#links.forget("state NOT IN ('open', 'started')");
  }

  /** Forget old links now and once a day. */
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
