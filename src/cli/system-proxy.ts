import { execFileSync } from "node:child_process";
import { proxyOf, usable } from "../core/proxy.ts";

const read = (command: string, ...args: string[]): string => {
  try {
    return execFileSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};

/** One address for everything, or one for each protocol: https://learn.microsoft.com/en-us/windows/win32/wininet/setting-and-retrieving-internet-options */
function windowsProxy(query: string): string | undefined {
  const value = (name: string) => new RegExp(`^ +${name} +REG_\\w+ +(.*?)[ \\r]*$`, "im").exec(query)?.[1];
  if (Number(value("ProxyEnable")) !== 1) return undefined;
  const server = value("ProxyServer") ?? "";
  if (!server.includes("=")) return server;
  const of = Object.fromEntries(server.split(";").map((part) => part.trim().split("=", 2)));
  return of.https ?? of.http;
}

function macProxy(shown: string): string | undefined {
  const value = (name: string) => new RegExp(`^ *${name} : (.+?) *$`, "m").exec(shown)?.[1];
  const kind = ["HTTPS", "HTTP"].find((each) => value(`${each}Enable`) === "1" && value(`${each}Proxy`));
  return kind && `${value(`${kind}Proxy`)}:${value(`${kind}Port`) ?? 80}`;
}

export function systemProxy(platform: NodeJS.Platform = process.platform, run = read): string | undefined {
  const found =
    platform === "win32"
      ? windowsProxy(run("reg.exe", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"))
      : platform === "darwin"
        ? macProxy(run("scutil", "--proxy"))
        : undefined;
  const proxy = proxyOf({ https_proxy: found });
  return proxy && usable(proxy) ? proxy : undefined;
}
