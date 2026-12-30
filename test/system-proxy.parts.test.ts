import { describe, expect, it } from "vitest";
import { systemProxy } from "../src/cli/system-proxy.ts";

const reg = (...lines: string[]) => `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    User Agent    REG_SZ    Mozilla/4.0\r\n${lines.map((line) => `    ${line}\r\n`).join("")}\r\n`;
const enabled = "ProxyEnable    REG_DWORD    0x1";
const scutil = (...lines: string[]) => `<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n  }\n${lines.map((line) => `  ${line}\n`).join("")}}\n`;
const mac = (kind: string, on: number, port = 7897) => [`${kind}Enable : ${on}`, `${kind}Port : ${port}`, `${kind}Proxy : 127.0.0.1`];

describe("the proxy of the system's settings", () => {
  it.each([
    ["one address, as Clash sets it", [enabled, "ProxyServer    REG_SZ    127.0.0.1:7890"], "http://127.0.0.1:7890"],
    ["switched off", ["ProxyEnable    REG_DWORD    0x0", "ProxyServer    REG_SZ    127.0.0.1:7890"], undefined],
    ["one for each protocol", [enabled, "ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7890;socks=127.0.0.1:7892"], "http://127.0.0.1:7891"],
    ["with a scheme", [enabled, "ProxyServer    REG_SZ    http://127.0.0.1:7897"], "http://127.0.0.1:7897"],
    ["only SOCKS", [enabled, "ProxyServer    REG_SZ    socks=127.0.0.1:7892"], undefined],
    ["on, with no address", [enabled, "ProxyServer    REG_SZ    ", "WarnonZoneCrossing    REG_DWORD    0x0"], undefined],
    ["only a script", [enabled, "AutoConfigURL    REG_SZ    http://127.0.0.1:7890/proxy.pac"], undefined],
  ])("is read on Windows: %s", (_, lines, proxy) => {
    expect(systemProxy("win32", () => reg(...lines))).toBe(proxy);
  });

  it.each([
    ["for both, as Clash sets it", [...mac("HTTP", 1), ...mac("HTTPS", 1), "ProxyAutoConfigEnable : 0", ...mac("SOCKS", 1)], "http://127.0.0.1:7897"],
    ["for HTTP only", [...mac("HTTP", 1, 8080), ...mac("HTTPS", 0)], "http://127.0.0.1:8080"],
    ["switched off", ["FTPPassive : 1"], undefined],
    ["only SOCKS", mac("SOCKS", 1), undefined],
  ])("is read on macOS: %s", (_, lines, proxy) => {
    expect(systemProxy("darwin", () => scutil(...lines))).toBe(proxy);
  });

  it("is none on Linux, and where the system does not answer", () => {
    expect(systemProxy("linux", () => scutil(...mac("HTTPS", 1)))).toBeUndefined();
    expect(systemProxy("win32", () => "")).toBeUndefined();
  });
});
