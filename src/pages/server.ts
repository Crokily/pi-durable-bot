import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { WebSocketServer } from "ws";
import type { Print } from "../gateway/config.ts";
import { MAX_FILE_BYTES } from "../gateway/files.ts";
import { CHAT_COOKIE, type StoppedChats } from "./chat.ts";
import { renderChatEnded, renderChatPage } from "./chat-page.ts";
import { DESKTOP_COOKIE } from "./desktop.ts";
import { desktopHeaders, renderDesktopEnded, renderDesktopPage } from "./desktop-page.ts";
import { contentType, openFile, pageFolder, pathSegments, type Resolved } from "./files.ts";
import { LOGIN_COOKIE, LOGIN_MINUTES } from "./login.ts";
import { renderLoginEnded, renderLoginPage } from "./login-page.ts";
import { SETUP_WORDS } from "./setup-words.ts";
import { SETUP_COOKIE, type SetupLinks } from "./setup.ts";
import { LANGUAGE_COOKIE, pickLanguage, renderNotRunning, renderSetupEnded, renderSetupPage, setupHeaders } from "./setup-page.ts";
import { renderFailed, renderNotFound, renderSecretExpired, renderSecretForm, renderSecretSaved, renderSecretUsed, SECRET_PAGE_HEADERS } from "./secret-page.ts";
import type { ChannelRequest, ChannelResponse } from "../core/channel.ts";
import { type Language, language } from "../core/language.ts";
import type { BotPages, OpenedLink } from "./store.ts";
import { type Scope, scopeOf } from "./links.ts";
import type { LinkTable, StoppedLink, StoppedLinks } from "./stopped.ts";

const MAX_BODY = 64 * 1024;
const FILE_CACHE = "private, no-cache";
const VERSION_TIMING = "pots-version";
const TOKEN = "[A-Za-z0-9_-]{16,128}";
const PAGE_PATH = new RegExp(`^/p/(${TOKEN})(/.*)?$`);
const SECRET_PATH = new RegExp(`^/s/(${TOKEN})/?$`);
const DESKTOP_PATH = new RegExp(`^/d/(${TOKEN})(/.*)?$`);
const DESKTOP_SOCKET = new RegExp(`^/d/(${TOKEN})/ws$`);
const LOGIN_PATH = new RegExp(`^/g/(${TOKEN})(/.*)?$`);
const SETUP_PATH = new RegExp(`^/i/(${TOKEN})(/.*)?$`);
const CHAT_PATH = new RegExp(`^/c/(${TOKEN})(/.*)?$`);
const CHANNEL_PATH = /^\/channel\/[^/]+\/[^/]+$/;
/** WhatsApp webhook payloads can be up to 3 MB: https://developers.facebook.com/docs/whatsapp/cloud-api/guides/set-up-webhooks */
const MAX_CHANNEL_BODY = 4 * 1024 * 1024;
const MAX_SOCKET_MESSAGE = 4 * 1024 * 1024;
const OWNER_CACHE_LIMIT = 10_000;

export interface PageServerHost {
  bots(): Iterable<BotPages>;
  quickTunnel(): boolean;
  publicHosts(): string[];
  publicOrigins(): string[];
  channelRoute(path: string): ((request: ChannelRequest) => Promise<ChannelResponse>) | undefined;
  setup(): SetupLinks | undefined;
  setupPages(): BotPages | undefined;
  botNames(): string[];
  stoppedLinks?(): StoppedLinks | undefined;
  stoppedChats?(): StoppedChats | undefined;
  readonly kitDir: string;
  readonly print: Print;
}

export class PageRequests {
  readonly #host: PageServerHost;
  readonly #owners = new Map<string, string>();
  readonly #sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_SOCKET_MESSAGE, clientTracking: false });

  constructor(host: PageServerHost) {
    this.#host = host;
  }

  forget(bot: string): void {
    for (const [token, owner] of this.#owners) if (owner === bot) this.#owners.delete(token);
  }

  readonly handle = (request: IncomingMessage, response: ServerResponse): void => {
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    this.#route(request, response).catch((error: unknown) => {
      this.#host.print("page request failed", { error: error instanceof Error ? error.message : String(error) });
      if (!response.headersSent) text(response, 500, "Something went wrong.");
      else response.destroy();
    });
  };

  readonly handleLan = (request: IncomingMessage, response: ServerResponse): void => {
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    this.#lanAllowed(request.url ?? "/")
      .then((allowed) => (allowed ? this.#route(request, response, true) : text(response, 404, "Not found.")))
      .catch((error: unknown) => {
        this.#host.print("page request failed", { error: error instanceof Error ? error.message : String(error) });
        if (!response.headersSent) text(response, 500, "Something went wrong.");
        else response.destroy();
      });
  };

  async #lanAllowed(url: string): Promise<boolean> {
    const path = url.split("?")[0]!;
    if (path.startsWith("/__pots/kit/")) return true;
    const setup = SETUP_PATH.exec(path)?.[1];
    if (setup) return (await this.#host.setup()?.view(setup))?.lan === true;
    const chat = CHAT_PATH.exec(path)?.[1];
    if (chat) {
      const bot = await this.#owner(chat, async (each) => (await each.chat.view(chat)) !== undefined);
      return (await bot?.chat.view(chat))?.lan === true;
    }
    const login = LOGIN_PATH.exec(path)?.[1];
    if (login) return (await this.#host.setupPages()?.login.view(login))?.scope === "lan";
    return false;
  }

  async #route(request: IncomingMessage, response: ServerResponse, lan = false): Promise<void> {
    const raw = request.url ?? "/";
    const queryAt = raw.indexOf("?");
    const path = queryAt >= 0 ? raw.slice(0, queryAt) : raw;
    const query = queryAt >= 0 ? raw.slice(queryAt) : "";
    const method = request.method ?? "GET";

    const page = PAGE_PATH.exec(path);
    if (page) {
      const [, token, rest] = page;
      if (rest === undefined) return redirectToFolder(response, method, token, query);
      const found = await this.#openLink(token!);
      const sub = rest.slice(1);
      if (!found) {
        const stopped = await this.#host.stoppedLinks?.()?.livePage(token!);
        if (!stopped) return text(response, 404, "Not found.");
        return sub.startsWith("__pots/") ? text(response, 503, notRunning(stopped).error) : notRunningPage(request, response, stopped, path);
      }
      if (sub === "__pots/info") return method === "GET" ? this.#info(response, found.bot, found.link) : text(response, 405, "Use GET.");
      if (sub === "__pots/submit") return method === "POST" ? this.#submit(request, response, found.bot, found.link) : text(response, 405, "Use POST.");
      if (sub.startsWith("__pots/kit/")) return this.#kit(request, response, sub.slice("__pots/kit/".length));
      if (sub.startsWith("__pots/")) return text(response, 404, "Not found.");
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      return this.#file(request, response, found.bot, found.link, sub, query);
    }
    const secret = SECRET_PATH.exec(path);
    if (secret) return this.#secret(request, response, secret[1]!, path, query);
    const desktop = DESKTOP_PATH.exec(path);
    if (desktop) return this.#desktop(request, response, desktop[1]!, desktop[2], query);
    const login = LOGIN_PATH.exec(path);
    if (login) return this.#login(request, response, login[1]!, login[2], query, lan);
    const setup = SETUP_PATH.exec(path);
    if (setup) return this.#setup(request, response, setup[1]!, setup[2], query, lan);
    const chat = CHAT_PATH.exec(path);
    if (chat) return this.#chat(request, response, chat[1]!, chat[2], query, lan);
    if (path.startsWith("/__pots/kit/")) return this.#kit(request, response, path.slice("/__pots/kit/".length));
    if (CHANNEL_PATH.test(path)) return this.#channel(request, response, path);
    return text(response, 404, "Not found.");
  }

  async #channel(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const handler = this.#host.channelRoute(path);
    if (!handler) return text(response, 404, "Not found.");
    const body = await readBody(request, MAX_CHANNEL_BODY);
    if (!body) return text(response, 413, "Too large.");
    const answer = await handler({ method: request.method ?? "GET", headers: request.headers, body, url: request.url ?? "/" });
    if (answer.text !== undefined) return text(response, answer.status, answer.text);
    if (answer.body === undefined) {
      response.writeHead(answer.status, { "cache-control": "no-store" });
      response.end();
      return;
    }
    json(response, answer.status, answer.body);
  }

  readonly upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on("error", () => socket.destroy());
    this.#upgrade(request, socket, head).catch((error: unknown) => {
      this.#host.print("page connection failed", { error: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    });
  };

  async #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const refuse = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const token = DESKTOP_SOCKET.exec((request.url ?? "/").split("?")[0]!)?.[1];
    if (!token) return refuse("404 Not Found");
    if (!this.#sameSite(request)) return refuse("403 Forbidden");
    const bot = await this.#desktopOwner(token);
    if (!bot) return refuse("404 Not Found");
    const secret = cookie(request, DESKTOP_COOKIE);
    const view = await bot.desktop.view(token, secret);
    if (view?.state !== "started") return refuse("410 Gone");
    if (!view.mine) return refuse("403 Forbidden");
    this.#sockets.handleUpgrade(request, socket, head, (ws) => {
      bot.desktop.attach(token, secret, ws).catch((error: unknown) => {
        this.#host.print("desktop page connection failed", { link: view.id, error: error instanceof Error ? error.message : String(error) });
        ws.terminate();
      });
    });
  }

  #desktopOwner(token: string): Promise<BotPages | undefined> {
    return this.#owner(token, async (bot) => (await bot.desktop.view(token)) !== undefined);
  }

  async #owner(token: string, has: (bot: BotPages) => Promise<boolean>): Promise<BotPages | undefined> {
    const bots = [...this.#host.bots()];
    const owner = this.#owners.get(token);
    const known = bots.find((bot) => bot.id === owner);
    for (const bot of known ? [known] : bots) {
      if (!(await has(bot))) continue;
      if (this.#owners.size >= OWNER_CACHE_LIMIT) this.#owners.clear();
      this.#owners.set(token, bot.id);
      return bot;
    }
    return undefined;
  }

  #notRunning(table: LinkTable, token: string): StoppedLink | undefined {
    return this.#host.stoppedLinks?.()?.live(table, token);
  }

  #sameSite(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) return false;
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      return false;
    }
    const forwarded = request.headers["x-forwarded-host"];
    const allowed = [request.headers.host, ...(Array.isArray(forwarded) ? forwarded : forwarded ? forwarded.split(",") : []), ...this.#host.publicHosts()];
    return allowed.some((each) => each?.trim().toLowerCase() === host.toLowerCase());
  }

  async #desktop(request: IncomingMessage, response: ServerResponse, token: string, rest: string | undefined, query: string): Promise<void> {
    const method = request.method ?? "GET";
    if (rest === undefined) return redirectToFolder(response, method, token, query);
    const lang = pageLanguage(request, language());
    for (const [name, value] of Object.entries(desktopHeaders([request.headers.host, ...this.#host.publicHosts()]))) response.setHeader(name, value);
    const bot = await this.#desktopOwner(token);
    const stopped = bot ? undefined : this.#notRunning("bot_desktop_links", token);
    const secret = cookie(request, DESKTOP_COOKIE);
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      const view = bot ? await bot.desktop.view(token, secret) : undefined;
      if (stopped) return html(response, 503, renderDesktopEnded("not-running", stopped.name, lang));
      if (!bot || !view) return html(response, 404, renderDesktopEnded("missing", "", lang));
      if (view.state === "open" || view.state === "started") {
        return html(response, 200, renderDesktopPage(view, bot.botName, { lang, quickTunnel: this.#host.quickTunnel(), remote: process.platform }));
      }
      return html(response, 410, renderDesktopEnded(view.state, bot.botName, lang));
    }
    if (rest === "/state") {
      if (method !== "GET") return text(response, 405, "Use GET.");
      const view = bot ? await bot.desktop.view(token, secret) : undefined;
      if (stopped) return json(response, 503, notRunning(stopped));
      if (!view) return json(response, 404, { state: "missing" });
      return json(response, 200, {
        state: view.state,
        mine: view.mine,
        now: Date.now(),
        expires: view.expiresAt,
        started: view.startedAt,
        resizable: view.resizable,
        size: view.mine ? view.size : null,
        displays: view.displays,
      });
    }
    if (rest !== "/start" && rest !== "/end") return text(response, 404, "Not found.");
    if (method !== "POST") return text(response, 405, "Use POST.");
    if (!this.#sameSite(request)) return json(response, 403, originError(lang));
    if (stopped) return json(response, 503, notRunning(stopped));
    if (!bot) return json(response, 404, { ok: false, code: "missing", error: "This link does not work." });
    if (rest === "/start") {
      request.resume();
      const result = await bot.desktop.start(token, secret);
      if (!result.ok) return json(response, result.status, { ok: false, code: result.code, error: result.error });
      const seconds = Math.max(60, Math.ceil((result.view.expiresAt - Date.now()) / 1000) + 60);
      response.setHeader("set-cookie", linkCookie(request, DESKTOP_COOKIE, result.secret, seconds));
      return json(response, 200, { ok: true, now: Date.now(), expires: result.view.expiresAt, started: result.view.startedAt, resizable: result.view.resizable, size: result.view.size, displays: result.view.displays });
    }
    const body = await readBody(request);
    if (!body) return json(response, 400, { ok: false, error: `the body is over ${MAX_BODY / 1024} KB` }, true);
    let value: { how?: unknown; note?: unknown };
    try {
      value = JSON.parse(body.toString("utf8")) as { how?: unknown; note?: unknown };
    } catch {
      return json(response, 400, { ok: false, error: "the body is not JSON" });
    }
    if (value.how !== "done" && value.how !== "cannot") return json(response, 400, { ok: false, error: '"how" must be "done" or "cannot"' });
    const result = await bot.desktop.end(token, secret, value.how, typeof value.note === "string" ? value.note : "");
    if (!result.ok) return json(response, result.status, { ok: false, error: result.error });
    json(response, 200, result);
  }

  async #login(request: IncomingMessage, response: ServerResponse, token: string, rest: string | undefined, query: string, lan: boolean): Promise<void> {
    const method = request.method ?? "GET";
    if (rest === undefined) return redirectToFolder(response, method, token, query);
    const lang = pageLanguage(request, language());
    for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
    const bot = await this.#owner(token, async (each) => (await each.login.view(token)) !== undefined);
    const stopped = bot ? undefined : this.#notRunning("bot_login_links", token);
    const secret = cookie(request, LOGIN_COOKIE);
    const scope = bot ? ((await bot.login.view(token))?.scope ?? "public") : stopped ? scopeOf(stopped.row) : "public";
    if ((bot || stopped) && !this.#inScope(request, scope, lan)) {
      if (rest !== "/") return json(response, scope === "local" ? 403 : 404, { ok: false, code: scope === "local" ? "local" : "missing", error: scope === "local" ? "This link works only on the computer it was made for." : "This link does not work." });
      return scope === "local" ? html(response, 403, renderSetupEnded("local", lang)) : html(response, 404, renderLoginEnded("missing", "", lang));
    }
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      const view = bot ? await bot.login.view(token, secret) : undefined;
      if (stopped) return html(response, 503, renderNotRunning(stopped.name, lang));
      if (!bot || !view) return html(response, 404, renderLoginEnded("missing", "", lang));
      if (view.state === "open" || view.state === "started") {
        const providerName = view.provider ? await bot.login.providerName(view.provider, lang) : undefined;
        return html(response, 200, renderLoginPage(view, bot.botName, { lang, lan, quickTunnel: scope === "public" && this.#host.quickTunnel(), minutes: LOGIN_MINUTES, ...(providerName ? { providerName } : {}) }));
      }
      return html(response, 410, renderLoginEnded(view.state, bot.botName, lang, view.signedIn > 0));
    }
    if (rest === "/state") {
      if (method !== "GET") return text(response, 405, "Use GET.");
      const after = /[?&]after=(\d{1,15})(?:&|$)/.exec(query)?.[1];
      const state = bot ? await bot.login.state(token, secret, after === undefined ? undefined : Number(after), lang) : undefined;
      if (stopped) return json(response, 503, notRunning(stopped));
      if (!state) return json(response, 404, { state: "missing" });
      if (response.destroyed) return;
      return json(response, 200, state);
    }
    if (!["/start", "/login", "/answer", "/cancel", "/done"].includes(rest)) return text(response, 404, "Not found.");
    if (method !== "POST") return text(response, 405, "Use POST.");
    if (!this.#scopeOrigin(request, scope)) return json(response, 403, originError(lang));
    if (stopped) return json(response, 503, notRunning(stopped));
    if (!bot) return json(response, 404, { ok: false, code: "missing", error: "This link does not work." });
    if (rest === "/start") {
      request.resume();
      const result = await bot.login.start(token, secret);
      if (!result.ok) return json(response, result.status, { ok: false, code: result.code, error: result.error });
      const seconds = Math.max(60, Math.ceil((result.view.expiresAt - Date.now()) / 1000) + 60);
      response.setHeader("set-cookie", linkCookie(request, LOGIN_COOKIE, result.secret, seconds));
      return json(response, 200, { ok: true, now: Date.now(), expires: result.view.expiresAt, started: result.view.startedAt });
    }
    const body = await readBody(request);
    if (!body) return json(response, 400, { ok: false, error: `the body is over ${MAX_BODY / 1024} KB` }, true);
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    } catch {
      return json(response, 400, { ok: false, error: "the body is not a JSON object" });
    }
    const result =
      rest === "/login"
        ? await bot.login.begin(token, secret, String(value.provider ?? ""), value.way as "oauth" | "api_key", typeof value.replace === "string" ? value.replace : undefined, lang)
        : rest === "/answer"
          ? await bot.login.answer(token, secret, String(value.question ?? ""), typeof value.value === "string" ? value.value : "")
          : rest === "/cancel"
            ? await bot.login.cancel(token, secret)
            : await bot.login.done(token, secret);
    if (!result.ok) return json(response, result.status, { ok: false, ...(result.code ? { code: result.code } : {}), error: result.error });
    json(response, 200, result);
  }

  #viaPublicHost(request: IncomingMessage): boolean {
    const forwarded = request.headers["x-forwarded-host"];
    const named = [request.headers.host, ...(Array.isArray(forwarded) ? forwarded : forwarded ? forwarded.split(",") : [])].map((each) => each?.trim().toLowerCase());
    const hosts = this.#host.publicHosts().map((each) => each.toLowerCase());
    return named.some((each) => each !== undefined && hosts.includes(each));
  }

  #inScope(request: IncomingMessage, scope: Scope, lan: boolean): boolean {
    if (scope === "lan") return lan;
    if (lan) return false;
    return scope === "public" || !this.#viaPublicHost(request);
  }

  #scopeOrigin(request: IncomingMessage, scope: Scope): boolean {
    const origin = request.headers.origin?.toLowerCase();
    if (!origin) return false;
    const port = request.socket.localPort;
    if (scope === "local") return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
    if (scope === "lan") {
      const ip = request.socket.localAddress ?? "";
      return origin === `http://${ip.includes(":") ? `[${ip}]` : ip}:${port}`;
    }
    return this.#host.publicOrigins().some((each) => each.toLowerCase() === origin);
  }

  async #setup(request: IncomingMessage, response: ServerResponse, token: string, rest: string | undefined, query: string, lan: boolean): Promise<void> {
    const method = request.method ?? "GET";
    if (rest === undefined) return redirectToFolder(response, method, token, query);
    for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
    const setup = this.#host.setup();
    const secret = cookie(request, SETUP_COOKIE);
    const view = setup ? await setup.view(token, secret) : undefined;
    const stopped = setup ? undefined : this.#notRunning("setup_links", token);
    const lang = pageLanguage(request, view?.language ?? "en");
    const scope = view ? scopeOf(view) : stopped ? scopeOf(stopped.row) : "public";
    const refusedHere = (view !== undefined || stopped !== undefined) && !this.#inScope(request, scope, lan);
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      if (refusedHere) return scope === "local" ? html(response, 403, renderSetupEnded("local", lang)) : html(response, 404, renderSetupEnded("missing", lang));
      if (!setup || !view) return stopped ? html(response, 503, renderNotRunning(stopped.name, lang)) : html(response, 404, renderSetupEnded("missing", lang));
      if (view.state === "open" || view.state === "started") {
        return html(response, 200, renderSetupPage(view, { lang, lan: view.lan, quickTunnel: !view.local && !view.lan && this.#host.quickTunnel(), others: this.#host.botNames() }));
      }
      const resume = view.state === "made" && view.mine && !!(await setup.state(token, secret))?.bot;
      return html(response, 410, renderSetupEnded(view.state, lang, resume));
    }
    const fail = (result: { status: number; code: string; error: string }) => json(response, result.status, { ok: false, code: result.code, error: result.error });
    if (refusedHere) return scope === "local" ? fail({ status: 403, code: "local", error: "This link works only on the computer it was made for." }) : fail({ status: 404, code: "missing", error: "This link does not work." });
    if (!setup || !view) return stopped ? json(response, 503, notRunning(stopped)) : fail({ status: 404, code: "missing", error: "This link does not work." });
    if (rest === "/state" || rest === "/ais" || rest === "/models") {
      if (method !== "GET") return text(response, 405, "Use GET.");
      if (rest === "/state") {
        const after = /[?&]after=(\d{1,15})(?:&|$)/.exec(query)?.[1];
        const state = await setup.state(token, secret, after === undefined ? undefined : Number(after));
        if (!state) return fail({ status: 404, code: "missing", error: "This link does not work." });
        if (response.destroyed) return;
        return json(response, 200, state);
      }
      const result =
        rest === "/ais" ? await setup.ais(token, secret, lang) : await setup.models(token, secret, new URLSearchParams(query.slice(1)).get("provider")?.slice(0, 200) || undefined);
      return result.ok ? json(response, 200, result) : fail(result);
    }
    if (!["/start", "/cancel", "/login", "/agy", "/try", "/local", "/create", "/handoff"].includes(rest)) return text(response, 404, "Not found.");
    if (method !== "POST") return text(response, 405, "Use POST.");
    if (!this.#scopeOrigin(request, scope)) return json(response, 403, originError(lang));
    const body = await readBody(request);
    if (!body) return json(response, 400, { ok: false, code: "invalid", error: `the body is over ${MAX_BODY / 1024} KB` }, true);
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    } catch {
      return json(response, 400, { ok: false, code: "invalid", error: "the body is not a JSON object" });
    }
    if (rest === "/start") {
      const result = await setup.start(token, secret);
      if (!result.ok) return fail(result);
      response.setHeader("set-cookie", linkCookie(request, SETUP_COOKIE, result.secret, 7 * 86_400));
      return json(response, 200, { ok: true, now: Date.now(), expires: result.view.expiresAt, login: result.login });
    }
    const result =
      rest === "/cancel"
        ? await setup.cancel(token, secret)
        : rest === "/login"
          ? await setup.login(token, secret)
          : rest === "/agy"
            ? await setup.addAgy(token, secret)
            : rest === "/try"
              ? await setup.try(token, secret, String(value.model ?? ""))
              : rest === "/local"
                ? await setup.local(token, secret, { server: value.server, baseUrl: value.baseUrl, apiKey: value.apiKey, model: value.model, contextWindow: value.contextWindow, replace: value.replace })
                : rest === "/handoff"
                  ? await setup.handoff(token, secret)
                  : await setup.make(token, secret, String(value.name ?? ""), pickLanguage(undefined, lang, typeof value.language === "string" ? value.language : undefined), typeof value.model === "string" ? value.model : undefined);
    return result.ok ? json(response, 200, result) : fail(result);
  }

  async #chat(request: IncomingMessage, response: ServerResponse, token: string, rest: string | undefined, query: string, lan: boolean): Promise<void> {
    const method = request.method ?? "GET";
    if (rest === undefined) return redirectToFolder(response, method, token, query);
    for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
    const bot = await this.#owner(token, async (each) => (await each.chat.view(token)) !== undefined);
    const secret = cookie(request, CHAT_COOKIE);
    const stopped = bot ? undefined : this.#host.stoppedChats?.()?.find(token, secret);
    const view = bot ? await bot.chat.view(token, secret) : stopped?.view;
    const name = bot?.botName ?? stopped?.name ?? "";
    const lang = pageLanguage(request, language());
    const scope = view ? scopeOf(view) : "public";
    const refusedHere = view !== undefined && !this.#inScope(request, scope, lan);
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      if (!view || (refusedHere && scope !== "local")) return html(response, 404, renderChatEnded("missing", lang));
      if (refusedHere) return html(response, 403, renderChatEnded("local", lang));
      if (view.state === "open" || view.state === "started") {
        if (view.handoff || (view.state === "started" && !view.mine)) return html(response, 403, renderChatEnded("elsewhere", lang, view.local));
        if (stopped && !view.mine) return html(response, 503, renderNotRunning(name, lang));
        const quickTunnel = !view.local && !view.lan && this.#host.quickTunnel();
        return html(response, 200, renderChatPage({ name, lang, mine: view.mine, local: view.local, lan: view.lan, quickTunnel }));
      }
      return html(response, 410, renderChatEnded(view.state, lang, view.local));
    }
    const fail = (result: { status: number; code: string; error: string }, close = false) => json(response, result.status, { ok: false, code: result.code, error: result.error }, close);
    if (!view || (refusedHere && scope !== "local")) return fail({ status: 404, code: "missing", error: "This link does not work." });
    if (refusedHere) return fail({ status: 403, code: "local", error: "This link works only on the computer it was made for." });
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    if (rest === "/state") {
      if (method !== "GET") return text(response, 405, "Use GET.");
      const after = /[?&]after=(\d{1,15}\.[\da-f]{16})(?:&|$)/.exec(query)?.[1];
      const state = bot ? await bot.chat.state(token, secret, after, gone.signal) : await this.#host.stoppedChats!()!.state(stopped!, after, gone.signal);
      if (response.destroyed) return;
      return state.ok ? json(response, 200, state) : fail(state);
    }
    if (!["/start", "/send", "/upload", "/secret", "/done"].includes(rest)) return text(response, 404, "Not found.");
    if (method !== "POST") return text(response, 405, "Use POST.");
    if (!this.#scopeOrigin(request, scope)) return drained(request, () => json(response, 403, originError(lang), true));
    if (!bot) return drained(request, () => fail({ status: 503, code: "not-running", error: `${name} is not running now; nothing was sent.` }, true));
    const renewChatCookie = (value: string | undefined) => {
      if (value) response.setHeader("set-cookie", linkCookie(request, CHAT_COOKIE, value, 7 * 86_400));
    };
    if (rest === "/upload") {
      const may = await bot.chat.may(token, secret);
      if (!may.ok) return drained(request, () => fail(may, true));
      const bytes = await readBody(request, MAX_FILE_BYTES);
      if (!bytes) return drained(request, () => json(response, 413, { ok: false, code: "invalid", error: `The file is over ${MAX_FILE_BYTES / 1024 / 1024} MB.` }, true));
      let fileName = "file";
      try {
        fileName = decodeURIComponent(String(request.headers["x-file-name"] ?? "file"));
      } catch {
      }
      const result = await bot.chat.upload(token, secret, fileName, String(request.headers["content-type"] ?? ""), bytes);
      if (result.ok) renewChatCookie(secret);
      return result.ok ? json(response, 200, result) : fail(result);
    }
    const body = await readBody(request);
    if (!body) return drained(request, () => json(response, 400, { ok: false, code: "invalid", error: `the body is over ${MAX_BODY / 1024} KB` }, true));
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    } catch {
      return json(response, 400, { ok: false, code: "invalid", error: "the body is not a JSON object" });
    }
    if (rest === "/start") {
      const result = await bot.chat.start(token, secret, typeof value.handoff === "string" ? value.handoff : undefined);
      if (!result.ok) return fail(result);
      renewChatCookie(result.secret);
      return json(response, 200, { ok: true, now: Date.now(), expires: result.view.expiresAt });
    }
    const result =
      rest === "/send"
        ? await bot.chat.send(token, secret, { id: value.id, text: value.text, files: value.files })
        : rest === "/secret"
          ? await bot.chat.secret(token, secret, { message: value.message, values: value.values })
          : await bot.chat.done(token, secret);
    if (result.ok && rest !== "/done") renewChatCookie(secret);
    return result.ok ? json(response, 200, result) : fail(result);
  }

  async #openLink(token: string): Promise<{ bot: BotPages; link: OpenedLink } | undefined> {
    const bots = [...this.#host.bots()];
    const owner = this.#owners.get(token);
    const known = bots.find((bot) => bot.id === owner);
    for (const bot of known ? [known] : bots) {
      const link = await bot.openLink(token);
      if (!link) continue;
      if (this.#owners.size >= OWNER_CACHE_LIMIT) this.#owners.clear();
      this.#owners.set(token, bot.id);
      return { bot, link };
    }
    return undefined;
  }

  async #file(request: IncomingMessage, response: ServerResponse, bot: BotPages, link: OpenedLink, sub: string, query: string): Promise<void> {
    const folder = await pageFolder(bot.dir, link.page);
    const segments = pathSegments(sub);
    if (!folder || !segments) return text(response, 404, "Not found.");
    const before = await bot.version(link.page);
    const resolved = await openFile(folder, segments, sub === "" || sub.endsWith("/"), true);
    if (!resolved) return text(response, 404, "Not found.");
    if (resolved.kind === "folder") return redirect(response, `${sub.split("/").pop()}/${query}`);
    await sendFile(request, response, resolved, async () => ((await bot.version(link.page)) === before ? before : undefined));
  }

  async #kit(request: IncomingMessage, response: ServerResponse, sub: string): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") return text(response, 405, "Use GET.");
    const root = await realpath(this.#host.kitDir).catch(() => undefined);
    const segments = pathSegments(sub);
    if (!root || !segments || segments.length === 0 || sub.endsWith("/")) return text(response, 404, "Not found.");
    const resolved = await openFile(root, segments, false, false);
    if (!resolved || resolved.kind !== "file") return text(response, 404, "Not found.");
    await sendFile(request, response, resolved);
  }

  async #info(response: ServerResponse, bot: BotPages, link: OpenedLink): Promise<void> {
    const version = await bot.version(link.page);
    if (version === undefined) return json(response, 404, { error: "the page is not there" });
    json(response, 200, { page: link.page, version });
  }

  async #submit(request: IncomingMessage, response: ServerResponse, bot: BotPages, link: OpenedLink): Promise<void> {
    const body = await readBody(request);
    if (!body) return json(response, 400, { ok: false, error: `the body is over ${MAX_BODY / 1024} KB` }, true);
    let value: unknown;
    try {
      value = JSON.parse(body.toString("utf8"));
    } catch {
      return json(response, 400, { ok: false, error: "the body is not JSON" });
    }
    const problem = answerProblem(value);
    if (problem) return json(response, 400, { ok: false, error: problem });
    const { submission, version, answers, partial } = value as { submission: string; version: string; answers: Record<string, unknown>; partial?: boolean };
    try {
      await bot.answer(link, submission, version, answers, partial === true);
    } catch (error) {
      this.#host.print("page answer failed", { link: link.id, error: error instanceof Error ? error.message : String(error) });
      return json(response, 500, { ok: false, error: "the answer could not be kept; send it again" });
    }
    json(response, 200, { ok: true });
  }

  async #secret(request: IncomingMessage, response: ServerResponse, token: string, path: string, query: string): Promise<void> {
    for (const [name, value] of Object.entries(SECRET_PAGE_HEADERS)) response.setHeader(name, value);
    const method = request.method ?? "GET";
    // A sandboxed page sends its form from an opaque origin, so the browser leaves out the SameSite=Lax language cookie: https://html.spec.whatwg.org/multipage/browsers.html#sandboxed-origin-browsing-context-flag
    const lang = pageLanguage(request, language(), new URLSearchParams(query).get("lang") ?? undefined);
    let found: { bot: BotPages; view: NonNullable<Awaited<ReturnType<BotPages["secretLink"]>>> } | undefined;
    for (const bot of this.#host.bots()) {
      const view = await bot.secretLink(token);
      if (view) {
        found = { bot, view };
        break;
      }
    }
    if (!found) {
      const stopped = this.#notRunning("bot_secret_links", token);
      if (!stopped) return html(response, 404, renderNotFound(lang));
      if (method === "POST") return redirect(response, path.endsWith("/") ? "./" : token, 303);
      return notRunningPage(request, response, stopped, path);
    }
    const { bot, view } = found;
    if (method === "GET" || method === "HEAD") {
      if (view.state === "used") return html(response, 410, renderSecretUsed(lang));
      if (view.state === "expired") return html(response, 410, renderSecretExpired(lang));
      return html(response, 200, renderSecretForm(view, bot.botName, { lang, quickTunnel: this.#host.quickTunnel(), now: Date.now() }));
    }
    if (method !== "POST") return html(response, 405, renderNotFound(lang));
    const body = await readBody(request);
    if (!body) return html(response, 400, renderFailed(lang, { formOverKb: MAX_BODY / 1024 }), true);
    let result: Awaited<ReturnType<BotPages["submitSecret"]>>;
    try {
      result = await bot.submitSecret(token, new URLSearchParams(body.toString("utf8")));
    } catch (error) {
      this.#host.print("secret page failed", { link: view.id, error: error instanceof Error ? error.message : String(error) });
      return html(response, 500, renderFailed(lang, "not written"));
    }
    if (result === "saved") return html(response, 200, renderSecretSaved(lang, view, bot.botName));
    if (result === "used") return html(response, 409, renderSecretUsed(lang));
    if (result === "expired") return html(response, 410, renderSecretExpired(lang));
    if (result === "missing") return html(response, 404, renderNotFound(lang));
    html(response, 400, renderSecretForm(view, bot.botName, { lang, quickTunnel: this.#host.quickTunnel(), now: Date.now(), problem: result.problem }));
  }
}

function pageLanguage(request: IncomingMessage, fallback: Language, shownIn?: string): Language {
  return pickLanguage(request.headers["accept-language"], fallback, cookie(request, LANGUAGE_COOKIE) ?? shownIn);
}

function notRunning(stopped: { name: string }) {
  return { ok: false, code: "not-running", error: `${stopped.name} is not running now; try again once it runs.` };
}

function notRunningPage(request: IncomingMessage, response: ServerResponse, stopped: { name: string }, path: string): void {
  for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
  html(response, 503, renderNotRunning(stopped.name, pageLanguage(request, language()), `${"../".repeat(path.split("/").length - 2)}__pots/kit/`));
}

function originError(lang: Language) {
  return { ok: false, code: "origin", error: SETUP_WORDS[lang].origin };
}

function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

// With no Path, the cookie's path is the folder of this request's path: https://www.rfc-editor.org/rfc/rfc6265#section-5.1.4
function linkCookie(request: IncomingMessage, name: string, value: string, seconds: number): string {
  return `${name}=${value}; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secureRequest(request) ? "; Secure" : ""}`;
}

function secureRequest(request: IncomingMessage): boolean {
  const proto = request.headers["x-forwarded-proto"];
  if ((Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim() === "https") return true;
  return /"scheme"\s*:\s*"https"/.test(String(request.headers["cf-visitor"] ?? ""));
}

function answerProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "the body must be a JSON object";
  const body = value as Record<string, unknown>;
  const line = (text: unknown, max: number) => typeof text === "string" && text.length <= max && !/[\u0000-\u001f\u007f]/.test(text);
  if (!line(body.submission, 128) || body.submission === "") return '"submission" must be an ID of 1 to 128 characters, the same on a retry';
  if (!line(body.version, 64)) return '"version" must be the version from __pots/info that the person saw';
  if (typeof body.answers !== "object" || body.answers === null || Array.isArray(body.answers)) return '"answers" must be a JSON object';
  if (body.partial !== undefined && typeof body.partial !== "boolean") return '"partial" must be true or false';
  return undefined;
}

const MAX_DRAIN = 64 * 1024 * 1024;

/** A TCP that closes with received data unread may send a reset: https://www.rfc-editor.org/rfc/rfc1122#page-88 */
async function drained(request: IncomingMessage, answer: () => void): Promise<void> {
  if (!request.readableEnded) {
    let size = 0;
    try {
      for await (const chunk of request) {
        size += (chunk as Buffer).length;
        if (size > MAX_DRAIN) break;
      }
    } catch {
    }
  }
  answer();
}

function readBody(request: IncomingMessage, max = MAX_BODY): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = Number(request.headers["content-length"] ?? 0) > max;
    let settled = false;
    const done = (value: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) over = true;
      if (!over) chunks.push(chunk);
      else chunks.length = 0;
      if (size > MAX_DRAIN) {
        request.destroy();
        done(undefined);
      }
    });
    request.on("end", () => done(over ? undefined : Buffer.concat(chunks)));
    request.on("error", () => done(undefined));
    request.on("close", () => done(over || !request.readableEnded ? undefined : Buffer.concat(chunks)));
  });
}

function text(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(body);
}

function json(response: ServerResponse, status: number, value: unknown, close = false): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(close ? { connection: "close" } : {}) });
  response.end(JSON.stringify(value));
}

function html(response: ServerResponse, status: number, body: string, close = false): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...(close ? { connection: "close" } : {}) });
  response.end(response.req.method === "HEAD" ? undefined : body);
}

function redirectToFolder(response: ServerResponse, method: string, token: string, query: string): void {
  return method === "GET" || method === "HEAD" ? redirect(response, `${token}/${query}`) : text(response, 404, "Not found.");
}

function redirect(response: ServerResponse, location: string, status = 301): void {
  response.writeHead(status, { location, "cache-control": "no-store" });
  response.end();
}

async function sendFile(request: IncomingMessage, response: ServerResponse, file: Extract<Resolved, { kind: "file" }>, unchangedVersion?: () => Promise<string | undefined>): Promise<void> {
  await using handle = file.handle;
  const { size } = file;
  const etag = `W/"${size.toString(16)}-${Math.floor(file.mtimeMs).toString(16)}"`;
  const headers: Record<string, string | number> = {
    "content-type": contentType(file.path),
    "cache-control": FILE_CACHE,
    etag,
    "last-modified": new Date(file.mtimeMs).toUTCString(),
    "accept-ranges": "bytes",
  };
  const html = contentType(file.path).startsWith("text/html");
  if (html) {
    headers["cache-control"] = "no-store";
    delete headers.etag;
    delete headers["last-modified"];
    const version = await unchangedVersion?.();
    if (version !== undefined) headers["server-timing"] = `${VERSION_TIMING};desc="${version}"`;
  }
  const done = (status: number, extra: Record<string, string | number> = {}) => {
    response.writeHead(status, { ...headers, ...extra });
    response.end();
  };
  if (!html && request.headers["if-none-match"] === etag) return done(304);
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else start = Math.max(0, size - Number(range[2]));
    if (start > end || start >= size) return done(416, { "content-range": `bytes */${size}` });
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${size}`;
  }
  if (request.method === "HEAD" || size === 0) return done(status, { "content-length": size === 0 ? 0 : end - start + 1 });
  headers["content-length"] = end - start + 1;
  response.writeHead(status, headers);
  await pipeline(handle.createReadStream({ start, end }), response).catch(() => {});
}
