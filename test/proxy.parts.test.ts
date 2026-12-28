import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { noConnection, proxyOf, shownProxy, usable, useProxy } from "../src/core/proxy.ts";

const { EnvHttpProxyAgent } = createRequire(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))("undici") as { EnvHttpProxyAgent: new (options: { httpsProxy?: string | undefined }) => unknown };

describe("the proxy of a shell", () => {
  it.each([
    ["none", { PATH: "/bin", https_proxy: " ", no_proxy: "localhost" }, undefined],
    ["as Clash gives it", { https_proxy: "http://127.0.0.1:7890", http_proxy: "http://127.0.0.1:7890", all_proxy: "socks5://127.0.0.1:7890" }, { https_proxy: "http://127.0.0.1:7890", http_proxy: "http://127.0.0.1:7890" }],
    ["in capitals, with what goes past it", { HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: ".corp" }, { https_proxy: "http://proxy.corp:8080", no_proxy: ".corp" }],
    ["in both, as curl and undici choose", { HTTPS_PROXY: "http://127.0.0.1:1080", https_proxy: "http://127.0.0.1:7890" }, { https_proxy: "http://127.0.0.1:7890" }],
    ["without a scheme, as curl takes it", { https_proxy: "127.0.0.1:7890" }, { https_proxy: "http://127.0.0.1:7890" }],
  ])("is read: %s", (_, shell, proxy) => {
    expect(proxyOf(shell)).toEqual(proxy);
  });

  it.each([
    ["http://127.0.0.1:7890", true],
    ["https://mia:p%40ss@proxy.corp:8443/", true],
    ["http://proxy.corp:80/proxy.pac", true],
    ["socks5://127.0.0.1:1080", false],
    ["socks5h://127.0.0.1:1080", false],
    ["http://127.0.0.1:port", false],
    ["none", true],
  ])("is kept only as an address that pi's HTTP client starts with: %s", (https_proxy, expected) => {
    const proxy = proxyOf({ https_proxy })!;
    expect(usable(proxy)).toBe(expected);
    if (expected) expect(() => new EnvHttpProxyAgent({ httpsProxy: proxy.https_proxy })).not.toThrow();
  });

  it("is shown as the one in use, without its password", () => {
    expect(shownProxy({ http_proxy: "http://10.0.0.1:1", HTTPS_PROXY: "http://10.0.0.1:2", https_proxy: "mia:p%40ss@proxy.corp:8080" })).toBe("http://proxy.corp:8080");
  });

  it.each([
    [undefined, "localhost,127.0.0.1,::1"],
    [".corp, localhost", ".corp,localhost,127.0.0.1,::1"],
    ["*", "*"],
  ])("does not get what goes to this computer itself, with no_proxy %s", (no_proxy, direct) => {
    const env = {};
    useProxy(env, { https_proxy: "http://proxy.corp:8080", ...(no_proxy ? { no_proxy } : {}) });
    expect(env).toMatchObject({ https_proxy: "http://proxy.corp:8080", HTTPS_PROXY: "http://proxy.corp:8080", no_proxy: direct, NO_PROXY: direct });
  });

  it("takes the place of the one that was there", () => {
    const env = { HTTPS_PROXY: "http://127.0.0.1:1080", http_proxy: "http://127.0.0.1:1080" };
    useProxy(env, { https_proxy: "http://127.0.0.1:7890" });
    expect(proxyOf(env)).toMatchObject({ https_proxy: "http://127.0.0.1:7890" });
    expect(JSON.stringify(env)).not.toContain("1080");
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
