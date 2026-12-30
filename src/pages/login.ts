import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType, Credential, CredentialStore, Models } from "@earendil-works/pi-ai";
import { CredentialSynchronizationError, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ADD_AGY, aiChoices, literalKey } from "../agent/ai-choices.ts";
import { KeyRefused, piFeatureOff, tryingKeys } from "../agent/models.ts";
import type { Language } from "../core/language.ts";
import { noConnection } from "../core/proxy.ts";
import { safeReason } from "../core/safe-reason.ts";
import { addMissingColumns, type Sql } from "../core/sql.ts";
import { formatTime } from "../core/time.ts";
import type { Print } from "../gateway/config.ts";
import { SETUP_WORDS } from "./setup-words.ts";
import { ENDED, STOPPING, type LinkWakes, LINK_KEEP_MS, Links, MISSING, refused, type Scope, scopeOf, type StartedRow } from "./links.ts";

// pi reads a stored key as a config value, where "!" runs a command and "$NAME" reads the environment: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/resolve-config-value.ts#L138-L144

export const LOGIN_UNOPENED_MS = 3_600_000;
/** As long as pi waits on an OpenAI device code: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/oauth/openai-codex.ts#L31 */
export const LOGIN_MINUTES = 15;
export const LOGIN_COOKIE = "pots_login";
export const loginTimes = { waitMs: 20_000 };

const MAX_TEXT = 2_000;
const MAX_ANSWER = 8_192;
const MAX_SHOWN = 2_000;
const MAX_LISTED = 12;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_login_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  provider TEXT,
  text TEXT NOT NULL DEFAULT '',
  made_for TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER,
  browser TEXT,
  running TEXT,
  failed INTEGER NOT NULL DEFAULT 0,
  ended_at INTEGER,
  woken_at INTEGER
);
CREATE TABLE IF NOT EXISTS bot_logins (
  link_id INTEGER NOT NULL,
  n INTEGER NOT NULL,
  provider TEXT NOT NULL,
  way TEXT NOT NULL,
  at INTEGER NOT NULL,
  note TEXT NOT NULL,
  woken_at INTEGER,
  PRIMARY KEY (link_id, n)
);
`;

type Stored = "open" | "started" | "done" | "expired" | "revoked" | "restarted";

interface LinkRow extends StartedRow {
  provider: string | null;
  text: string;
  state: Stored;
  running: string | null;
  failed: number;
  local: number;
  lan: number;
}

interface LoginRow {
  link_id: number;
  n: number;
  provider: string;
  way: AuthType;
  at: number;
  note: string;
  woken_at: number | null;
}

export interface Choice {
  readonly id: string;
  readonly name: string;
  readonly detail?: string;
  readonly icon?: string;
  readonly replaces: boolean;
  readonly stored?: string;
}

interface Said {
  readonly message: string;
  readonly links: readonly { url: string; label?: string }[];
}

type Shown =
  | { readonly type: "auth_url"; readonly url: string; readonly instructions?: string }
  | { readonly type: "device_code"; readonly userCode: string; readonly verificationUri: string; readonly expiresAt?: number }
  | ({ readonly type: "info" } & Said)
  | { readonly type: "progress"; readonly message: string };

export type Question =
  | { readonly id: string; readonly type: "text" | "secret" | "manual_code"; readonly message: string; readonly placeholder?: string }
  | { readonly id: string; readonly type: "replace"; readonly provider: string }
  | {
      readonly id: string;
      readonly type: "select";
      readonly message: string;
      readonly options: readonly { id: string; label: string; description?: string; recommended?: boolean }[];
      readonly hidden: readonly string[];
    };

export type Outcome =
  | {
      readonly ok: true;
      readonly provider: string;
      readonly name: string;
      readonly icon?: string;
      readonly way: AuthType;
      readonly replaced: boolean;
      readonly said?: readonly Said[];
      readonly model?: string;
      readonly modelProblem?: string;
      readonly noConnection?: boolean;
      readonly judge?: string;
      readonly judgeProblem?: string;
      readonly models: number;
    }
  | {
      readonly ok: false;
      readonly provider: string;
      readonly name: string;
      readonly icon?: string;
      readonly way: AuthType;
      readonly cancelled: boolean;
      readonly superseded?: boolean;
      readonly refused?: boolean;
      readonly noConnection?: boolean;
      readonly error: string;
    };

export interface LoginState {
  readonly id: string;
  readonly state: Stored;
  readonly mine: boolean;
  readonly now: number;
  readonly expires: number;
  readonly started: number | null;
  readonly version: number;
  readonly provider: string | null;
  readonly choices?: { readonly oauth: readonly Choice[]; readonly api_key: readonly Choice[] };
  readonly login?: { readonly provider: string; readonly name: string; readonly icon?: string; readonly way: AuthType; readonly replaces: boolean; readonly events: readonly Shown[]; readonly question?: Question };
  readonly outcomes?: readonly Outcome[];
}

export interface LoginView {
  readonly id: string;
  readonly state: Stored;
  readonly text: string;
  readonly provider: string | null;
  readonly expiresAt: number;
  readonly startedAt: number | null;
  readonly mine: boolean;
  readonly madeFor: string | null;
  readonly signedIn: number;
  readonly scope: Scope;
}

export type LoginStart = { ok: true; secret: string; view: LoginView } | { ok: false; status: number; code: string; error: string };
export type Acted = { ok: true } | { ok: false; status: number; code?: string; error: string };

export interface LoginOptions {
  readonly sql: Sql;
  readonly models: () => Models | undefined;
  readonly wakes: LinkWakes;
  readonly print: Print;
  readonly clock?: () => number;
  readonly deviceId?: () => Promise<string>;
  readonly defaultModel?: (provider: string) => Promise<string | undefined>;
  readonly tryModel?: (models: Models, model: string) => Promise<string | undefined>;
  readonly tryJudge?: (models: Models, judge: string) => Promise<string | undefined>;
}

interface Live {
  version: number;
  waiters: Set<() => void>;
  beginning?: boolean;
  login?: Running;
  outcomes: Outcome[];
}

interface Running {
  readonly provider: string;
  readonly name: string;
  readonly icon?: string;
  readonly way: AuthType;
  readonly local: boolean;
  replaces: boolean;
  readonly confirmed?: string;
  readonly abort: AbortController;
  stopped?: "cancelled" | "ended" | "superseded";
  finishing?: boolean;
  events: Shown[];
  question?: Question & { resolve(value: string): void; reject(error: Error): void };
  typed: string[];
}

const linkId = (row: { id: number }) => `G${row.id}`;
const madeFor = (person: string | null) => person ?? "anyone";
const wayWords = (way: AuthType) => (way === "oauth" ? "subscription" : "API key");
const clip = (text: string) => (text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text);

function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}

/** pi queues logins per provider too, but does not say when one starts: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L584-L602 */
const turns = new WeakMap<object, Map<string, Promise<void>>>();

async function turn(models: object, provider: string, signal: AbortSignal, waiting: () => void): Promise<() => void> {
  let queue = turns.get(models);
  if (!queue) turns.set(models, (queue = new Map()));
  const before = queue.get(provider);
  let end!: () => void;
  const mine = new Promise<void>((resolve) => (end = resolve));
  const tail = (before ?? Promise.resolve()).then(() => mine);
  queue.set(provider, tail);
  void tail.then(() => {
    if (queue.get(provider) === tail) queue.delete(provider);
  });
  if (before) {
    waiting();
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(abortError(signal));
        const stop = () => reject(abortError(signal));
        signal.addEventListener("abort", stop, { once: true });
        void before.then(() => {
          signal.removeEventListener("abort", stop);
          resolve();
        });
      });
    } catch (error) {
      end();
      throw error;
    }
  }
  return end;
}

const signIns = new WeakMap<object, Map<string, Running[]>>();

function signInsOf(models: object, provider: string): Running[] {
  let byProvider = signIns.get(models);
  if (!byProvider) signIns.set(models, (byProvider = new Map()));
  let list = byProvider.get(provider);
  if (!list) byProvider.set(provider, (list = []));
  return list;
}

function supersede(login: Running): void {
  if (login.stopped) return;
  login.stopped = "superseded";
  login.abort.abort(new Error(`A newer sign-in to ${login.name} took its place.`));
}

function waitsForPerson(models: object, login: Running): void {
  login.finishing = false;
  const list = signIns.get(models)?.get(login.provider) ?? [];
  const at = list.indexOf(login);
  if (at >= 0 && at < list.length - 1) supersede(login);
}

/** pi writes way IDs as device_code (https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/oauth/openai-codex.ts#L33), device-code (https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/oauth/radius.ts#L25) and copy_code (https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/auth/oauth/anthropic.ts#L25). */
const loose = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, "");
const COMPUTER_ONLY = new Set(["credentialchain", "awsprofile", "adc", "applicationdefaultcredentials", "serviceaccount"]);
const OTHER_DEVICE = new Set(["devicecode", "copycode", "device", "headless"]);

export function optionsForAnotherDevice(options: readonly { id: string; label: string; description?: string }[]): { options: { id: string; label: string; description?: string; recommended?: boolean }[]; hidden: string[] } {
  const hidden = options.filter((option) => COMPUTER_ONLY.has(loose(option.id))).map((option) => option.label);
  const shown = options.filter((option) => !COMPUTER_ONLY.has(loose(option.id)));
  const best = shown.find((option) => OTHER_DEVICE.has(loose(option.id)));
  const browser = shown.some((option) => loose(option.id).includes("browser"));
  if (!best || !browser) return { options: shown.map((option) => ({ ...option })), hidden };
  const plain = (label: string) => label.replace(/\s*\((default|recommended)\)\s*$/i, "");
  return {
    options: [best, ...shown.filter((option) => option !== best)].map((option) => ({ ...option, label: plain(option.label), ...(option === best ? { recommended: true } : {}) })),
    hidden,
  };
}

export class BotLogins {
  readonly #options: LoginOptions;
  readonly #sql: Sql;
  readonly #clock: () => number;
  readonly #links: Links<LinkRow>;
  readonly #live = new Map<number, Live>();
  #stopped = false;
  onEnd: ((id: string) => void) | undefined;

  private constructor(options: LoginOptions) {
    this.#options = options;
    this.#sql = options.sql;
    this.#clock = options.clock ?? Date.now;
    this.#links = new Links<LinkRow>({ sql: options.sql, table: "bot_login_links", prefix: "G", wakes: options.wakes, clock: this.#clock, expire: () => this.checkExpiry(), finish: () => this.#finishAll(), print: options.print });
  }

  static async open(options: LoginOptions): Promise<BotLogins> {
    await options.sql.exec(SCHEMA);
    await addMissingColumns(options.sql, [
      ["bot_login_links", "local", "INTEGER NOT NULL DEFAULT 0"],
      ["bot_login_links", "lan", "INTEGER NOT NULL DEFAULT 0"],
    ]);
    return new BotLogins(options);
  }

  #models(): Models {
    const models = this.#options.models();
    if (!models) throw new Error("pi's models are not loaded in this process");
    return models;
  }

  async #choices(language: Language = "en"): Promise<{ oauth: Choice[]; api_key: Choice[] }> {
    const models = this.#models();
    const stored = await storedCredentials(models);
    const offered = await aiChoices(models, SETUP_WORDS[language], false);
    const choice = (item: { id: string; name: string; detail?: string; icon?: string }): Choice => {
      const now = stored.get(item.id);
      return { ...item, replaces: now !== undefined, ...(now === undefined ? {} : { stored: now }) };
    };
    return {
      oauth: [...offered.subscriptions.filter((item) => item.id !== ADD_AGY), ...offered.more].map(choice),
      api_key: offered.apiKey.map(choice),
    };
  }

  async providerName(id: string, language: Language = "en"): Promise<string | undefined> {
    const choices = await this.#choices(language).catch(() => undefined);
    return [...(choices?.oauth ?? []), ...(choices?.api_key ?? [])].find((item) => item.id === id)?.name ?? this.#options.models()?.getProvider(id)?.name;
  }

  async create(input: { provider?: string; text?: string; person?: string; local?: boolean; lan?: boolean }): Promise<{ id: string; token: string; expiresAt: number }> {
    const text = (input.text ?? "").trim();
    if (text.length > MAX_TEXT) throw new Error(`--text is longer than ${MAX_TEXT} characters`);
    const person = input.person?.trim() || null;
    if (person && (person.length > 200 || /[\u0000-\u001f\u007f]/.test(person))) throw new Error("bad --for: a person's address, on one line");
    const provider = input.provider?.trim() || null;
    if (provider) {
      const choices = await this.#choices();
      if (![...choices.oauth, ...choices.api_key].some((choice) => choice.id === provider)) {
        const ids = [...new Set([...choices.oauth, ...choices.api_key].map((choice) => choice.id))].sort();
        const why = this.#models().getProvider(provider)?.auth.oauth ? "Pots does not offer its login" : "pi has no login or API key for it";
        throw new Error(`bad --provider ${JSON.stringify(provider)}: ${why}. pi's providers: ${ids.join(", ")}`);
      }
    } else this.#models();
    const made = await this.#links.make({ provider, text, made_for: person, local: input.local ? 1 : 0, lan: input.lan ? 1 : 0 }, this.#clock() + LOGIN_UNOPENED_MS);
    this.#options.print("login link made", { link: made.link, ...(provider ? { provider } : {}) });
    return { id: made.link, token: made.token, expiresAt: made.expiresAt };
  }

  #row(token: string): Promise<LinkRow | undefined> {
    return this.#links.row(token);
  }

  #state(row: LinkRow): Stored {
    return this.#links.state(row) as Stored;
  }

  #mine(row: LinkRow, secret: string | undefined): boolean {
    return this.#links.mine(row, secret);
  }

  async #view(row: LinkRow, secret?: string): Promise<LoginView> {
    const logins = (await this.#sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM bot_logins WHERE link_id = ?", row.id))!.n;
    return {
      signedIn: logins,
      id: linkId(row),
      state: this.#state(row),
      text: row.text,
      provider: row.provider,
      expiresAt: row.expires_at,
      startedAt: row.started_at,
      mine: this.#mine(row, secret),
      madeFor: row.made_for,
      scope: scopeOf(row),
    };
  }

  async view(token: string, secret?: string): Promise<LoginView | undefined> {
    const row = await this.#row(token);
    if (!row) return undefined;
    if (this.#state(row) !== row.state) await this.checkExpiry();
    return this.#view(row, secret);
  }

  async state(token: string, secret: string | undefined, after?: number, language: Language = "en"): Promise<LoginState | undefined> {
    let row = await this.#row(token);
    if (!row) return undefined;
    const live = this.#state(row) === "started" && !this.#stopped ? this.#liveOf(row.id) : this.#live.get(row.id);
    if (after !== undefined && live && live.version <= after && this.#state(row) === "started" && this.#mine(row, secret) && !this.#stopped) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          live.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, loginTimes.waitMs);
        live.waiters.add(done);
      });
      row = (await this.#row(token)) ?? row;
    }
    if (this.#state(row) !== row.state) await this.checkExpiry();
    const now = this.#clock();
    const base = { id: linkId(row), state: this.#state(row), mine: this.#mine(row, secret), now, expires: row.expires_at, started: row.started_at, provider: row.provider };
    const current = this.#live.get(row.id);
    if (!base.mine || base.state !== "started") return { ...base, version: current?.version ?? 0, ...(base.mine && current ? { outcomes: current.outcomes } : {}) };
    const login = current?.login;
    const choices = await this.#choices(language);
    const named = <T extends { provider: string; name: string; way?: string }>(item: T): T => {
      const found = (item.way === "api_key" ? choices.api_key : choices.oauth).find((each) => each.id === item.provider);
      return found ? { ...item, name: found.name } : item;
    };
    return {
      ...base,
      version: current?.version ?? 0,
      choices,
      ...(login
        ? {
            login: {
              provider: login.provider,
              name: named(login).name,
              ...(login.icon ? { icon: login.icon } : {}),
              way: login.way,
              replaces: login.replaces,
              events: login.events,
              ...(login.question ? { question: publicQuestion(login.question) } : {}),
            },
          }
        : {}),
      outcomes: (current?.outcomes ?? []).map(named),
    };
  }

  async start(token: string, secret: string | undefined): Promise<LoginStart> {
    const row = await this.#row(token);
    if (!row) return MISSING;
    const bound = await this.#links.bind(row, secret, (_, now) => now + LOGIN_MINUTES * 60_000);
    if (!bound.ok) return bound;
    if (bound.secret !== secret) {
      this.#liveOf(row.id);
      this.#options.print("login page started", { link: linkId(row) });
    }
    return { ok: true, secret: bound.secret, view: await this.#view(bound.row, bound.secret) };
  }

  async #own(token: string, secret: string | undefined): Promise<{ row: LinkRow; live: Live } | Extract<Acted, { ok: false }>> {
    const row = await this.#row(token);
    if (!row) return MISSING;
    if (!this.#mine(row, secret)) return refused(403, "elsewhere", "Only the device that pressed Start can use this link.");
    if (this.#stopped && this.#state(row) === "started") return STOPPING;
    if (this.#state(row) !== "started") return ENDED(this.#state(row));
    return { row, live: this.#liveOf(row.id) };
  }

  async begin(token: string, secret: string | undefined, provider: string, way: AuthType, replace?: string, language: Language = "en"): Promise<Acted> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    const { row, live } = own;
    if (live.login || live.beginning) return { ok: false, status: 409, code: "busy", error: "A sign-in runs on this page already." };
    if (way !== "oauth" && way !== "api_key") return { ok: false, status: 400, error: '"way" must be "oauth" or "api_key"' };
    live.beginning = true;
    let choices: { oauth: Choice[]; api_key: Choice[] };
    try {
      choices = await this.#choices(language);
    } finally {
      live.beginning = false;
    }
    if (this.#stopped) return STOPPING;
    if (this.#live.get(row.id) !== live) return { ok: false, status: 410, code: "ended", error: "This link has ended." };
    const choice = choices[way].find((item) => item.id === provider);
    if (!choice) return { ok: false, status: 400, error: `pi has no ${way === "oauth" ? "subscription login" : "API key"} for ${JSON.stringify(provider)}` };
    const confirmed = typeof replace === "string" && replace.length <= 100 ? { confirmed: replace } : {};
    const login: Running = { provider, name: choice.name, ...(choice.icon ? { icon: choice.icon } : {}), way, local: row.local === 1, replaces: choice.replaces, ...confirmed, abort: new AbortController(), events: [], typed: [] };
    live.login = login;
    await this.#sql.run("UPDATE bot_login_links SET running = ? WHERE id = ?", provider, row.id);
    this.#bump(live);
    this.#options.print("login page signs in", { link: linkId(row), provider, way });
    void this.#run(row, live, login).catch((error: unknown) => this.#options.print("login page failed", { link: linkId(row), error: error instanceof Error ? error.message : String(error) }));
    return { ok: true };
  }

  async answer(token: string, secret: string | undefined, question: string, value: string): Promise<Acted> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    const open = own.live.login?.question;
    if (!open || open.id !== question) return { ok: false, status: 409, code: "gone", error: "This question is no longer open." };
    if (typeof value !== "string" || value.length > MAX_ANSWER) return { ok: false, status: 400, error: `the answer must be text of at most ${MAX_ANSWER} characters` };
    const answer = value.trim();
    if (open.type === "select" && !open.options.some((option) => option.id === answer)) return { ok: false, status: 400, error: "choose one of the options" };
    if (open.type === "replace" && answer !== "replace" && answer !== "cancel") return { ok: false, status: 400, error: '"replace" or "cancel"' };
    if ((open.type === "secret" || open.type === "manual_code") && answer === "") return { ok: false, status: 400, error: "It cannot be empty." };
    if (/[\u0000-\u001f\u007f]/.test(answer)) return { ok: false, status: 400, error: "It has a line break or another control character; paste it again." };
    own.live.login!.question = undefined;
    own.live.login!.finishing = true;
    this.#bump(own.live);
    open.resolve(answer);
    return { ok: true };
  }

  async cancel(token: string, secret: string | undefined): Promise<Acted> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    const login = own.live.login;
    if (login) {
      login.stopped = "cancelled";
      login.abort.abort(new Error("Cancelled."));
    }
    return { ok: true };
  }

  async done(token: string, secret: string | undefined): Promise<Acted & { signedIn?: number }> {
    const own = await this.#own(token, secret);
    if ("ok" in own) return own;
    await this.#finish(own.row.id, "done");
    const logins = (await this.#sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM bot_logins WHERE link_id = ?", own.row.id))!.n;
    return { ok: true, signedIn: logins };
  }

  async revoke(link: string): Promise<string | undefined> {
    const row = await this.#links.find(link);
    if (!row || row.state === "revoked") return undefined;
    await this.#finish(row.id, "revoked");
    return linkId(row);
  }

  async list(): Promise<{ link: string; token: string; scope: Scope; for: string | null; provider: string | null; created: number; expires: number; state: Stored; started: number | null; ended: number | null; signedIn: string[] }[]> {
    const rows = await this.#sql.all<LinkRow>("SELECT * FROM bot_login_links WHERE state != 'revoked' ORDER BY id");
    const logins = await this.#sql.all<LoginRow>("SELECT * FROM bot_logins ORDER BY link_id, n");
    return rows.map((row) => ({
      link: linkId(row),
      token: row.token,
      scope: scopeOf(row),
      for: row.made_for,
      provider: row.provider,
      created: row.created_at,
      expires: row.expires_at,
      state: this.#state(row),
      started: row.started_at,
      ended: row.ended_at,
      signedIn: logins.filter((login) => login.link_id === row.id).map((login) => `${login.provider} (${wayWords(login.way)})`),
    }));
  }

  #liveOf(id: number): Live {
    let live = this.#live.get(id);
    if (!live) {
      live = { version: 1, waiters: new Set(), outcomes: [] };
      this.#live.set(id, live);
    }
    return live;
  }

  #bump(live: Live): void {
    live.version += 1;
    for (const waiter of [...live.waiters]) waiter();
  }

  #ask(live: Live, login: Running, shown: Question, signals: readonly AbortSignal[]): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      waitsForPerson(this.#models(), login);
      const aborted = signals.find((signal) => signal.aborted);
      if (aborted) return reject(abortError(aborted));
      const withdraw = (signal: AbortSignal) => () => {
        if (login.question?.id !== shown.id) return;
        login.question = undefined;
        if (signal !== login.abort.signal) login.finishing = true;
        this.#bump(live);
        reject(abortError(signal));
      };
      for (const signal of signals) signal.addEventListener("abort", withdraw(signal), { once: true });
      const answer = (value: string) => {
        if (shown.type === "secret" || shown.type === "manual_code") login.typed.push(value);
        resolve(value);
      };
      login.question = { ...shown, resolve: answer, reject } as NonNullable<Running["question"]>;
      this.#bump(live);
    });
  }

  #interaction(live: Live, login: Running): AuthInteraction {
    return {
      signal: login.abort.signal,
      prompt: async (prompt: AuthPrompt) => {
        const signals = [login.abort.signal, ...(prompt.signal ? [prompt.signal] : [])];
        const id = randomBytes(9).toString("base64url");
        if (prompt.type === "select") {
          const shaped = login.local ? { options: prompt.options.map((option) => ({ ...option })), hidden: [] } : optionsForAnotherDevice(prompt.options);
          if (shaped.options.length === 0) throw new Error(`${shaped.hidden.join(", ")} must be set up on the computer itself, not from a page.`);
          return this.#ask(live, login, { id, type: "select", message: clip(prompt.message), options: shaped.options, hidden: shaped.hidden }, signals);
        }
        return this.#ask(live, login, { id, type: prompt.type, message: clip(prompt.message), ...(prompt.placeholder ? { placeholder: clip(prompt.placeholder) } : {}) }, signals);
      },
      notify: (event: AuthEvent) => {
        const shown = showEvent(event, this.#clock());
        if (!shown) return;
        login.events = [...login.events.filter((item) => !(shown.type === "progress" && item.type === "progress")), shown].slice(-20);
        this.#bump(live);
        if (shown.type === "auth_url" || shown.type === "device_code") waitsForPerson(this.#models(), login);
      },
    };
  }

  async #checkReplaces(live: Live, login: Running): Promise<void> {
    const now = (await storedCredentials(this.#models())).get(login.provider);
    login.replaces = now !== undefined;
    if (now !== undefined && now !== login.confirmed) {
      this.#bump(live);
      const answer = await this.#ask(live, login, { id: randomBytes(9).toString("base64url"), type: "replace", provider: login.name }, [login.abort.signal]);
      if (answer !== "replace") {
        login.stopped = "cancelled";
        throw new Error("Cancelled.");
      }
    }
  }

  async #run(row: LinkRow, live: Live, login: Running): Promise<void> {
    const models = this.#models();
    const way = wayWords(login.way);
    let committed = false;
    let replaced = false;
    let failure: Extract<Outcome, { ok: false }> | undefined;
    let end: (() => void) | undefined;
    const contenders = signInsOf(models, login.provider);
    for (const older of contenders) if (!older.finishing) supersede(older);
    contenders.push(login);
    try {
      end = await turn(models, login.provider, login.abort.signal, () => {
        login.events = [...login.events, { type: "progress", message: `Waiting for another sign-in to ${login.name} to end…` }];
        this.#bump(live);
      });
      login.events = login.events.filter((item) => item.type !== "progress");
      await this.#checkReplaces(live, login);
      const before = await this.#storedLogin(login.provider);
      const deviceId = this.#options.deviceId ? await this.#options.deviceId() : undefined;
      const interaction = login.way === "api_key" ? storedLiterally(tryingKeys(models, login.provider, this.#interaction(live, login), await this.#defaultModel(login.provider), (model) => this.#trying(live, login, model))) : this.#interaction(live, login);
      try {
        await models.login(login.provider, login.way, interaction, deviceId ? { getDeviceId: () => deviceId } : {});
      } catch (error) {
        if (!(error instanceof CredentialSynchronizationError)) throw error;
        this.#options.print("login page: pi saved the login but did not update its models", { link: linkId(row), provider: login.provider });
      }
      committed = true;
      savesByProvider.set(login.provider, (savesByProvider.get(login.provider) ?? 0) + 1);
      const after = before && (await this.#storedLogin(login.provider));
      replaced = after !== undefined && !isDeepStrictEqual(before, after);
    } catch (error) {
      const superseded = login.stopped === "superseded";
      const refusedKey = error instanceof KeyRefused && !login.stopped;
      const reason =
        login.stopped === "cancelled" ? "Cancelled." : superseded ? `A sign-in to ${login.name} that began later, on another link, took its place.` : safeReason(error, login.typed, "the sign-in failed");
      failure = { ok: false, provider: login.provider, name: login.name, ...(login.icon ? { icon: login.icon } : {}), way: login.way, cancelled: login.stopped === "cancelled", ...(superseded ? { superseded } : {}), ...(refusedKey ? { refused: true } : {}), ...(!login.stopped && noConnection(error) ? { noConnection: true } : {}), error: clip(reason) };
    } finally {
      end?.();
      contenders.splice(contenders.indexOf(login), 1);
    }
    login.question?.reject(new Error("The sign-in ended."));
    login.question = undefined;
    if (!committed) {
      if (this.#stopped) return;
      if (live.login === login) live.login = undefined;
      if (login.stopped !== "ended") live.outcomes = [...live.outcomes, failure!].slice(-10);
      await this.#sql.run(`UPDATE bot_login_links SET running = NULL${failure!.cancelled || failure!.superseded || login.stopped === "ended" ? "" : ", failed = failed + 1"} WHERE id = ?`, row.id);
      this.#options.print("login page did not sign in", { link: linkId(row), provider: login.provider, way, ...(failure!.cancelled ? { cancelled: true } : {}), ...(failure!.superseded ? { superseded: true } : {}) });
      this.#bump(live);
      return;
    }
    const said = login.events.flatMap((event) => (event.type === "info" ? [{ message: event.message, links: event.links }] : []));
    const base: Extract<Outcome, { ok: true }> = { ok: true, provider: login.provider, name: login.name, ...(login.icon ? { icon: login.icon } : {}), way: login.way, replaced, ...(said.length > 0 ? { said } : {}), models: 0 };
    const first = noteText(row, base, undefined);
    const n = await this.#sql.transaction(async (tx) => {
      const last = await tx.get<{ n: number | null }>("SELECT MAX(n) AS n FROM bot_logins WHERE link_id = ?", row.id);
      const next = (last?.n ?? 0) + 1;
      await tx.run("INSERT INTO bot_logins (link_id, n, provider, way, at, note) VALUES (?, ?, ?, ?, ?, ?)", row.id, next, login.provider, login.way, this.#clock(), first);
      await tx.run("UPDATE bot_login_links SET running = NULL WHERE id = ?", row.id);
      return next;
    });
    this.#options.print("login page signed in", { link: linkId(row), provider: login.provider, way });
    if (this.#stopped) return;
    login.events = [...login.events.filter((item) => item.type !== "progress"), { type: "progress", message: "Signed in. Trying a model…" }];
    this.#bump(live);
    const tried = await this.#tryAfter(base).catch((error: unknown) => ({ ...base, modelProblem: error instanceof Error ? error.message : String(error) }));
    const safe = (problem: string | undefined) => (problem === undefined ? undefined : safeReason(problem, login.typed, "no answer"));
    const modelProblem = safe(tried.modelProblem);
    const judgeProblem = safe(tried.judgeProblem);
    const { modelProblem: _m, judgeProblem: _j, ...rest } = tried;
    const outcome: Extract<Outcome, { ok: true }> = { ...rest, ...(modelProblem ? { modelProblem } : {}), ...(judgeProblem ? { judgeProblem } : {}) };
    const note = await this.#loginNote(row, outcome);
    if (this.#stopped) return;
    await this.#wakeLogin(row.id, n, note).catch((error: unknown) => this.#wakeFailed(linkId(row), error));
    if (live.login === login) live.login = undefined;
    if (login.stopped !== "ended") live.outcomes = [...live.outcomes, outcome].slice(-10);
    this.#bump(live);
  }

  async #tryAfter(base: Extract<Outcome, { ok: true }>): Promise<Extract<Outcome, { ok: true }>> {
    const models = this.#models();
    await models.refresh({ providers: [base.provider] }).catch(() => undefined);
    const chat = await models.getAvailable(base.provider);
    if (chat.length > 0) {
      const preferred = await this.#defaultModel(base.provider);
      const tried = chat.find((model) => model.id === preferred) ?? chat[0]!;
      const name = `${tried.provider}/${tried.id}`;
      const problem = this.#options.tryModel ? await this.#options.tryModel(models, name) : undefined;
      return { ...base, model: name, models: chat.length, ...(problem ? { modelProblem: problem } : {}), ...(problem && noConnection(problem, tried.baseUrl) ? { noConnection: true } : {}) };
    }
    const judges = await models.getAvailableOfType("classifier", base.provider);
    if (judges.length > 0) {
      const name = `${judges[0]!.provider}/${judges[0]!.id}`;
      const problem = this.#options.tryJudge ? await this.#options.tryJudge(models, name) : undefined;
      return { ...base, judge: name, models: 0, ...(problem ? { judgeProblem: problem } : {}) };
    }
    return base;
  }

  async #storedLogin(provider: string): Promise<Credential | undefined> {
    try {
      // pi keeps what it stores in ModelRuntime's private credentials: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/model-runtime.ts#L177
      const stored = (this.#models() as unknown as { credentials?: Partial<Pick<CredentialStore, "read">> }).credentials;
      if (typeof stored?.read !== "function") throw new Error("pi's ModelRuntime has no credentials.read");
      return await stored.read(provider);
    } catch (error) {
      await piFeatureOff(this.#options.print, "telling whether a login replaced pi's old one", error);
      return undefined;
    }
  }

  async #defaultModel(provider: string): Promise<string | undefined> {
    return this.#options.defaultModel?.(provider).catch(async (error: unknown) => {
      await piFeatureOff(this.#options.print, "pi's default model of a provider", error);
      return undefined;
    });
  }

  #trying(live: Live, login: Running, model: string): void {
    login.events = [...login.events.filter((item) => item.type !== "progress"), { type: "progress", message: `Trying the key with ${model}…` }];
    this.#bump(live);
  }

  async #loginNote(row: LinkRow, outcome: Extract<Outcome, { ok: true }>): Promise<string> {
    const models = this.#models();
    const listed = await Promise.all([models.getAvailable(outcome.provider), models.getAvailableOfType("classifier", outcome.provider)]).catch(() => undefined);
    return noteText(row, outcome, listed && { chat: listed[0].map((model) => `${model.provider}/${model.id}`), judges: listed[1].map((model) => `${model.provider}/${model.id}`) });
  }

  async #wakeLogin(linkRowId: number, n: number, note?: string): Promise<void> {
    const woke = await this.#sql.transaction(async (tx) => {
      const row = await tx.get<LoginRow>("SELECT * FROM bot_logins WHERE link_id = ? AND n = ?", linkRowId, n);
      if (!row || row.woken_at !== null) return false;
      await this.#options.wakes.add(tx, note ?? row.note, `login:G${linkRowId}:${n}`);
      await tx.run("UPDATE bot_logins SET note = ?, woken_at = ? WHERE link_id = ? AND n = ?", note ?? row.note, this.#clock(), linkRowId, n);
      return true;
    });
    if (woke) this.#links.woke();
  }

  async checkExpiry(): Promise<void> {
    for (const row of await this.#links.due()) await this.#finish(row.id, "expired");
  }

  async #finish(id: number, state: "done" | "expired" | "revoked" | "restarted"): Promise<void> {
    const ended = await this.#links.end(id, state, {}, async (row, tx) => {
      const logins = (await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM bot_logins WHERE link_id = ?", id))!.n;
      const due = state === "restarted" || (state !== "revoked" && logins === 0);
      return due ? { note: this.#endNote(row), requestId: `login:${linkId(row)}:end` } : "none";
    });
    if (!ended) return;
    const live = this.#live.get(id);
    if (live) {
      if (live.login) {
        live.login.stopped = "ended";
        live.login.abort.abort(new Error(state === "done" ? "The page was closed with Done." : "The link ended."));
      }
      this.#bump(live);
      this.#live.delete(id);
    }
    this.#options.print("login page ended", { link: linkId(ended), state });
    this.onEnd?.(linkId(ended));
  }

  #endNote(row: LinkRow): string {
    const link = `link ${linkId(row)} (made for ${madeFor(row.made_for)})`;
    const failed = row.failed > 0 ? ` ${row.failed === 1 ? "One sign-in" : `${row.failed} sign-ins`} on it failed; their page showed why.` : "";
    if (row.state === "restarted") {
      return `login page: Pots restarted while someone was signing in to ${row.running ?? "a provider"} on ${link}, so that sign-in was lost and the link ended. A new link (pots page login) lets them try again.`;
    }
    if (row.state === "done") return `login page: someone pressed Done on ${link} without signing in to anything.${failed}`;
    if (row.started_at === null) return `login page: ${link} expired at ${formatTime(row.expires_at)}: nobody pressed Start within an hour.`;
    return `login page: ${link} ended at ${formatTime(row.expires_at)}, ${LOGIN_MINUTES} minutes after Start, and nobody signed in.${failed}`;
  }

  async #wakePending(): Promise<void> {
    for (const login of await this.#sql.all<LoginRow>("SELECT * FROM bot_logins WHERE woken_at IS NULL ORDER BY link_id, n")) {
      await this.#wakeLogin(login.link_id, login.n).catch((error: unknown) => this.#wakeFailed(`G${login.link_id}`, error));
    }
    for (const row of await this.#sql.all<LinkRow>("SELECT * FROM bot_login_links WHERE state IN ('done', 'expired', 'restarted') AND woken_at IS NULL")) {
      try {
        await this.#sql.transaction((tx) => this.#links.wakeIn(tx, row, this.#endNote(row), `login:${linkId(row)}:end`));
        this.#links.woke();
      } catch (error) {
        this.#wakeFailed(linkId(row), error);
      }
    }
  }

  async #finishAll(): Promise<void> {
    await this.checkExpiry();
    await this.#wakePending();
  }

  #wakeFailed(link: string, error: unknown): void {
    this.#options.print("login page wake failed; Pots tries again", { link, error: error instanceof Error ? error.message : String(error) });
    this.#links.later();
  }

  async resume(): Promise<void> {
    for (const row of await this.#sql.all<LinkRow>("SELECT * FROM bot_login_links WHERE state = 'started' AND running IS NOT NULL")) {
      await this.#finish(row.id, "restarted").catch((error: unknown) => this.#wakeFailed(linkId(row), error));
    }
    for (const row of await this.#sql.all<LinkRow>("SELECT * FROM bot_login_links WHERE state = 'started'")) if (this.#state(row) === "started") this.#liveOf(row.id);
    await this.#links.resume();
  }

  stop(): void {
    this.#stopped = true;
    this.#links.stop();
    for (const live of this.#live.values()) {
      live.login?.abort.abort(new Error("Pots is stopping."));
      for (const waiter of [...live.waiters]) waiter();
    }
    this.#live.clear();
  }

  async cleanup(): Promise<void> {
    const old = "SELECT id FROM bot_login_links WHERE created_at < ? AND state NOT IN ('open', 'started') AND woken_at IS NOT NULL";
    const cutoff = this.#clock() - LINK_KEEP_MS;
    await this.#sql.transaction(async (tx) => {
      await tx.run(`DELETE FROM bot_logins WHERE woken_at IS NOT NULL AND link_id IN (${old})`, cutoff);
      await tx.run(`DELETE FROM bot_login_links WHERE id IN (${old}) AND id NOT IN (SELECT link_id FROM bot_logins)`, cutoff);
    });
  }
}

const savesByProvider = new Map<string, number>();

async function storedCredentials(models: Models): Promise<Map<string, string>> {
  const listing = (models as Partial<Pick<ModelRuntime, "listCredentials">>).listCredentials;
  const items = listing ? await listing.call(models).catch(() => []) : [];
  return new Map(items.map((item) => [item.providerId, `${item.type}.${savesByProvider.get(item.providerId) ?? 0}`]));
}

function noteText(row: LinkRow, outcome: Extract<Outcome, { ok: true }>, listed: { chat: string[]; judges: string[] } | undefined): string {
  const list = (names: string[]) => (names.length > MAX_LISTED ? `${names.slice(0, MAX_LISTED).join(", ")} and ${names.length - MAX_LISTED} more` : names.join(", "));
  const chat = listed?.chat ?? [];
  const judges = listed?.judges ?? [];
  const parts = [
    `login page: someone used link ${linkId(row)} (made for ${madeFor(row.made_for)}) and signed in to ${outcome.name} (provider ${outcome.provider}, ${wayWords(outcome.way)}), for every bot and pi on this computer.`,
    outcome.replaced ? `It replaced the ${outcome.provider} ${outcome.way === "oauth" ? "login" : "key"} that pi had before.` : "",
    outcome.said ? `${outcome.provider} said during the sign-in: ${outcome.said.map((item) => [JSON.stringify(item.message), ...item.links.map((link) => link.url)].join(" ")).join(" ")}` : "",
    chat.length > 0 ? `Usable now: ${list(chat)}.` : "",
    judges.length > 0 ? `Judges usable now: ${list(judges)}.` : "",
    outcome.model ? (outcome.modelProblem ? `${outcome.model} did not answer when Pots tried it with this login.` : `${outcome.model} answered when Pots tried it.`) : "",
    outcome.judge ? (outcome.judgeProblem ? `${outcome.judge} did not answer when Pots tried it as a judge.` : `${outcome.judge} answered when Pots tried it as a judge.`) : "",
    listed && chat.length === 0 && judges.length === 0 ? "pi lists no model or judge for this login." : "",
  ];
  return parts.filter(Boolean).join(" ");
}

function storedLiterally(interaction: AuthInteraction): AuthInteraction {
  return {
    ...interaction,
    prompt: async (prompt) => {
      const answer = await interaction.prompt(prompt);
      return prompt.type === "secret" ? literalKey(answer) : answer;
    },
  };
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("The question was withdrawn.");
}

function publicQuestion(question: NonNullable<Running["question"]>): Question {
  const { resolve: _resolve, reject: _reject, ...shown } = question;
  return shown;
}

function showEvent(event: AuthEvent, now: number): Shown | undefined {
  switch (event.type) {
    case "auth_url": {
      const url = webUrl(event.url);
      return url ? { type: "auth_url", url, ...(event.instructions ? { instructions: clip(event.instructions) } : {}) } : undefined;
    }
    case "device_code": {
      const url = webUrl(event.verificationUri);
      if (!url) return undefined;
      return { type: "device_code", userCode: clip(event.userCode), verificationUri: url, ...(event.expiresInSeconds ? { expiresAt: now + event.expiresInSeconds * 1000 } : {}) };
    }
    case "info":
      return {
        type: "info",
        message: clip(event.message),
        links: (event.links ?? []).flatMap((link) => {
          const url = webUrl(link.url);
          return url ? [{ url, ...(link.label ? { label: clip(link.label) } : {}) }] : [];
        }),
      };
    case "progress":
      return { type: "progress", message: clip(event.message) };
  }
}
