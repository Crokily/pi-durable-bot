import { createServer, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import type { ChannelHttp, ChannelRequest, ChannelResponse } from "../core/channel.ts";
import type { Print } from "../gateway/config.ts";
import { StoppedChats } from "./chat.ts";
import { ensureCloudflared } from "./cloudflared.ts";
import { readSettings, writeSetting } from "./settings.ts";
import { PageRequests } from "./server.ts";
import { listBots, nameOf } from "../bot/new-bot.ts";
import type { Language } from "../core/language.ts";
import { SETUP_OWNER, type SetupLinks } from "./setup.ts";
import { type BotPages, PAGE_DAYS } from "./store.ts";
import type { Scope } from "./links.ts";
import { QuickTunnel, stopLeftoverTunnel, type TunnelOptions } from "./tunnel.ts";

// The page server of a gateway: one per POTS_HOME, for every bot. Its port is chosen once and kept in settings.json; its
// public address is settings.json's publicUrl, or else a Cloudflare Quick Tunnel that starts at the first link.

/** kit/ of this package, next to src/ or dist/. */
const KIT_DIR = fileURLToPath(new URL("../../kit/", import.meta.url));
/** How often the server tries its port again while it cannot listen. */
const RETRY_MS = 30_000;
const DAY_MS = 86_400_000;

export type Via = "public-url" | "quick-tunnel" | "local" | "lan";

/** What the terminal says with a link over the local network, which is plain HTTP. */
export const LAN_NOTE = "This link is plain HTTP on your local network: use it only on a network that you trust, such as your home's. What is typed on the page, such as an API key, is not encrypted.";

/** How often the page server looks whether a link over the local network lives, to listen there or stop. For tests: change it before start(). */
export const lanTimes = { checkMs: 60_000 };

/** Whether ip is an address of a private network only: RFC 1918, IPv4 link-local, or an IPv6 unique local address. */
export function privateAddress(ip: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip);
}

/**
 * This computer's address on its local network: its first private IPv4 address, else its first IPv6 unique local one.
 * A computer with only public addresses (a VPS) has none: a plain-HTTP link there would go over the internet.
 */
export function lanAddress(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | undefined {
  const addresses = Object.values(interfaces)
    .flat()
    .filter((each): each is NonNullable<typeof each> => each !== undefined && !each.internal)
    .map((each) => each.address)
    .filter(privateAddress);
  return addresses.find((ip) => ip.includes(".")) ?? addresses[0];
}

/** An address as the host of a URL: an IPv6 address in brackets. */
const urlHost = (ip: string) => (ip.includes(":") ? `[${ip}]` : ip);

/**
 * No public address for a link of another device could be had now (the Quick Tunnel did not start): the one failure
 * after which a link over the local network may help. The control endpoints pass its code on.
 */
export class NoAddress extends Error {
  readonly controlCode = "address";
}

/** What the terminal says while it waits for a new Quick Tunnel, which can take up to a minute. */
export const QUICK_TUNNEL_STARTING = "Starting a Cloudflare Quick Tunnel for the link: this takes up to a minute.";

/** The facts the agent passes on when a link goes through a Quick Tunnel. */
export const QUICK_TUNNEL_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see the page's content, and Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_SECRET_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see what is typed on the page, and Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_LOGIN_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, and Cloudflare can see what the page shows and what is typed on it. A device code is safe there. A copy code or a pasted address is not: Cloudflare sees it and the sign-in link, which can be enough to finish the sign-in (Anthropic's sign-in link holds its PKCE verifier). An API key typed on the page is seen as on the password page. Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_SETUP_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, and Cloudflare can see what the page shows and what is typed on it, such as an API key. Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_DESKTOP_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see your screen and every key typed on the page, and Cloudflare says Quick Tunnels are for testing and development.";

export interface PageHostOptions {
  /** POTS_HOME. */
  readonly home: string;
  readonly settingsFile: string;
  /** POTS_HOME/bin: Pots' own cloudflared. */
  readonly binDir: string;
  readonly print: Print;
  readonly kitDir?: string;
  /** The command that runs cloudflared; tests give a fake one. */
  readonly cloudflared?: () => Promise<readonly string[]>;
  readonly tunnel?: Pick<TunnelOptions, "backoff" | "startTimeoutMs" | "ready">;
  /** The bots' folders, for the setup page, and the chat pages of the bots that do not run now; none by default. */
  readonly botsDir?: string;
  /** The secrets folder, for the chat pages of the bots that do not run now. */
  readonly secretsDir?: string;
  /** This computer's LAN address; lanAddress() by default. For tests. */
  readonly lanAddress?: () => string | undefined;
}

export interface PageServerStatus {
  port?: number;
  listening: boolean;
  /** Why the server does not listen, or why settings.json cannot be used. */
  problem?: string;
  via?: Via;
  address?: string;
  tunnel?: ReturnType<QuickTunnel["status"]>;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export class PageHost {
  readonly #options: PageHostOptions;
  readonly #bots = new Map<string, BotPages>();
  /** The paths channels serve, with their handlers. */
  readonly #channels = new Map<string, (request: ChannelRequest) => Promise<ChannelResponse>>();
  readonly #requests: PageRequests;
  #server: Server | undefined;
  #port: number | undefined;
  #problem: string | undefined;
  #retry: ReturnType<typeof setInterval> | undefined;
  #tunnel: QuickTunnel | undefined;
  #setup: SetupLinks | undefined;
  /** The listener on the LAN address, while a link over the local network lives. */
  #lan: { server: Server; ip: string } | undefined;
  #lanOpening: Promise<string> | undefined;
  #lanCheck: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(options: PageHostOptions) {
    this.#options = options;
    const stopped = options.botsDir ? new StoppedChats({ botsDir: options.botsDir, secretsDir: options.secretsDir ?? options.home, running: (id) => this.#bots.has(id) }) : undefined;
    this.#requests = new PageRequests({
      stoppedChats: () => stopped,
      bots: () => this.#bots.values(),
      quickTunnel: () => this.#quickTunnel(),
      publicHosts: () => this.#publicHosts(),
      publicOrigins: () => this.#publicOrigins(),
      channelRoute: (path) => this.#channels.get(path),
      setup: () => this.#setup,
      setupPages: () => [...this.#bots.values()].find((bot) => bot.id === SETUP_OWNER),
      botNames: () => (options.botsDir ? listBots(options.botsDir).map((id) => nameOf(id, options.botsDir)) : []),
      kitDir: options.kitDir ?? KIT_DIR,
      print: options.print,
    });
  }

  get port(): number | undefined {
    return this.#port;
  }

  /** Listen on the kept port, or choose one and keep it. A port that is taken is reported, and tried again now and then. */
  async start(): Promise<void> {
    // A tunnel a crashed gateway left would make the kept port public again, at its old address.
    stopLeftoverTunnel(this.#options.home, this.#options.print);
    await this.#listen();
    if (!this.#server) this.#retry = setInterval(() => void this.#listen(), RETRY_MS).unref();
    this.#lanCheck = setInterval(() => void this.#syncLan(), lanTimes.checkMs).unref();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#retry);
    clearInterval(this.#lanCheck);
    await this.#tunnel?.stop();
    await this.#closeLan();
    const server = this.#server;
    this.#server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** The page server as one channel of a bot uses it: the path /channel/<bot>/<channel>. */
  channelHttp(bot: string, channel: string): ChannelHttp {
    const path = `/channel/${encodeURIComponent(bot)}/${encodeURIComponent(channel)}`;
    return {
      serve: (handler) => {
        this.#channels.set(path, handler);
        return {
          path,
          close: () => {
            if (this.#channels.get(path) === handler) this.#channels.delete(path);
          },
        };
      },
      publicUrl: () => {
        try {
          return readSettings(this.#options.settingsFile).publicUrl;
        } catch {
          return undefined;
        }
      },
    };
  }

  register(bot: BotPages): void {
    this.#bots.set(bot.id, bot);
    void this.#syncLan();
  }

  /** The gateway's setup links, served at /i/. */
  serveSetup(setup: SetupLinks): void {
    this.#setup = setup;
    void this.#syncLan();
  }

  unregister(id: string): void {
    this.#bots.delete(id);
    this.#requests.forget(id);
  }

  async #listen(): Promise<void> {
    if (this.#server || this.#stopped) return;
    const file = this.#options.settingsFile;
    let port: number | undefined;
    try {
      port = readSettings(file).pagePort;
    } catch (error) {
      return this.#report(error instanceof Error ? error.message : String(error));
    }
    const server = createServer(this.#requests.handle);
    server.on("upgrade", this.#requests.upgrade);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port ?? 0, "127.0.0.1", () => resolve());
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return this.#report(
        code === "EADDRINUSE" || code === "EACCES"
          ? `port ${port} (pagePort in ${file}) is taken by another program, so pages are not served; free it, or set another pagePort there and restart Pots (a Funnel or proxy that points at the old port must change too)`
          : `the page server could not listen on 127.0.0.1:${port ?? 0}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const chosen = (server.address() as { port: number }).port;
    if (port === undefined) {
      try {
        await writeSetting("pagePort", chosen, file);
      } catch (error) {
        server.close();
        return this.#report(`could not keep the page server's port in ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#server = server;
    this.#port = chosen;
    this.#problem = undefined;
    clearInterval(this.#retry);
    this.#options.print("page server started", { port: chosen });
  }

  #report(problem: string): void {
    if (this.#problem !== problem) this.#options.print("page server not running", { problem });
    this.#problem = problem;
  }

  #quickTunnel(): boolean {
    try {
      return readSettings(this.#options.settingsFile).publicUrl === undefined;
    } catch {
      return true;
    }
  }

  /** The hosts that people reach the page server at now: publicUrl's, or the Quick Tunnel's. */
  #publicHosts(): string[] {
    const hosts: string[] = [];
    try {
      const publicUrl = readSettings(this.#options.settingsFile).publicUrl;
      if (publicUrl) hosts.push(new URL(publicUrl).host);
    } catch {
      // settings.json is wrong; pots status says so
    }
    if (this.#tunnel?.address) hosts.push(new URL(this.#tunnel.address).host);
    return hosts;
  }

  /** The origins of the public addresses: publicUrl's, and the Quick Tunnel's. */
  #publicOrigins(): string[] {
    const origins: string[] = [];
    try {
      const publicUrl = readSettings(this.#options.settingsFile).publicUrl;
      if (publicUrl) origins.push(new URL(publicUrl).origin);
    } catch {
      // settings.json is wrong; pots status says so
    }
    if (this.#tunnel?.address) origins.push(new URL(this.#tunnel.address).origin);
    return origins;
  }

  /**
   * The public address links use now. With publicUrl in settings.json, that one, and a Quick Tunnel that still runs is
   * stopped. Without it, the Quick Tunnel's address; start: start it if it does not run and wait for its address.
   */
  async #address(start: boolean): Promise<{ base?: string; via: Via }> {
    const settings = readSettings(this.#options.settingsFile);
    if (settings.publicUrl) {
      if (this.#tunnel) {
        const tunnel = this.#tunnel;
        this.#tunnel = undefined;
        await tunnel.stop();
        this.#options.print("quick tunnel stopped: settings.json has a publicUrl");
      }
      return { base: settings.publicUrl, via: "public-url" };
    }
    if (!start) return { ...(this.#tunnel?.address ? { base: this.#tunnel.address } : {}), via: "quick-tunnel" };
    if (this.#port === undefined) throw new Error(`the page server is not running: ${this.#problem ?? "it is starting"}`);
    // A link made while the host stops starts no tunnel that nothing would stop.
    if (this.#stopped) throw new Error("the page server is stopping");
    this.#tunnel ??= new QuickTunnel({
      target: `http://127.0.0.1:${this.#port}`,
      home: this.#options.home,
      program: this.#options.cloudflared ?? (async () => [await ensureCloudflared(this.#options.binDir, { print: this.#options.print })]),
      print: this.#options.print,
      ...this.#options.tunnel,
    });
    return { base: await this.#tunnel.ensure(), via: "quick-tunnel" };
  }

  /** The address of a new link: this computer's (local), the LAN's (lan), or the public one. */
  async #base(input: { local: boolean; lan?: boolean }): Promise<{ base?: string; via: Via }> {
    if (input.local) return { base: `http://127.0.0.1:${this.#port}`, via: "local" };
    if (input.lan) return { base: `http://${urlHost(await this.#openLan())}:${this.#port}`, via: "lan" };
    try {
      return await this.#address(true);
    } catch (error) {
      throw new NoAddress(error instanceof Error ? error.message : String(error));
    }
  }

  /** Listen on the LAN address too, with the same port, for the links over the local network only. Its IP address. */
  #openLan(): Promise<string> {
    if (this.#lan) return Promise.resolve(this.#lan.ip);
    this.#lanOpening ??= this.#listenLan().finally(() => (this.#lanOpening = undefined));
    return this.#lanOpening;
  }

  async #listenLan(): Promise<string> {
    if (this.#stopped) throw new Error("the page server is stopping");
    if (this.#port === undefined) throw new Error(`the page server is not running: ${this.#problem ?? "it is starting"}`);
    const ip = this.#lanAddress();
    if (!ip) throw new Error("this computer has no address on a private local network");
    const server = createServer(this.#requests.handleLan);
    server.on("upgrade", (_request, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#port, ip, () => resolve());
    });
    this.#lan = { server, ip };
    this.#options.print("page server listens on the local network", { ip, port: this.#port });
    return ip;
  }

  /**
   * The LAN listener follows the LAN links: it listens while one lives, also again after a restart, and stops when none
   * does. Called now and then, and when the setup links or a bot's links come.
   */
  async #syncLan(): Promise<void> {
    const live = (await this.#setup?.lanLive().catch(() => true)) || (await Promise.all([...this.#bots.values()].map((bot) => bot.chat.lanLive().catch(() => true)))).some(Boolean);
    if (live && !this.#lan && this.#server && !this.#stopped) {
      await this.#openLan().catch((error: unknown) => this.#options.print("page server cannot listen on the local network", { error: error instanceof Error ? error.message : String(error) }));
    } else if (!live && this.#lan) await this.#closeLan();
  }

  async #closeLan(): Promise<void> {
    const lan = this.#lan;
    if (!lan) return;
    this.#lan = undefined;
    lan.server.closeAllConnections();
    await new Promise<void>((resolve) => lan.server.close(() => resolve()));
    this.#options.print("page server stopped listening on the local network");
  }

  /**
   * For pots init, before it asks for a link: how a link for another device would go, without starting anything. via:
   * the publicUrl, or a Quick Tunnel that the link would start (with its note); lan: this computer's LAN address, for a
   * link over the local network on the person's choice.
   */
  addresses(): { via: "public-url" | "quick-tunnel"; address?: string; note?: string; lan?: string; lanNote: string } {
    const settings = readSettings(this.#options.settingsFile);
    const lan = this.#lanAddress();
    const tail = { ...(lan ? { lan } : {}), lanNote: LAN_NOTE };
    if (settings.publicUrl) return { via: "public-url", address: settings.publicUrl, ...tail };
    return { via: "quick-tunnel", ...(this.#tunnel?.address ? { address: this.#tunnel.address } : {}), note: QUICK_TUNNEL_SETUP_NOTE, ...tail };
  }

  #lanAddress(): string | undefined {
    return (this.#options.lanAddress ?? lanAddress)();
  }

  #ready(): void {
    if (this.#port === undefined) throw new Error(`the page server is not running: ${this.#problem ?? "it is starting"}`);
  }

  /** pots page link: a new link to a page, written before it is given out. */
  async link(bot: BotPages, page: string, person?: string): Promise<{ link: string; url: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.createLink(page, person);
    let address: { base?: string; via: Via };
    try {
      address = await this.#address(true);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return { link: made.id, url: `${address.base}/p/${made.token}/`, via: address.via, ...(address.via === "quick-tunnel" ? { note: QUICK_TUNNEL_NOTE } : {}) };
  }

  /** pots page secret: a password link for one submission, open for an hour. */
  async secret(
    bot: BotPages,
    input: { file: string; keys: readonly string[]; text?: string; person?: string },
  ): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.createSecretLink(input);
    let address: { base?: string; via: Via };
    try {
      address = await this.#address(true);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return {
      link: made.id,
      url: `${address.base}/s/${made.token}`,
      expires: new Date(made.expiresAt).toISOString(),
      via: address.via,
      ...(address.via === "quick-tunnel" ? { note: QUICK_TUNNEL_SECRET_NOTE } : {}),
    };
  }

  /**
   * pots page desktop: a link to Pots' own desktop page, with which one person sees and controls the bot's screen. Pots
   * checks first that it reaches the VNC server of bot.json.
   */
  async desktop(
    bot: BotPages,
    input: { text: string; input?: string; area?: string; minutes?: number; person?: string },
  ): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.desktop.create(input);
    let address: { base?: string; via: Via };
    try {
      address = await this.#address(true);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return {
      link: made.id,
      url: `${address.base}/d/${made.token}/`,
      expires: new Date(made.expiresAt).toISOString(),
      via: address.via,
      ...(address.via === "quick-tunnel" ? { note: QUICK_TUNNEL_DESKTOP_NOTE } : {}),
    };
  }

  /**
   * pots page login: a link to Pots' own login page, where one person signs in to a model provider with a subscription
   * or an API key, for every bot and pi on this computer.
   */
  async login(bot: BotPages, input: { provider?: string; text?: string; person?: string }): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.login.create(input);
    let address: { base?: string; via: Via };
    try {
      address = await this.#address(true);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return {
      link: made.id,
      url: `${address.base}/g/${made.token}/`,
      expires: new Date(made.expiresAt).toISOString(),
      via: address.via,
      ...(address.via === "quick-tunnel" ? { note: QUICK_TUNNEL_LOGIN_NOTE } : {}),
    };
  }

  /**
   * pots init: a setup link. local: for a browser on this computer, at 127.0.0.1 and the page server's port, with no
   * tunnel; else at the public address, as the other links.
   */
  async setupLink(input: { local: boolean; lan?: boolean; language: Language; person: string }): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const setup = this.#setup;
    if (!setup) throw new Error("this gateway has no setup links");
    const made = await setup.create(input);
    let address: { base?: string; via: Via };
    try {
      address = await this.#base(input);
    } catch (error) {
      await setup.revoke(made.id);
      throw error;
    }
    return {
      link: made.id,
      url: `${address.base}/i/${made.token}/`,
      expires: new Date(made.expiresAt).toISOString(),
      via: address.via,
      ...(address.via === "quick-tunnel" ? { note: QUICK_TUNNEL_SETUP_NOTE } : address.via === "lan" ? { note: LAN_NOTE } : {}),
    };
  }

  /**
   * pots chat --browser or --link: a link to the bot's chat page, its terminal DM in a browser. local: for this
   * computer's browser, at 127.0.0.1.
   */
  async chat(bot: BotPages, input: { local: boolean; lan?: boolean; person?: string }): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.chat.create({ local: input.local, lan: input.lan === true, ...(input.person ? { person: input.person } : {}) });
    let address: { base?: string; via: Via };
    try {
      address = await this.#base(input);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return {
      link: made.id,
      url: `${address.base}/c/${made.token}/`,
      expires: new Date(made.expiresAt).toISOString(),
      via: address.via,
      ...(address.via === "quick-tunnel" ? { note: QUICK_TUNNEL_SETUP_NOTE } : address.via === "lan" ? { note: LAN_NOTE } : {}),
    };
  }

  /** For pots init: a setup link's state. */
  async setupState(link: string): Promise<unknown> {
    const found = await this.#setup?.status(link);
    if (!found) throw new Error(`there is no setup link ${JSON.stringify(link)}`);
    return found;
  }

  /** pots page unlink: by link ID or by URL. */
  async unlink(bot: BotPages, link: string): Promise<string> {
    const token = /\/(?:p|s|d|g|c)\/([A-Za-z0-9_-]{16,128})(?:\/|$)/.exec(link)?.[1];
    const revoked = await bot.revoke(token ?? link.trim());
    if (!revoked) throw new Error(`there is no link ${JSON.stringify(link)} of this bot (pots page list shows them)`);
    return `Unlinked ${revoked}.`;
  }

  /** pots page list: the bot's pages and links, with their URLs at the address links use now. */
  async list(bot: BotPages): Promise<unknown> {
    const listing = await bot.list();
    let address: { base?: string; via: Via } = { via: "quick-tunnel" };
    let problem: string | undefined;
    try {
      address = await this.#address(false);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    const url = (path: string) => (address.base ? `${address.base}${path}` : null);
    // Each link at the address of its own scope: a local link at 127.0.0.1, a LAN link at the LAN address.
    const scoped = (scope: Scope, path: string) =>
      scope === "local" ? (this.#port === undefined ? null : `http://127.0.0.1:${this.#port}${path}`) : scope === "lan" ? (this.#lan ? `http://${urlHost(this.#lan.ip)}:${this.#port}${path}` : null) : url(path);
    return {
      via: address.via,
      address: address.base ?? null,
      ...(address.base
        ? {}
        : { addressNote: problem ?? "no Quick Tunnel runs now; the next pots page link, secret, desktop or login starts one, and the links of the public address work again at its address (a local link works at 127.0.0.1, in this computer's browser)" }),
      pages: listing.pages.map((page) => ({
        page: page.page,
        kept: page.kept,
        version: page.version,
        lastOpened: iso(page.lastOpened),
        lastChanged: iso(page.lastChanged),
        deleteAfter: page.kept || page.lastChanged === null ? null : iso(Math.max(page.lastOpened ?? 0, page.lastChanged) + PAGE_DAYS * DAY_MS),
        links: page.links.map((link) => ({ link: link.link, url: url(`/p/${link.token}/`), for: link.for, created: iso(link.created) })),
      })),
      secretLinks: listing.secretLinks.map((link) => ({
        link: link.link,
        url: url(`/s/${link.token}`),
        file: link.file,
        keys: link.keys,
        for: link.for,
        created: iso(link.created),
        expires: iso(link.expires),
        state: link.state,
      })),
      desktopLinks: listing.desktopLinks.map((link) => ({
        link: link.link,
        url: url(`/d/${link.token}/`),
        for: link.for,
        text: link.text,
        created: iso(link.created),
        expires: iso(link.expires),
        state: link.state,
        started: iso(link.started),
        ended: iso(link.ended),
        connected: link.connected,
      })),
      loginLinks: listing.loginLinks.map((link) => ({
        link: link.link,
        url: scoped(link.scope, `/g/${link.token}/`),
        scope: link.scope,
        for: link.for,
        provider: link.provider,
        created: iso(link.created),
        expires: iso(link.expires),
        state: link.state,
        started: iso(link.started),
        ended: iso(link.ended),
        signedIn: link.signedIn,
      })),
      chatLinks: listing.chatLinks.map((link) => ({
        link: link.link,
        url: scoped(link.scope, `/c/${link.token}/`),
        scope: link.scope,
        for: link.for,
        created: iso(link.created),
        expires: iso(link.expires),
        state: link.state,
        started: iso(link.started),
        ended: iso(link.ended),
      })),
    };
  }

  /** For pots status. */
  status(): PageServerStatus {
    let via: Via | undefined;
    let address: string | undefined;
    let problem = this.#problem;
    try {
      const publicUrl = readSettings(this.#options.settingsFile).publicUrl;
      via = publicUrl ? "public-url" : "quick-tunnel";
      address = publicUrl ?? this.#tunnel?.address;
    } catch (error) {
      problem ??= error instanceof Error ? error.message : String(error);
    }
    return {
      ...(this.#port === undefined ? {} : { port: this.#port }),
      listening: this.#server !== undefined,
      ...(problem ? { problem } : {}),
      ...(via ? { via } : {}),
      ...(address ? { address } : {}),
      ...(this.#tunnel ? { tunnel: this.#tunnel.status() } : {}),
    };
  }
}

/** One line for pots status. */
export function describePageServer(status: PageServerStatus | undefined, keptPort: number | undefined): string {
  if (!status) return `pages: not running${keptPort === undefined ? "" : ` (port ${keptPort})`}`;
  if (!status.listening) return `pages: not served: ${status.problem ?? "starting"}`;
  const port = `port ${status.port}`;
  if (status.problem) return `pages: ${port}; ${status.problem}`;
  if (status.address) return `pages: ${port}, ${status.address} (${status.via})`;
  const tunnel = status.tunnel?.error ? `; ${status.tunnel.error}` : "";
  return `pages: ${port}, no public address yet (quick-tunnel: it starts at the first pots page link${tunnel})`;
}
