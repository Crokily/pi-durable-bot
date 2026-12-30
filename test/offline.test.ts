import dns from "node:dns";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { loadChannel } from "../src/channels/load.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, SETTINGS } from "./support/core.ts";
import { fastClock } from "./support/fast-clock.ts";

interface Offline {
  readonly secrets?: Record<string, string>;
  readonly config?: Record<string, unknown>;
  readonly says?: string;
  readonly retriesItself?: true;
}

const HOW: Record<string, Offline> = {
  discord: { secrets: { DISCORD_BOT_TOKEN: "MTA.a.b" }, says: "getaddrinfo EAI_AGAIN discord.com" },
  email: {
    secrets: { EMAIL_PASSWORD: "x" },
    config: { address: "a@example.org", imap: { host: "imap.example.org" }, smtp: { host: "smtp.example.org" } },
    says: "email: SMTP smtp.example.org: getaddrinfo EAI_AGAIN smtp.example.org",
  },
  feishu: { secrets: { FEISHU_APP_ID: "cli_0123456789abcdef", FEISHU_APP_SECRET: "x" }, says: "Feishu tenant_access_token: Error: getaddrinfo EAI_AGAIN open.feishu.cn" },
  imessage: { secrets: { PHOTON_API_KEY: "x" }, config: { photon: { project: "pho_prj_1" } }, says: "Photon did not answer: Error: getaddrinfo EAI_AGAIN api.photon.codes" },
  meeting: {},
  slack: { secrets: { SLACK_APP_TOKEN: "xapp-1-A-1-a", SLACK_BOT_TOKEN: "xoxb-1-1-a" }, says: "A request error occurred: getaddrinfo EAI_AGAIN slack.com" },
  teams: { secrets: { CLIENT_ID: "1", CLIENT_SECRET: "x", TENANT_ID: "2" }, says: "Teams did not answer: network_error: Network request failed: fetch failed" },
  telegram: { secrets: { TELEGRAM_BOT_TOKEN: "1:a" }, says: "Telegram did not answer getMe: Error: getaddrinfo EAI_AGAIN api.telegram.org" },
  terminal: {},
  test: {},
  wechat: {
    secrets: { WECHAT_TOKEN: "x", WECHAT_BOT_ID: "b", WECHAT_USER_ID: "u", WECHAT_BASE_URL: "https://ilinkai.weixin.qq.com" },
    says: "WeChat did not answer getupdates: Error: getaddrinfo EAI_AGAIN ilinkai.weixin.qq.com",
    retriesItself: true,
  },
  whatsapp: {
    secrets: { WHATSAPP_ACCESS_TOKEN: "a", WHATSAPP_APP_SECRET: "b", WHATSAPP_PHONE_NUMBER_ID: "1", WHATSAPP_VERIFY_TOKEN: "c" },
    says: "WhatsApp did not answer: Error: getaddrinfo EAI_AGAIN graph.facebook.com",
  },
};

const channels = readdirSync(new URL("../src/channels", import.meta.url), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [entry.name] : []));

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type Names = "are not found" | "get no answer";

function takeTheInternetAway(names: Names): void {
  const tell = (done: (error: Error) => void, error: Error) => void (names === "are not found" && setImmediate(done, error));
  const away = (syscall: string, host: string) => Object.assign(new Error(`${syscall} EAI_AGAIN ${host}`), { code: "EAI_AGAIN", errno: -3001, syscall, hostname: host });
  vi.spyOn(dns, "lookup").mockImplementation(((host: string, _options: unknown, done: (error: Error) => void) => tell(done, away("getaddrinfo", host))) as typeof dns.lookup);
  for (const query of ["resolve4", "resolve6"] as const) {
    vi.spyOn(dns.Resolver.prototype, query).mockImplementation(((host: string, done: (error: Error) => void) => tell(done, away("query", host))) as never);
  }
  cleanup.push(() => void vi.restoreAllMocks());
}

describe("while the internet is away", () => {
  const cases: [type: string, names: Names, says?: string][] = [
    ...channels.map((type): [string, Names] => [type, "are not found"]),
    ["email", "get no answer", "email: SMTP smtp.example.org: DNS lookup for smtp.example.org timed out"],
  ];
  it.each(cases)("%s says so when names %s, and Pots tries it again at least each minute", async (type, names, says = HOW[type]?.says) => {
    const how = HOW[type];
    if (!how) throw new Error(`HOW needs the channel ${type}: a config it starts with, and what it says while the internet is away`);
    takeTheInternetAway(names);
    const dir = mkdtempSync(join(tmpdir(), "pots-offline-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const secrets = join(dir, `${type}.env`);
    writeFileSync(secrets, Object.entries(how.secrets ?? {}).map(([key, value]) => `${key}=${value}\n`).join(""));

    const waits: unknown[] = [];
    const sql = await openDatabase(join(dir, "bot.sqlite"));
    const print = (message: string, data?: Record<string, unknown>) => void (message === "channel starts again" && waits.push(data!.inSeconds));
    const gateway = await Gateway.open(sql, { bot: "coworker", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "timer" }), filesDir: FILES_DIR, print });
    const channel = await loadChannel(
      { id: type, type, ...how.config, ...(type === "test" ? { dir } : {}), ...(how.secrets ? { secrets } : {}) },
      { botDir: dir, botName: "Pots", http: { serve: () => ({ path: "/hook", close: () => {} }), publicUrl: () => undefined }, log: () => {} },
    );
    const clock = fastClock();
    cleanup.push(async () => {
      let stopped = false;
      void gateway.stop().then(() => (stopped = true));
      await clock.until(() => stopped, 5, "the gateway's stop");
      clock.end();
      await sql.close();
    });

    void gateway.start({ name: "Coworker", isWorkingOn: () => false, deliver: async () => ({ submission: "s" }), responsibilities: async () => "" }, [channel]);
    const down = () => gateway.downChannels[0];
    if (says === undefined) return await clock.until(() => gateway.channels.length === 1 && !down(), 1, "the connection");
    await clock.until(() => down()?.reason !== undefined && (how.retriesItself || waits.length >= 6), 10, "the tries");
    expect(down()!.reason).toBe(says);
    if (!how.retriesItself) expect(waits.slice(0, 6)).toEqual([5, 10, 20, 40, 60, 60]);
  });
});
