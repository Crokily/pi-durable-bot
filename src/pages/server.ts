import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { Print } from "../gateway/config.ts";
import { MAX_FILE_BYTES } from "../gateway/files.ts";
import { CHAT_COOKIE, type StoppedChats } from "./chat.ts";
import { renderChatEnded, renderChatPage } from "./chat-page.ts";
import { DESKTOP_COOKIE } from "./desktop.ts";
import { desktopHeaders, pickLang, renderDesktopEnded, renderDesktopPage } from "./desktop-page.ts";
import { contentType, openFile, pageFolder, pathSegments, type Resolved } from "./files.ts";
import { LOGIN_COOKIE, LOGIN_MINUTES } from "./login.ts";
import { renderLoginEnded, renderLoginPage } from "./login-page.ts";
import { SETUP_WORDS } from "./setup-words.ts";
import { SETUP_COOKIE, type SetupLinks } from "./setup.ts";
import { LANGUAGE_COOKIE, pickLanguage, renderSetupEnded, renderSetupPage, setupHeaders } from "./setup-page.ts";
import { renderFailed, renderNotFound, renderSecretExpired, renderSecretForm, renderSecretSaved, renderSecretUsed, SECRET_PAGE_HEADERS } from "./secret-page.ts";
import type { ChannelRequest, ChannelResponse } from "../core/channel.ts";
import { type Language, language } from "../core/language.ts";
import type { BotPages, OpenedLink } from "./store.ts";
import { type Scope, scopeOf } from "./links.ts";

// The page server's routes, on 127.0.0.1 and through the public address. The optional LAN listener serves only
// LAN setup and chat links, setup sign-in and the kit:
//   GET  /p/<token>/<path>            a file of the link's page folder; a folder gives its index.html
//   GET  /p/<token>/__pots/info       {"page", "version"}
//   POST /p/<token>/__pots/submit     a page's answers, all or a part: wakes the bot, once per submission ID
//   GET  /__pots/kit/<file>           the kit shipped with Pots, also at /p/<token>/__pots/kit/<file> for relative links
//   GET|POST /s/<token>               the password page, Pots' own, and its form
//   GET  /d/<token>/                  the desktop page, Pots' own; its script and noVNC are in the kit (kit/desktop/)
//   GET  /d/<token>/state             the desktop link's state, for its page
//   POST /d/<token>/start             Start: binds the link to this browser with a cookie
//   POST /d/<token>/end               {"how": "done" | "cannot", "note"}: the person hands the desktop back
//   WebSocket /d/<token>/ws           the VNC connection of a started link, from the browser that started it
//   GET  /g/<token>/                  the login page, Pots' own; its script is in the kit (kit/login/)
//   GET  /g/<token>/state[?after=N]   the login link's state; with after, it waits until the state is newer than N
//   POST /g/<token>/start             Start: binds the link to this browser with a cookie
//   POST /g/<token>/login             {provider, way: "oauth" | "api_key", replace?}: replace is a confirmed stored revision
//   POST /g/<token>/answer            {"question", "value"}: the answer to pi's open question
//   POST /g/<token>/cancel            the sign-in that runs stops
//   POST /g/<token>/done              the person is done: the link ends
//   GET  /i/<token>/                  the setup page, Pots' own, before any bot exists; its script is in the kit (kit/init/)
//   GET  /i/<token>/state[?after=v]   {state, mine, v, now, expires, local}, and for the browser that pressed Start:
//                                     login (the token of the page's /g/ link, or null), choice ({model, name, ok,
//                                     reason?} or null), bot ({id, name, chat, handoff} once made, or null), reserved
//                                     ({id, name, model, modelName}: a bot begun that did not start, or null); with
//                                     after, it waits until v is newer
//   POST /i/<token>/start             the consent's "OK, continue": binds the link to this browser with a cookie;
//                                     {ok, now, expires, login}
//   POST /i/<token>/cancel            the person says no: the link ends and nothing is made
//   GET  /i/<token>/ais               {ok, ready, subscriptions, more, apiKey, local}: what pots init offers, structured
//   POST /i/<token>/login             {ok, login}: the page's login link, a fresh one when the last one ended
//   POST /i/<token>/agy               {ok, provider: "agy"}: adds pi-agy for a Google AI subscription; then sign in to agy
//   GET  /i/<token>/models?provider=  {ok, models: [{ref, name, recommended?}]}, pi's default model first
//   POST /i/<token>/try               {model}: asks it for a word; {ok, model, name} makes it the current choice
//   POST /i/<token>/local             {server, baseUrl, apiKey?, model?, contextWindow?, replace?}: without model, the
//                                     server's models {ok, models: [{id, name}]}; with it, adds it to pi and tries it
//                                     as /try does, returning {ok, model, name}
//   POST /i/<token>/create            {name, model, language?}: makes the bot with the current choice, which must be
//                                     model, and starts it, told to speak language (the page's; else the request's);
//                                     {ok, bot: {id, name}, chat, handoff}; a press again only starts the same bot again
//   POST /i/<token>/handoff           {ok, chat, handoff}: a fresh hand-off to the made bot's chat, for the browser that
//                                     made it; the one before ends
//   GET  /c/<token>/                  the chat page, Pots' own: the bot's terminal DM in a browser, beside pots chat
//   POST /c/<token>/start             {handoff?}: binds the link to this browser with a cookie; a link the setup page
//                                     made takes its one-time hand-off code; {ok, now, expires}
//   GET  /c/<token>/state[?after=c]   {ok, cursor, lines, open, status, now, expires}: lines of the DM ({id, type, at, from:
//                                     "bot" | "you", text?, message?, emoji?, files?: [{name, type}], secret?: {file,
//                                     path, keys}, answers?}), the last 200 at first, then those after the cursor; open:
//                                     the requests for secrets no line answers ({message, text, file, path, keys});
//                                     status: the bot's, as facts; after is the opaque cursor string returned last time,
//                                     so the page waits for a new line or a new status
//   POST /c/<token>/send              {id, text, files?: [file ID]}: the person's message, once per id; {ok, message}
//   POST /c/<token>/upload            the file's bytes, up to 10 MB, with x-file-name (URI-encoded) and content-type;
//                                     kept for the bot, never served back; {ok, file: {id, name, type, size}}
//   POST /c/<token>/secret            {message, values: {KEY: value}}: answers one request for secrets, into its file in
//                                     the secrets folder only; empty keys are skipped; {ok, saved, skipped}
//   POST /c/<token>/done              the person is done: the link ends
//   Errors of the routes of /i/ and /c/: {ok: false, code, error} with the HTTP status: missing 404, 410 with the
//   link state when ended, elsewhere 409 at a Start from a second browser and 403 for its other requests, origin 403,
//   no-model, creating or no-terminal 409, not-running 503 (setup or the bot is stopping, or the bot does not run),
//   invalid 400 (413 for an oversized upload), ended 409 (a secret request already answered), unreachable 502,
//   unauthorized 401, no-list 422, failed 502 (a model or pi), 500 (the bot's start) or 503 (no chat link for the
//   hand-off), local 403 (a local link asked through a public address). A path or method these routes do not have gets
//   a plain-text 404 or 405, and a failure of Pots itself a plain-text 500, which the page takes as Pots not answering.
//   *    /channel/<bot>/<channel>     requests from a chat platform to a channel of a bot (Teams in HTTP mode); the
//                                     channel checks them itself
// Every response says Referrer-Policy: no-referrer and X-Content-Type-Options: nosniff. The bot's pages get no CSP; the
// password page gets a sandbox of its own, and desktop, login, setup and chat get a CSP that lets them load and talk
// only to this address. The setup, login and chat pages and their routes speak the language picked in the pages'
// language menu (the cookie pots_lang, which the kit sets), else the browser's (Accept-Language), else this computer's
// (a setup link's, as pots init gave it); the desktop page too, in English or Chinese.

/** The largest body of a page's answers or a password page's form. */
const MAX_BODY = 64 * 1024;
/** The cache of a file: the browser may keep it, but asks again each time, and no shared cache keeps it. */
const FILE_CACHE = "private, no-cache";
/** The Server-Timing name of a page's version, as the kit reads it. */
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
/** The largest request a chat platform sends a channel: Meta's WhatsApp webhooks are up to 3 MB. */
const MAX_CHANNEL_BODY = 4 * 1024 * 1024;
/** The largest message a desktop page's browser sends; noVNC's are small, a pasted text the largest. */
const MAX_SOCKET_MESSAGE = 4 * 1024 * 1024;
/** Tokens found, by the bot they belong to, so a request asks one bot's database, not all. */
const CACHE_LIMIT = 10_000;

export interface PageServerHost {
  /** The bots that run now. */
  bots(): Iterable<BotPages>;
  /** Whether the public address is a Cloudflare Quick Tunnel now, for the warnings of the password and desktop pages. */
  quickTunnel(): boolean;
  /** The hosts people reach the page server at now (publicUrl's, the Quick Tunnel's), for the desktop page's origin checks. */
  publicHosts(): string[];
  /** The origins of those addresses (scheme, host and port), which pages of public links have. */
  publicOrigins(): string[];
  /** The handler a channel serves at this path, if one does. */
  channelRoute(path: string): ((request: ChannelRequest) => Promise<ChannelResponse>) | undefined;
  /** The gateway's setup links, when it has them. */
  setup(): SetupLinks | undefined;
  /** The gateway's own store of pages, whose login links the setup page signs in with. */
  setupPages(): BotPages | undefined;
  /** The names of the bots of this computer, for the setup page's consent. */
  botNames(): string[];
  /** The chat links of the bots that do not run now, read only. */
  stoppedChats?(): StoppedChats | undefined;
  /** The kit folder shipped with Pots. */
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

  /** A bot stopped: forget which tokens were its. */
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

  /**
   * A request on the LAN address: only the links made for the local network, the setup store's login links that their
   * pages sign in with, and the kit. Every other path is not served there, as if it did not exist.
   */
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
      // Relative links in index.html need the closing "/". A relative Location keeps a path the proxy put in front.
      if (rest === undefined) return method === "GET" || method === "HEAD" ? redirect(response, `${token}/${query}`) : text(response, 404, "Not found.");
      const found = await this.#openLink(token!);
      if (!found) return text(response, 404, "Not found.");
      const sub = rest.slice(1);
      if (sub === "__pots/info") return method === "GET" ? this.#info(response, found.bot, found.link) : text(response, 405, "Use GET.");
      if (sub === "__pots/submit") return method === "POST" ? this.#submit(request, response, found.bot, found.link) : text(response, 405, "Use POST.");
      if (sub.startsWith("__pots/kit/")) return this.#kit(request, response, sub.slice("__pots/kit/".length));
      if (sub.startsWith("__pots/")) return text(response, 404, "Not found.");
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      return this.#file(request, response, found.bot, found.link, sub, query);
    }
    const secret = SECRET_PATH.exec(path);
    if (secret) return this.#secret(request, response, secret[1]!);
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

  /** A request from a chat platform to a channel that serves this path. The channel checks who sent it. */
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

  /** A WebSocket: only a desktop page's connection, of a started link, from the browser that started it. */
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

  /** The bot whose desktop link has this token. */
  #desktopOwner(token: string): Promise<BotPages | undefined> {
    return this.#owner(token, async (bot) => (await bot.desktop.view(token)) !== undefined);
  }

  /** The bot whose link has this token, as has() finds it. */
  async #owner(token: string, has: (bot: BotPages) => Promise<boolean>): Promise<BotPages | undefined> {
    const bots = [...this.#host.bots()];
    const owner = this.#owners.get(token);
    const known = bots.find((bot) => bot.id === owner);
    for (const bot of known ? [known] : bots) {
      if (!(await has(bot))) continue;
      if (this.#owners.size >= CACHE_LIMIT) this.#owners.clear();
      this.#owners.set(token, bot.id);
      return bot;
    }
    return undefined;
  }

  /**
   * A request from the desktop page itself: its Origin is an address of this page server. A cross-site page cannot
   * set the headers that would pass, so a link that leaked into another site's page still cannot be started or used.
   */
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
    // Relative links in the page need the closing "/", as a page's.
    if (rest === undefined) return method === "GET" || method === "HEAD" ? redirect(response, `${token}/${query}`) : text(response, 404, "Not found.");
    // The desktop page speaks English and Chinese: the one picked in the other pages' language menu, else the browser's.
    const chosen = cookie(request, LANGUAGE_COOKIE);
    const lang = chosen === "en" || chosen === "zh" ? chosen : pickLang(request.headers["accept-language"]);
    for (const [name, value] of Object.entries(desktopHeaders([request.headers.host, ...this.#host.publicHosts()]))) response.setHeader(name, value);
    const bot = await this.#desktopOwner(token);
    const secret = cookie(request, DESKTOP_COOKIE);
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      const view = bot ? await bot.desktop.view(token, secret) : undefined;
      if (!bot || !view) return html(response, 404, renderDesktopEnded("missing", "", lang));
      if (view.state === "open" || view.state === "started") {
        return html(response, 200, renderDesktopPage(view, bot.botName, { lang, quickTunnel: this.#host.quickTunnel(), remote: process.platform }));
      }
      return html(response, 410, renderDesktopEnded(view.state, bot.botName, lang));
    }
    if (rest === "/state") {
      if (method !== "GET") return text(response, 405, "Use GET.");
      const view = bot ? await bot.desktop.view(token, secret) : undefined;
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
    if (!bot) return json(response, 404, { ok: false, code: "missing", error: "This link does not work." });
    if (rest === "/start") {
      request.resume();
      const result = await bot.desktop.start(token, secret);
      if (!result.ok) return json(response, result.status, { ok: false, code: result.code, error: result.error });
      const seconds = Math.max(60, Math.ceil((result.view.expiresAt - Date.now()) / 1000) + 60);
      // No Path: the browser takes the folder of this request's path, /d/<token>, with any path a proxy put in front.
      response.setHeader("set-cookie", `${DESKTOP_COOKIE}=${result.secret}; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secureRequest(request) ? "; Secure" : ""}`);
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
    // Relative links in the page need the closing "/", as a page's.
    if (rest === undefined) return method === "GET" || method === "HEAD" ? redirect(response, `${token}/${query}`) : text(response, 404, "Not found.");
    const lang = pageLanguage(request, language());
    for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
    const bot = await this.#owner(token, async (each) => (await each.login.view(token)) !== undefined);
    const secret = cookie(request, LOGIN_COOKIE);
    const scope = (bot ? await bot.login.view(token) : undefined)?.scope ?? "public";
    // Where the link works, as for setup and chat links: the setup page's login link has its setup link's scope.
    if (bot && !this.#inScope(request, scope, lan)) {
      if (rest !== "/") return json(response, scope === "local" ? 403 : 404, { ok: false, code: scope === "local" ? "local" : "missing", error: scope === "local" ? "This link works only on the computer it was made for." : "This link does not work." });
      return scope === "local" ? html(response, 403, renderSetupEnded("local", lang)) : html(response, 404, renderLoginEnded("missing", "", lang));
    }
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      const view = bot ? await bot.login.view(token, secret) : undefined;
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
      if (!state) return json(response, 404, { state: "missing" });
      if (response.destroyed) return;
      return json(response, 200, state);
    }
    if (!["/start", "/login", "/answer", "/cancel", "/done"].includes(rest)) return text(response, 404, "Not found.");
    if (method !== "POST") return text(response, 405, "Use POST.");
    if (!this.#scopeOrigin(request, scope)) return json(response, 403, originError(lang));
    if (!bot) return json(response, 404, { ok: false, code: "missing", error: "This link does not work." });
    if (rest === "/start") {
      request.resume();
      const result = await bot.login.start(token, secret);
      if (!result.ok) return json(response, result.status, { ok: false, code: result.code, error: result.error });
      const seconds = Math.max(60, Math.ceil((result.view.expiresAt - Date.now()) / 1000) + 60);
      // No Path: the browser takes the folder of this request's path, /g/<token>, with any path a proxy put in front.
      response.setHeader("set-cookie", `${LOGIN_COOKIE}=${result.secret}; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secureRequest(request) ? "; Secure" : ""}`);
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

  /** Whether the request names a public host of the page server, in Host or X-Forwarded-Host. */
  #viaPublicHost(request: IncomingMessage): boolean {
    const forwarded = request.headers["x-forwarded-host"];
    const named = [request.headers.host, ...(Array.isArray(forwarded) ? forwarded : forwarded ? forwarded.split(",") : [])].map((each) => each?.trim().toLowerCase());
    const hosts = this.#host.publicHosts().map((each) => each.toLowerCase());
    return named.some((each) => each !== undefined && hosts.includes(each));
  }

  /**
   * Whether a link of this scope works for this request, here: a local link on 127.0.0.1 and not through a public host;
   * a LAN link only on the LAN listener; a public link not on the LAN listener. One check for the setup, login and chat
   * links, with the Origin check of #scopeOrigin for what changes something.
   */
  #inScope(request: IncomingMessage, scope: Scope, lan: boolean): boolean {
    if (scope === "lan") return lan;
    if (lan) return false;
    return scope === "public" || !this.#viaPublicHost(request);
  }

  /**
   * Whether the request comes from the page of a link of this scope: its Origin is the complete origin (scheme, host,
   * port) that pages of this scope have, 127.0.0.1's for a local link, the LAN address's for a LAN link, the public
   * address's for a public link. A proxy that rewrites Host cannot make a public page pass for a local one.
   */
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
    // Relative links in the page need the closing "/", as a page's.
    if (rest === undefined) return method === "GET" || method === "HEAD" ? redirect(response, `${token}/${query}`) : text(response, 404, "Not found.");
    for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
    const setup = this.#host.setup();
    const secret = cookie(request, SETUP_COOKIE);
    const view = setup ? await setup.view(token, secret) : undefined;
    const lang = pageLanguage(request, view?.language ?? "en");
    // A link works only where its scope says: a local one not through the public address, a second guard behind Start.
    const scope = view ? scopeOf(view) : "public";
    const refusedHere = view !== undefined && !this.#inScope(request, scope, lan);
    if (rest === "/") {
      if (method !== "GET" && method !== "HEAD") return text(response, 405, "Use GET.");
      if (!setup || !view || (refusedHere && scope !== "local")) return html(response, 404, renderSetupEnded("missing", lang));
      if (refusedHere) return html(response, 403, renderSetupEnded("local", lang));
      if (view.state === "open" || view.state === "started") {
        return html(response, 200, renderSetupPage(view, { lang, lan: view.lan, quickTunnel: !view.local && !view.lan && this.#host.quickTunnel(), others: this.#host.botNames() }));
      }
      // The browser that made the bot goes on to its chat, also when the hand-off must be made again.
      const resume = view.state === "made" && view.mine && !!(await setup.state(token, secret))?.bot;
      return html(response, 410, renderSetupEnded(view.state, lang, resume));
    }
    const fail = (result: { status: number; code: string; error: string }) => json(response, result.status, { ok: false, code: result.code, error: result.error });
    if (!setup || !view || (refusedHere && scope !== "local")) return fail({ status: 404, code: "missing", error: "This link does not work." });
    if (refusedHere) return fail({ status: 403, code: "local", error: "This link works only on the computer it was made for." });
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
      // No Path: the browser takes the folder of this request's path, /i/<token>, with any path a proxy put in front.
      // The link ends an hour after the last action; the cookie may outlive it, as the link decides.
      response.setHeader("set-cookie", `${SETUP_COOKIE}=${result.secret}; Max-Age=${7 * 86_400}; HttpOnly; SameSite=Strict${secureRequest(request) ? "; Secure" : ""}`);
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
    if (rest === undefined) return method === "GET" || method === "HEAD" ? redirect(response, `${token}/${query}`) : text(response, 404, "Not found.");
    for (const [name, value] of Object.entries(setupHeaders())) response.setHeader(name, value);
    const bot = await this.#owner(token, async (each) => (await each.chat.view(token)) !== undefined);
    const secret = cookie(request, CHAT_COOKIE);
    // A link of a bot that does not run now: its page says so, from the bot's own links, and nothing is written.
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
        if (stopped && !view.mine) return html(response, 503, renderChatEnded("not-running", lang, view.local, name));
        const quickTunnel = !view.local && !view.lan && this.#host.quickTunnel();
        return html(response, 200, renderChatPage({ name, lang, mine: view.mine, local: view.local, lan: view.lan, quickTunnel }));
      }
      return html(response, 410, renderChatEnded(view.state, lang, view.local));
    }
    const fail = (result: { status: number; code: string; error: string }, close = false) => json(response, result.status, { ok: false, code: result.code, error: result.error }, close);
    if (!view || (refusedHere && scope !== "local")) return fail({ status: 404, code: "missing", error: "This link does not work." });
    if (refusedHere) return fail({ status: 403, code: "local", error: "This link works only on the computer it was made for." });
    // The page went away: a question for news that waits stops.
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
    // The cookie lasts as long as the link: each action that is taken sends it again.
    const keep = (value: string | undefined) => {
      if (value) response.setHeader("set-cookie", `${CHAT_COOKIE}=${value}; Max-Age=${7 * 86_400}; HttpOnly; SameSite=Strict${secureRequest(request) ? "; Secure" : ""}`);
    };
    if (rest === "/upload") {
      // Who may upload is looked at before the bytes are read; the bytes of a refused upload are read and dropped, so
      // the browser gets the answer and not a connection that was cut.
      const may = await bot.chat.may(token, secret);
      if (!may.ok) return drained(request, () => fail(may, true));
      const bytes = await readBody(request, MAX_FILE_BYTES);
      if (!bytes) return drained(request, () => json(response, 413, { ok: false, code: "invalid", error: `The file is over ${MAX_FILE_BYTES / 1024 / 1024} MB.` }, true));
      let fileName = "file";
      try {
        fileName = decodeURIComponent(String(request.headers["x-file-name"] ?? "file"));
      } catch {
        // A name that is not URI-encoded: the plain default.
      }
      const result = await bot.chat.upload(token, secret, fileName, String(request.headers["content-type"] ?? ""), bytes);
      if (result.ok) keep(secret);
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
      // No Path, as the other links: the browser takes /c/<token>. The link ends a day after the last action.
      keep(result.secret);
      return json(response, 200, { ok: true, now: Date.now(), expires: result.view.expiresAt });
    }
    const result =
      rest === "/send"
        ? await bot.chat.send(token, secret, { id: value.id, text: value.text, files: value.files })
        : rest === "/secret"
          ? await bot.chat.secret(token, secret, { message: value.message, values: value.values })
          : await bot.chat.done(token, secret);
    if (result.ok && rest !== "/done") keep(secret);
    return result.ok ? json(response, 200, result) : fail(result);
  }

  /** The link with this token and its bot; it counts as opened now. */
  async #openLink(token: string): Promise<{ bot: BotPages; link: OpenedLink } | undefined> {
    const bots = [...this.#host.bots()];
    const owner = this.#owners.get(token);
    const known = bots.find((bot) => bot.id === owner);
    for (const bot of known ? [known] : bots) {
      const link = await bot.openLink(token);
      if (!link) continue;
      if (this.#owners.size >= CACHE_LIMIT) this.#owners.clear();
      this.#owners.set(token, bot.id);
      return { bot, link };
    }
    return undefined;
  }

  async #file(request: IncomingMessage, response: ServerResponse, bot: BotPages, link: OpenedLink, sub: string, query: string): Promise<void> {
    const folder = await pageFolder(bot.dir, link.page);
    const segments = pathSegments(sub);
    if (!folder || !segments) return text(response, 404, "Not found.");
    // An HTML file says the page's version in a header, bound to this response, which the kit reads: a version read
    // later could be of a page that changed meanwhile. The version is looked at before and after the open; when the
    // page changed between them, no header goes, and the kit asks __pots/info.
    const before = await bot.version(link.page);
    const resolved = await openFile(folder, segments, sub === "" || sub.endsWith("/"), true);
    if (!resolved) return text(response, 404, "Not found.");
    if (resolved.kind === "folder") return redirect(response, `${sub.split("/").pop()}/${query}`);
    if (!contentType(resolved.path).startsWith("text/html")) return sendFile(request, response, resolved);
    const after = await bot.version(link.page);
    await sendFile(request, response, resolved, before !== undefined && before === after ? after : undefined);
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

  async #secret(request: IncomingMessage, response: ServerResponse, token: string): Promise<void> {
    for (const [name, value] of Object.entries(SECRET_PAGE_HEADERS)) response.setHeader(name, value);
    const method = request.method ?? "GET";
    let found: { bot: BotPages; view: NonNullable<Awaited<ReturnType<BotPages["secretLink"]>>> } | undefined;
    for (const bot of this.#host.bots()) {
      const view = await bot.secretLink(token);
      if (view) {
        found = { bot, view };
        break;
      }
    }
    if (!found) return html(response, 404, renderNotFound());
    const { bot, view } = found;
    if (method === "GET" || method === "HEAD") {
      if (view.state === "used") return html(response, 410, renderSecretUsed());
      if (view.state === "expired") return html(response, 410, renderSecretExpired());
      return html(response, 200, renderSecretForm(view, bot.botName, { quickTunnel: this.#host.quickTunnel(), now: Date.now() }));
    }
    if (method !== "POST") return html(response, 405, renderNotFound());
    const body = await readBody(request);
    if (!body) return html(response, 400, renderFailed(`The form is over ${MAX_BODY / 1024} KB.`), true);
    let result: Awaited<ReturnType<BotPages["submitSecret"]>>;
    try {
      result = await bot.submitSecret(token, new URLSearchParams(body.toString("utf8")));
    } catch (error) {
      this.#host.print("secret page failed", { link: view.id, error: error instanceof Error ? error.message : String(error) });
      return html(response, 500, renderFailed("Pots could not save the values on its computer."));
    }
    if (result === "saved") return html(response, 200, renderSecretSaved(view, bot.botName));
    if (result === "used") return html(response, 409, renderSecretUsed());
    if (result === "expired") return html(response, 410, renderSecretExpired());
    if (result === "missing") return html(response, 404, renderNotFound());
    html(response, 400, renderSecretForm(view, bot.botName, { quickTunnel: this.#host.quickTunnel(), now: Date.now(), problem: result.problem }));
  }
}

/** The language of the setup, login and chat pages and of what their routes say: as the language menu picked it in this browser, else as the browser asks, else the fallback. */
function pageLanguage(request: IncomingMessage, fallback: Language): Language {
  return pickLanguage(request.headers["accept-language"], fallback, cookie(request, LANGUAGE_COOKIE));
}

// The desktop page displays the server's explanation; setup, login and chat use the code in the page's own language.
function originError(lang: Language) {
  return { ok: false, code: "origin", error: SETUP_WORDS[lang].origin };
}

/** The value of a cookie the request sent, or undefined. */
function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

/** Whether the person's browser reached the page server over HTTPS, as the proxy in front says. */
function secureRequest(request: IncomingMessage): boolean {
  const proto = request.headers["x-forwarded-proto"];
  if ((Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim() === "https") return true;
  return /"scheme"\s*:\s*"https"/.test(String(request.headers["cf-visitor"] ?? ""));
}

/** Why a page's answers are not as the kit sends them, or undefined. */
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

/** The most of a refused body that is read and dropped before the answer; past it, the connection is cut. */
const MAX_DRAIN = 64 * 1024 * 1024;

/**
 * Answer after the rest of the request's body is read and dropped: a client that still sends gets the answer, where
 * an answer before the end of its body makes some systems (Windows) cut the connection. A body past MAX_DRAIN is cut.
 */
async function drained(request: IncomingMessage, answer: () => void): Promise<void> {
  if (!request.readableEnded) {
    let size = 0;
    try {
      for await (const chunk of request) {
        size += (chunk as Buffer).length;
        if (size > MAX_DRAIN) break;
      }
    } catch {
      // The client went away.
    }
  }
  answer();
}

/**
 * The request's body, or undefined when it is over max. A body over max is still read to its end and dropped (up to
 * MAX_DRAIN), so the client gets the answer: an answer before the end of the body makes some systems (Windows) cut the
 * connection.
 */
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

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(301, { location, "cache-control": "no-store" });
  response.end();
}

/**
 * An open file, read from its descriptor only, with a validator so the browser can ask whether it changed, and one
 * byte range when asked (video needs it). The descriptor is closed when the file is sent, or at once when no body goes.
 * With a page version (an HTML file of a page): the version in a Server-Timing header, and no validator and no cache,
 * so the browser always gets the header with the file, never a kept copy with an older one.
 */
async function sendFile(request: IncomingMessage, response: ServerResponse, file: Extract<Resolved, { kind: "file" }>, version?: string): Promise<void> {
  const { size, handle } = file;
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
    if (version !== undefined) headers["server-timing"] = `${VERSION_TIMING};desc="${version}"`;
  }
  const done = async (status: number, extra: Record<string, string | number> = {}) => {
    await handle.close().catch(() => {});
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
  const stream = handle.createReadStream({ start, end, autoClose: true });
  stream.on("error", () => response.destroy());
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}
