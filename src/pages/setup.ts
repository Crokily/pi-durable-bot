import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { ADD_AGY, addLocalModel, aiChoices, type AIChoices, LOCAL_SERVERS, localProblem, serverModels } from "../agent/ai-choices.ts";
import { botIds, createBot, firstWake, idFor } from "../bot/new-bot.ts";
import type { Language } from "../core/language.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import { ENDED, Links, MISSING, refused, type Refused, type StartedRow } from "./links.ts";
import { SETUP_WORDS } from "./setup-words.ts";
import type { BotPages } from "./store.ts";

// The setup links of the gateway (/i/<token>/), in its own store in ~/.pots/setup/: the setup page, before any bot
// exists. pots init asks the gateway for one. Start is the consent's "OK, continue": it binds the link to the browser
// and makes the login link (/g/) the page signs in with. The link keeps one current model and the result of its last
// try; create makes the bot with it, and the link keeps the bot's ID, so a press again after a failed start only starts
// the same bot again. The link ends when the bot is made, when the person says no, or an hour after the last action.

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
const MAX_REASON = 300;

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
  /** The bot's chat link for the page that made it, with a one-time hand-off code; undefined where there is none. */
  readonly chatLink?: (bot: string, address: { local: boolean; lan: boolean }) => Promise<{ token: string; handoff: string } | undefined>;
}

/** A reason for the page: one line, short, never a provider's raw JSON. */
function shortReason(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  const json = /\{.*\}/s.exec(text)?.[0];
  if (json) {
    try {
      const value = JSON.parse(json) as { error?: { message?: unknown } | string; message?: unknown };
      const message = typeof value.error === "object" ? value.error?.message : (value.error ?? value.message);
      if (typeof message === "string") text = text.replace(json, message);
    } catch {
      text = text.replace(json, "").trim() || text;
    }
  }
  const line = text.split("\n").find((each) => each.trim())?.trim() ?? "failed";
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON)}…` : line;
}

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
  /** A version per link, for the page's long poll: from the clock, so it grows across restarts too. */
  readonly #versions = new Map<number, { v: number; waiters: Set<() => void> }>();
  /** Links whose try, server lookup or create runs now. */
  readonly #busy = new Map<number, Set<"try" | "create">>();
  #stopped = false;

  private constructor(options: SetupOptions) {
    this.#options = options;
    this.#sql = options.sql;
    this.#clock = options.clock ?? Date.now;
    this.#links = new Links<SetupRow>({ sql: options.sql, table: "setup_links", prefix: "I", wakes: { add: async () => {}, added: () => {} }, clock: this.#clock, expire: () => this.checkExpiry() });
  }

  static async open(options: SetupOptions): Promise<SetupLinks> {
    await options.sql.exec(SCHEMA);
    await addMissingColumns(options.sql, [["setup_links", "lan", "INTEGER NOT NULL DEFAULT 0"]]);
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
    const version = this.#version(row.id);
    if (after !== undefined && version.v <= after && this.#links.state(row) === "started" && this.#links.mine(row, secret) && !this.#stopped) {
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
    };
  }

  /** The consent's "OK, continue": the first browser keeps the link, and its login link is made. */
  async start(token: string, secret: string | undefined): Promise<Answer<{ secret: string; view: SetupView; login: string | null }>> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    const bound = await this.#links.bind(row, secret, (_, now) => now + SETUP_IDLE_MS);
    if (!bound.ok) return bound;
    let current = bound.row;
    if (bound.secret !== secret) this.#options.print("setup page started", { link: this.#links.id(row) });
    if (!current.login) current = await this.#newLogin(current);
    return { ok: true, secret: bound.secret, view: this.#view(current, bound.secret), login: current.login };
  }

  /** A started link of this browser, which the person acts on now: its end moves to an hour from now. */
  async #own(token: string, secret: string | undefined): Promise<SetupRow | Refused> {
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    if (!this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
    if (this.#links.state(row) !== "started" || this.#stopped) return ENDED(this.#links.state(row));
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
    const row = await this.#links.row(token);
    if (!row) return MISSING;
    const state = this.#links.state(row);
    if (state === "started" && !this.#links.mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
    if (state !== "open" && state !== "started") return ENDED(state);
    await this.#end(row.id, "cancelled");
    return { ok: true };
  }

  /** What pots init offers, in its order, in the page's language. */
  async ais(token: string, secret: string | undefined, language: Language): Promise<Answer<AIChoices>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    return { ok: true, ...(await aiChoices(this.#models(), SETUP_WORDS[language])) };
  }

  /** A fresh login link, when the last one ended (15 minutes after its Start). */
  async login(token: string, secret: string | undefined): Promise<Answer<{ login: string }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    const current = own.login ? await this.#options.pages.login.view(own.login) : undefined;
    if (own.login && (current?.state === "open" || current?.state === "started")) return { ok: true, login: own.login };
    const fresh = await this.#newLogin(own);
    return { ok: true, login: fresh.login! };
  }

  /** pi-agy, for a Google AI subscription: Pots adds it, and the page signs in to its provider. */
  async addAgy(token: string, secret: string | undefined): Promise<Answer<{ provider: string }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    try {
      const providers = await this.#options.addAgy();
      if (!providers.includes("agy")) return refused(502, "failed", `pi-agy brought no "agy" provider (it brought ${providers.join(", ") || "none"}).`);
    } catch (error) {
      return refused(502, "failed", `pi-agy could not be added: ${shortReason(error)}`);
    }
    this.#bump(own.id);
    return { ok: true, provider: "agy" };
  }

  /** The models pi can use, of a provider or all, pi's default for the provider first. */
  async models(token: string, secret: string | undefined, provider: string | undefined): Promise<Answer<{ models: { ref: string; name: string; recommended?: true }[] }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    if (provider === ADD_AGY) provider = "agy";
    const available: readonly Model<Api>[] = await this.#models().getAvailable(provider);
    const preferred = provider ? await this.#options.defaultModel?.(provider).catch(() => undefined) : undefined;
    const list = available.map((model) => ({ ref: `${model.provider}/${model.id}`, name: model.name, ...(model.id === preferred ? { recommended: true as const } : {}) }));
    return { ok: true, models: [...list.filter((item) => item.recommended), ...list.filter((item) => !item.recommended)] };
  }

  /** Ask the model for a word: one that answers is the current choice; one that does not clears it. */
  async try(token: string, secret: string | undefined, model: string): Promise<Answer<{ model: string; name: string }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    if (typeof model !== "string" || model.length > 400 || !/^[^/\s]+\/\S+$/.test(model)) return refused(400, "invalid", '"model" must be "provider/model".');
    return this.#alone(own.id, "try", () => this.#try(own, model));
  }

  async #try(row: SetupRow, ref: string): Promise<Answer<{ model: string; name: string }>> {
    const models = this.#models();
    const slash = ref.indexOf("/");
    const found = models.getModel(ref.slice(0, slash), ref.slice(slash + 1));
    const usable = found !== undefined && (await models.getAvailable(found.provider)).some((item) => item.id === found.id);
    let reason = usable ? undefined : `pi cannot use ${ref} on this computer: sign in or add a key first.`;
    if (!reason) reason = await this.#options.tryModel(models, ref).then((problem) => (problem === undefined ? undefined : shortReason(problem)), shortReason);
    const name = found?.name ?? ref;
    await this.#sql.run("UPDATE setup_links SET model = ?, model_name = ?, model_ok = ?, model_reason = ? WHERE id = ?", ref, name, reason ? 0 : 1, reason ?? null, row.id);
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
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    const server = LOCAL_SERVERS.find((item) => item.provider === input.server);
    if (!server) return refused(400, "invalid", `"server" must be one of ${LOCAL_SERVERS.map((item) => item.provider).join(", ")}.`);
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const baseUrl = text(input.baseUrl);
    const apiKey = text(input.apiKey);
    const modelId = text(input.model);
    const contextWindow = input.contextWindow === undefined ? 32_768 : Number(input.contextWindow);
    const problem = localProblem({ baseUrl, apiKey, ...(modelId ? { modelId, contextWindow } : {}) });
    if (problem) return refused(400, "invalid", problem);
    return this.#alone(own.id, "try", async () => {
      if (!modelId) {
        const listed = await serverModels(baseUrl, apiKey || "none");
        if (listed.ok) return { ok: true as const, models: listed.models.map((id) => ({ id, name: id })) };
        if (listed.code === "unreachable") return refused(502, "unreachable", `Pots cannot reach ${baseUrl}.`);
        if (listed.code === "unauthorized") return refused(401, "unauthorized", `The server at ${baseUrl} does not accept this key.`);
        return refused(422, "no-list", `The server at ${baseUrl} gives no list of its models: type the model ID.`);
      }
      let added: Awaited<ReturnType<typeof addLocalModel>>;
      try {
        added = await addLocalModel(this.#models(), { provider: server.provider, baseUrl, apiKey, modelId, contextWindow, replace: input.replace === true });
      } catch (error) {
        return refused(400, "invalid", shortReason(error));
      }
      if (!added.model) return refused(502, "failed", `pi does not find ${added.provider}/${modelId} in its models.json.`);
      return this.#try(own, `${added.provider}/${modelId}`);
    });
  }

  /**
   * Make the bot with the current choice, and start it in the gateway. The link keeps the bot's ID before its folder is
   * written: a press again, after a failed start or a lost answer, only finishes the same bot and starts it again.
   */
  async make(token: string, secret: string | undefined, name: string, language: Language): Promise<Answer<{ bot: { id: string; name: string }; chat: string | null; handoff: string | null }>> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    const given = typeof name === "string" ? name.trim() : "";
    if (!own.bot) {
      const problem = nameProblem(given);
      if (problem) return refused(400, "invalid", problem);
      if (own.model_ok !== 1 || !own.model) return refused(409, "no-model", "Choose a model that answers first.");
    }
    return this.#alone(own.id, "create", async () => {
      const row = (await this.#links.byId(own.id))!;
      let id = row.bot;
      const botName = row.bot_name ?? given;
      try {
        if (!id) {
          id = this.#claimId(given);
          await this.#sql.run("UPDATE setup_links SET bot = ?, bot_name = ? WHERE id = ?", id, botName, row.id);
          this.#options.print("setup page makes a bot", { link: this.#links.id(row), bot: id });
        }
        if (!existsSync(join(this.#options.botsDir, id, "bot.json"))) {
          const others = botIds(this.#options.botsDir).filter((each) => each !== id);
          const maker = { person: row.person, command: "pots init", page: true } as const;
          createBot({ id, name: botName, model: row.model!, firstWake: firstWake({ id }, maker, others, { language }) }, this.#options.botsDir);
        }
        await this.#options.startBot(id);
      } catch (error) {
        this.#bump(row.id);
        this.#options.print("setup page: the bot did not start", { link: this.#links.id(row), ...(id ? { bot: id } : {}), error: error instanceof Error ? error.message : String(error) });
        return refused(500, "failed", shortReason(error));
      }
      let chat: { token: string; handoff: string } | undefined;
      try {
        chat = await this.#options.chatLink?.(id, { local: row.local === 1, lan: row.lan === 1 });
      } catch (error) {
        this.#options.print("setup page: no chat link", { bot: id, error: error instanceof Error ? error.message : String(error) });
      }
      const path = chat ? `../../c/${chat.token}/` : null;
      await this.#sql.run("UPDATE setup_links SET chat = ?, handoff = ? WHERE id = ?", path, chat?.handoff ?? null, row.id);
      await this.#end(row.id, "made");
      return { ok: true, bot: { id, name: botName }, chat: path, handoff: chat?.handoff ?? null };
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

  /** One action of a kind at a time per link. */
  async #alone<T>(id: number, kind: "try" | "create", work: () => Promise<Answer<T>>): Promise<Answer<T>> {
    const running = this.#busy.get(id) ?? new Set();
    if (running.has(kind)) return refused(409, "busy", kind === "create" ? "The bot is being made." : "A try runs on this page already.");
    running.add(kind);
    this.#busy.set(id, running);
    try {
      return await work();
    } finally {
      running.delete(kind);
      if (running.size === 0) this.#busy.delete(id);
    }
  }

  /** The link ends, and its login link with it. */
  async #end(id: number, state: Exclude<SetupState, "open" | "started">): Promise<void> {
    const ended = await this.#links.end(id, state, {}, () => "none");
    if (ended?.login) await this.#options.pages.revoke(ended.login).catch(() => undefined);
    if (ended) this.#options.print("setup link ended", { link: this.#links.id(ended), state });
    this.#bump(id);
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

  async resume(): Promise<void> {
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

  stop(): void {
    this.#stopped = true;
    this.#links.stop();
    for (const version of this.#versions.values()) for (const waiter of [...version.waiters]) waiter();
  }
}
