import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepPiProxy } from "../src/agent/models.ts";
import { noConnection, pastProxy, proxyOf, shownProxy, tidyProxy, usable } from "../src/core/proxy.ts";

const { EnvHttpProxyAgent } = createRequire(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))("undici") as { EnvHttpProxyAgent: new (options: { httpsProxy?: string | undefined }) => unknown };

describe("the proxy of a shell", () => {
  it.each([
    ["none", { PATH: "/bin", https_proxy: " ", no_proxy: "localhost" }, undefined],
    ["as Clash gives it", { https_proxy: "http://127.0.0.1:7890", http_proxy: "http://127.0.0.1:7891", all_proxy: "socks5://127.0.0.1:7890" }, "http://127.0.0.1:7890"],
    ["in capitals", { HTTPS_PROXY: "http://proxy.corp:8080" }, "http://proxy.corp:8080"],
    ["in both, as curl and undici choose", { HTTPS_PROXY: "http://127.0.0.1:1080", https_proxy: "http://127.0.0.1:7890" }, "http://127.0.0.1:7890"],
    ["for http only, which undici takes for https too", { http_proxy: "http://127.0.0.1:7890" }, "http://127.0.0.1:7890"],
    ["without a scheme, as curl takes it", { https_proxy: "127.0.0.1:7890" }, "http://127.0.0.1:7890"],
  ])("is read: %s", (_, shell, proxy) => {
    expect(proxyOf(shell)).toBe(proxy);
  });

  it.each([
    ["http://127.0.0.1:7890", true],
    ["https://mia:p%40ss@proxy.corp:8443/", true],
    ["http://proxy.corp:80/proxy.pac", true],
    ["socks5://127.0.0.1:1080", false],
    ["socks5h://127.0.0.1:1080", false],
    ["http://127.0.0.1:port", false],
    ["http://mia:70%off@proxy.corp:8080", false],
  ])("is kept only as an address that pi's HTTP client starts with: %s", (https_proxy, expected) => {
    const proxy = proxyOf({ https_proxy })!;
    expect(usable(proxy)).toBe(expected);
    const start = () => new EnvHttpProxyAgent({ httpsProxy: proxy });
    if (expected) expect(start).not.toThrow();
  });

  it("is shown without its password", () => {
    expect(shownProxy({ https_proxy: "mia:p%40ss@proxy.corp:8080" })).toBe("http://proxy.corp:8080");
  });

  it("goes with the hosts that NO_PROXY keeps from it, other than this computer", () => {
    expect(pastProxy({ no_proxy: "localhost, 127.0.0.1,127.0.0.0/8 ::1,[::1]:80" })).toEqual([]);
    expect(pastProxy({ NO_PROXY: "localhost,.corp,192.168.0.0/16" })).toEqual([".corp", "192.168.0.0/16"]);
  });

  it.each([
    [undefined, "localhost,127.0.0.1,::1"],
    [".corp, localhost", ".corp,localhost,127.0.0.1,::1"],
    ["*", "*"],
  ])("does not get what goes to this computer itself, with NO_PROXY %s", (NO_PROXY, direct) => {
    const env = { HTTPS_PROXY: "proxy.corp:8080", ...(NO_PROXY ? { NO_PROXY } : {}) };
    tidyProxy(env);
    expect(env).toEqual({ https_proxy: "http://proxy.corp:8080", HTTPS_PROXY: "http://proxy.corp:8080", no_proxy: direct, NO_PROXY: direct });
  });

  it("leaves an environment without one as it is", () => {
    const env = { PATH: "/bin", NO_PROXY: ".corp" };
    tidyProxy(env);
    expect(env).toEqual({ PATH: "/bin", NO_PROXY: ".corp" });
  });
});

describe("pi's setting httpProxy", () => {
  let agent: string;
  beforeEach(() => {
    agent = join(mkdtempSync(join(tmpdir(), "pots-proxy-")), "agent");
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(join(agent, ".."), { recursive: true, force: true });
  });
  const file = () => join(agent, "settings.json");
  const mode = () => statSync(file()).mode & 0o777;

  it("is written where there was no file, and once", async () => {
    expect(await keepPiProxy("http://127.0.0.1:7890")).toEqual({ file: file(), outcome: "kept" });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ httpProxy: "http://127.0.0.1:7890" });
    expect(await keepPiProxy("http://127.0.0.1:7890")).toBeUndefined();
    expect(SettingsManager.create(agent).getGlobalSettings().httpProxy).toBe("http://127.0.0.1:7890");
  });

  it("takes the place of the one before, and leaves the person's other settings and what pi saves meanwhile", async () => {
    mkdirSync(agent);
    writeFileSync(file(), `\uFEFF${JSON.stringify({ theme: "light", httpProxy: "http://127.0.0.1:1080" })}`);
    const pi = SettingsManager.create(agent);
    expect(await keepPiProxy("http://127.0.0.1:7890")).toEqual({ file: file(), outcome: "kept" });
    pi.setTheme("dark");
    await pi.flush();
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ theme: "dark", httpProxy: "http://127.0.0.1:7890" });
  });

  it.skipIf(process.platform === "win32")("makes the file its owner's alone when the address has a password, also after pi writes it", async () => {
    mkdirSync(agent);
    writeFileSync(file(), "{}", { mode: 0o644 });
    await keepPiProxy("http://127.0.0.1:7890");
    expect(mode()).toBe(0o644);
    await keepPiProxy("http://mia:secret@proxy.corp:8080");
    expect(mode()).toBe(0o600);
    const pi = SettingsManager.create(agent);
    pi.setTheme("dark");
    await pi.flush();
    expect(mode()).toBe(0o600);
    rmSync(file());
    await keepPiProxy("http://mia:secret@proxy.corp:8080");
    expect(mode()).toBe(0o600);
  });

  it.each(["{ theme: dark }", "null", "[]"])("leaves pi settings that are not a JSON object as they are: %s", async (settings) => {
    mkdirSync(agent);
    writeFileSync(file(), settings);
    expect(await keepPiProxy("http://127.0.0.1:7890")).toEqual({ file: file(), outcome: "invalid-json" });
    expect(readFileSync(file(), "utf8")).toBe(settings);
  });
});

describe("a provider that this computer cannot connect to", () => {
  it.each([
    ["fetch failed", undefined, true],
    ["Connection error.: connect ECONNREFUSED 127.0.0.1:7890", "https://api.anthropic.com", true],
    ["Token exchange request failed. url=https://platform.claude.com/v1/oauth/token; details=TypeError: fetch failed; code=ENOTFOUND", undefined, true],
    ["403 Country, region, or territory not supported", "https://api.openai.com/v1", false],
    ["Connection error.: connect ECONNREFUSED 127.0.0.1:11434", "http://localhost:11434/v1", false],
    ["Connection error.: connect ECONNREFUSED 192.168.1.5:11434", "http://192.168.1.5:11434/v1", false],
  ])("is told from another failure: %s", (error, url, expected) => {
    expect(noConnection(error, url)).toBe(expected);
  });
});
