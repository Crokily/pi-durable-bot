import { createServer, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import type { ChannelHttp, ChannelRequest, ChannelResponse } from "../core/channel.ts";
import type { Print } from "../gateway/config.ts";
import { StoppedChats } from "./chat.ts";
import { StoppedLinks } from "./stopped.ts";
import type { DesktopGeometry } from "./displays.ts";
import { type Download, ensureCloudflared } from "./cloudflared.ts";
import { readSettings, writeSetting } from "./settings.ts";
import { PageRequests } from "./server.ts";
import { listBots, nameOf } from "../bot/new-bot.ts";
import type { Language } from "../core/language.ts";
import { SETUP_OWNER, type SetupLinks, setupPaths } from "./setup.ts";
import { type BotPages, PAGE_DAYS } from "./store.ts";
import type { Scope } from "./links.ts";
import { QuickTunnel, StillDownloading, stopLeftoverTunnel, type TunnelOptions } from "./tunnel.ts";

const KIT_DIR = fileURLToPath(new URL("../../kit/", import.meta.url));
const RETRY_MS = 30_000;
const DAY_MS = 86_400_000;

export type Via = "public-url" | "quick-tunnel" | "local" | "lan";

interface Address {
  readonly base?: string;
  readonly via: Via;
  readonly unconfirmed?: true;
}

export const lanTimes = { checkMs: 60_000 };

/** https://www.rfc-editor.org/rfc/rfc1918 https://www.rfc-editor.org/rfc/rfc3927 https://www.rfc-editor.org/rfc/rfc4193 */
export function privateAddress(ip: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip);
}

export function lanAddress(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | undefined {
  const addresses = Object.values(interfaces)
    .flat()
    .filter((each): each is NonNullable<typeof each> => each !== undefined && !each.internal)
    .map((each) => each.address)
    .filter(privateAddress);
  return addresses.find((ip) => ip.includes(".")) ?? addresses[0];
}

const urlHost = (ip: string) => (ip.includes(":") ? `[${ip}]` : ip);

export class NoAddress extends Error {
  readonly controlCode = "address";
}

export const QUICK_TUNNEL_STARTING = "Starting a Cloudflare Quick Tunnel for the link: this takes up to a minute. The first time, Pots also downloads the program for it (20 to 55 MB).";

export const QUICK_TUNNEL_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see the page's content, and Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_SECRET_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see what is typed on the page, and Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_LOGIN_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, and Cloudflare can see what the page shows and what is typed on it. A device code is safe there. A copy code or a pasted address is not: Cloudflare sees it and the sign-in link, which can be enough to finish the sign-in (Anthropic's sign-in link holds its PKCE verifier). An API key typed on the page is seen as on the password page. Cloudflare says Quick Tunnels are for testing and development.";
export const QUICK_TUNNEL_DESKTOP_NOTE =
  "This link goes through a Cloudflare Quick Tunnel: its address changes when Pots restarts, Cloudflare can see your screen and every key typed on the page, and Cloudflare says Quick Tunnels are for testing and development.";

export const UNCONFIRMED_NOTE = "This link may need a minute or two before it opens: if it does not open, wait a little and open it again.";

const tunnelNote = ({ via, unconfirmed }: Address, note: string) => (via === "quick-tunnel" ? { note: unconfirmed ? `${UNCONFIRMED_NOTE} ${note}` : note } : {});

export interface PageHostOptions {
  readonly home: string;
  readonly settingsFile: string;
  readonly binDir: string;
  readonly print: Print;
  readonly kitDir?: string;
  readonly cloudflared?: TunnelOptions["program"];
  readonly tunnel?: Pick<TunnelOptions, "backoff" | "downloadWaitMs" | "startTimeoutMs" | "ready">;
  readonly botsDir?: string;
  readonly secretsDir?: string;
  readonly lanAddress?: () => string | undefined;
}

export interface PageServerStatus {
  port?: number;
  listening: boolean;
  problem?: string;
  via?: Via;
  address?: string;
  tunnel?: ReturnType<QuickTunnel["status"]>;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export class PageHost {
  readonly #options: PageHostOptions;
  readonly #bots = new Map<string, BotPages>();
  readonly #channels = new Map<string, (request: ChannelRequest) => Promise<ChannelResponse>>();
  readonly #requests: PageRequests;
  #server: Server | undefined;
  #port: number | undefined;
  #problem: string | undefined;
  #retry: ReturnType<typeof setInterval> | undefined;
  #tunnel: QuickTunnel | undefined;
  #setup: SetupLinks | undefined;
  readonly #lan = new Map<string, Server>();
  #lanOpening: Promise<string> | undefined;
  #lanCheck: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(options: PageHostOptions) {
    this.#options = options;
    const links = options.botsDir ? new StoppedLinks({ botsDir: options.botsDir, setupDb: setupPaths(options.home).db, running: (id) => this.#bots.has(id) }) : undefined;
    const chats = links && new StoppedChats({ links, secretsDir: options.secretsDir ?? options.home });
    this.#requests = new PageRequests({
      stoppedLinks: () => links,
      stoppedChats: () => chats,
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

  async start(): Promise<void> {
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

  #publicHosts(): string[] {
    const hosts: string[] = [];
    try {
      const publicUrl = readSettings(this.#options.settingsFile).publicUrl;
      if (publicUrl) hosts.push(new URL(publicUrl).host);
    } catch {
    }
    if (this.#tunnel?.address) hosts.push(new URL(this.#tunnel.address).host);
    return hosts;
  }

  #publicOrigins(): string[] {
    const origins: string[] = [];
    try {
      const publicUrl = readSettings(this.#options.settingsFile).publicUrl;
      if (publicUrl) origins.push(new URL(publicUrl).origin);
    } catch {
    }
    if (this.#tunnel?.address) origins.push(new URL(this.#tunnel.address).origin);
    return origins;
  }

  async #address(start: boolean): Promise<Address> {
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
    if (this.#stopped) throw new Error("the page server is stopping");
    this.#tunnel ??= new QuickTunnel({
      target: `http://127.0.0.1:${this.#port}`,
      home: this.#options.home,
      program: this.#options.cloudflared ?? (async (get) => [await ensureCloudflared(this.#options.binDir, { print: this.#options.print, ...get })]),
      print: this.#options.print,
      ...this.#options.tunnel,
    });
    const tunnel = this.#tunnel;
    return { base: await tunnel.ensure(), via: "quick-tunnel", ...(tunnel.unconfirmed ? { unconfirmed: true } : {}) };
  }

  async #base(input: { local: boolean; lan?: boolean }): Promise<Address> {
    if (input.local) return { base: `http://127.0.0.1:${this.#port}`, via: "local" };
    if (input.lan) return { base: `http://${urlHost(await this.#openLan())}:${this.#port}`, via: "lan" };
    try {
      return await this.#address(true);
    } catch (error) {
      if (error instanceof StillDownloading) throw error;
      throw new NoAddress(error instanceof Error ? error.message : String(error));
    }
  }

  #openLan(): Promise<string> {
    const ip = this.#lanAddress();
    if (ip && this.#lan.has(ip)) return Promise.resolve(ip);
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
    this.#lan.set(ip, server);
    this.#options.print("page server listens on the local network", { ip, port: this.#port });
    return ip;
  }

  async #syncLan(): Promise<void> {
    const live = (await this.#setup?.lanLive().catch(() => true)) || (await Promise.all([...this.#bots.values()].map((bot) => bot.chat.lanLive().catch(() => true)))).some(Boolean);
    if (live && !this.#lan.size && this.#server && !this.#stopped) {
      await this.#openLan().catch((error: unknown) => this.#options.print("page server cannot listen on the local network", { error: error instanceof Error ? error.message : String(error) }));
    } else if (!live && this.#lan.size) await this.#closeLan();
  }

  async #closeLan(): Promise<void> {
    const servers = [...this.#lan.values()];
    if (!servers.length) return;
    this.#lan.clear();
    for (const server of servers) server.closeAllConnections();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    this.#options.print("page server stopped listening on the local network");
  }

  addresses(): { via: "public-url" | "quick-tunnel"; address?: string; lan?: string; download?: Download } {
    const settings = readSettings(this.#options.settingsFile);
    const lan = this.#lanAddress();
    const tail = lan ? { lan } : {};
    if (settings.publicUrl) return { via: "public-url", address: settings.publicUrl, ...tail };
    return { via: "quick-tunnel", ...(this.#tunnel?.address ? { address: this.#tunnel.address } : {}), ...(this.#tunnel?.download ? { download: this.#tunnel.download } : {}), ...tail };
  }

  #lanAddress(): string | undefined {
    return (this.#options.lanAddress ?? lanAddress)();
  }

  #ready(): void {
    if (this.#port === undefined) throw new Error(`the page server is not running: ${this.#problem ?? "it is starting"}`);
  }

  async link(bot: BotPages, page: string, person?: string): Promise<{ link: string; url: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.createLink(page, person);
    let address: Address;
    try {
      address = await this.#address(true);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return { link: made.id, url: `${address.base}/p/${made.token}/`, via: address.via, ...tunnelNote(address, QUICK_TUNNEL_NOTE) };
  }

  async secret(
    bot: BotPages,
    input: { file: string; keys: readonly string[]; text?: string; person?: string },
  ): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.createSecretLink(input);
    let address: Address;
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
      ...tunnelNote(address, QUICK_TUNNEL_SECRET_NOTE),
    };
  }

  async desktop(
    bot: BotPages,
    input: { text: string; input?: string; area?: string; minutes?: number; person?: string },
  ): Promise<DesktopGeometry & { link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.desktop.create(input);
    let address: Address;
    try {
      address = await this.#address(true);
    } catch (error) {
      await bot.revoke(made.id);
      throw error;
    }
    return {
      link: made.id,
      url: `${address.base}/d/${made.token}/`,
      desktop: made.desktop,
      displays: made.displays,
      expires: new Date(made.expiresAt).toISOString(),
      via: address.via,
      ...tunnelNote(address, QUICK_TUNNEL_DESKTOP_NOTE),
    };
  }

  async login(bot: BotPages, input: { provider?: string; text?: string; person?: string }): Promise<{ link: string; url: string; expires: string; via: Via; note?: string }> {
    this.#ready();
    const made = await bot.login.create(input);
    let address: Address;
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
      ...tunnelNote(address, QUICK_TUNNEL_LOGIN_NOTE),
    };
  }

  async setupLink(input: { local: boolean; lan?: boolean; language: Language; person: string }): Promise<{ link: string; url: string; expires: string; via: Via; unconfirmed?: true }> {
    this.#ready();
    const setup = this.#setup;
    if (!setup) throw new Error("this gateway has no setup links");
    const made = await setup.create(input);
    let address: Address;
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
      ...(address.unconfirmed ? { unconfirmed: true } : {}),
    };
  }

  async chat(bot: BotPages, input: { local: boolean; lan?: boolean; person?: string }): Promise<{ link: string; url: string; expires: string; via: Via; unconfirmed?: true }> {
    this.#ready();
    const made = await bot.chat.create({ local: input.local, lan: input.lan === true, ...(input.person ? { person: input.person } : {}) });
    let address: Address;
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
      ...(address.unconfirmed ? { unconfirmed: true } : {}),
    };
  }

  async setupState(link: string): Promise<unknown> {
    const found = await this.#setup?.status(link);
    if (!found) throw new Error(`there is no setup link ${JSON.stringify(link)}`);
    return found;
  }

  async unlink(bot: BotPages, link: string): Promise<string> {
    const token = /\/(?:p|s|d|g|c)\/([A-Za-z0-9_-]{16,128})(?:\/|$)/.exec(link)?.[1];
    const revoked = await bot.revoke(token ?? link.trim());
    if (!revoked) throw new Error(`there is no link ${JSON.stringify(link)} of this bot (pots page list shows them)`);
    return `Unlinked ${revoked}.`;
  }

  async list(bot: BotPages): Promise<unknown> {
    const listing = await bot.list();
    let address: Address = { via: "quick-tunnel" };
    let problem: string | undefined;
    try {
      address = await this.#address(false);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    const url = (path: string) => (address.base ? `${address.base}${path}` : null);
    const lans = [...this.#lan.keys()];
    const lan = lans.find((ip) => ip === this.#lanAddress()) ?? lans.at(-1);
    const scoped = (scope: Scope, path: string) =>
      scope === "local" ? (this.#port === undefined ? null : `http://127.0.0.1:${this.#port}${path}`) : scope === "lan" ? (lan ? `http://${urlHost(lan)}:${this.#port}${path}` : null) : url(path);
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

export function describePageServer(status: PageServerStatus | undefined, keptPort: number | undefined): string {
  if (!status) return `pages: not running${keptPort === undefined ? "" : ` (port ${keptPort})`}`;
  if (!status.listening) return `pages: not served: ${status.problem ?? "starting"}`;
  const port = `port ${status.port}`;
  if (status.problem) return `pages: ${port}; ${status.problem}`;
  if (status.address) return `pages: ${port}, ${status.address} (${status.via})`;
  const tunnel = status.tunnel?.error ? `; ${status.tunnel.error}` : "";
  return `pages: ${port}, no public address yet (quick-tunnel: it starts at the first pots page link${tunnel})`;
}
