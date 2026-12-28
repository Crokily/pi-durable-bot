import { describe, expect, it } from "vitest";
import { applyProxy, noConnection, proxyVariables, shownProxy } from "../src/core/proxy.ts";

describe("the proxy of a shell", () => {
  it.each([
    ["none", { PATH: "/bin", https_proxy: " ", no_proxy: "localhost" }, undefined],
    ["as Clash gives it", { https_proxy: "http://127.0.0.1:7890", http_proxy: "http://127.0.0.1:7890", all_proxy: "socks5://127.0.0.1:7890" }, { https_proxy: "http://127.0.0.1:7890", http_proxy: "http://127.0.0.1:7890" }],
    ["with what goes past it", { HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: ".corp" }, { HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: ".corp" }],
    ["without a scheme, as curl takes it", { https_proxy: "127.0.0.1:7890" }, { https_proxy: "http://127.0.0.1:7890" }],
    ["over SOCKS5 with the names left to it", { https_proxy: "socks5h://127.0.0.1:1080" }, { https_proxy: "socks5://127.0.0.1:1080" }],
  ])("is read: %s", (_, env, variables) => {
    expect(proxyVariables(env)).toEqual(variables);
  });

  it("is refused with its name and an example, and without its password, when nothing can use it", () => {
    expect(() => proxyVariables({ https_proxy: "ftp://mia:secret@127.0.0.1:21" })).toThrow('https_proxy is "ftp://127.0.0.1:21", which is not the address of a proxy that Pots can use, such as http://127.0.0.1:7890');
  });

  it("is shown without its password", () => {
    expect(shownProxy({ http_proxy: "http://10.0.0.1:1", HTTPS_PROXY: "http://mia:p%40ss@proxy.corp:8080" })).toBe("http://proxy.corp:8080");
  });

  it.each([
    [undefined, "localhost,127.0.0.1,::1"],
    [".corp, localhost", ".corp,localhost,127.0.0.1,::1"],
    ["*", "*"],
  ])("does not get what goes to this computer itself, with NO_PROXY %s", (NO_PROXY, no_proxy) => {
    const env = { https_proxy: "http://proxy.corp:8080", ...(NO_PROXY ? { NO_PROXY } : {}) };
    applyProxy(env);
    expect(env).toMatchObject({ https_proxy: "http://proxy.corp:8080", no_proxy });
  });

  it("leaves a shell without one as it is", () => {
    const env = { PATH: "/bin" };
    applyProxy(env);
    expect(env).toEqual({ PATH: "/bin" });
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
