const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const EXAMPLE = "http://127.0.0.1:7890";

type Variables = Readonly<Record<string, string | undefined>>;

const valueOf = (env: Variables, name: string) => (env[name] ?? env[name.toUpperCase()])?.trim() || undefined;

/** curl reads an address with no scheme as http:// and ignores a path after it, which undici refuses: https://curl.se/docs/manpage.html#-x */
const address = (text: string) => (/^[a-z][\w+.-]*:\/\//i.test(text) ? text : `http://${text}`).replace(/^(https?:\/\/[^/?#]+).*$/i, "$1");

export function proxyOf(env: Variables): string | undefined {
  const found = valueOf(env, "https_proxy") ?? valueOf(env, "http_proxy");
  return found && address(found);
}

const noProxy = (env: Variables) => (valueOf(env, "no_proxy") ?? "").split(/[,\s]+/).filter(Boolean);

export const pastProxy = (env: Variables): string[] => noProxy(env).filter((host) => !/^(?:localhost|127\.[\d.]+|\[?::1\]?)(?:[/:]\d+)?$/i.test(host));

/** undici decodes the user name and the password: https://github.com/nodejs/undici/blob/v8.12.4/lib/dispatcher/proxy-agent.js#L142 */
export function usable(proxy: string): boolean {
  try {
    const { protocol, username, password } = new URL(proxy);
    decodeURIComponent(username + password);
    return /^https?:$/.test(protocol);
  } catch {
    return false;
  }
}

const LOGIN = /^([a-z][\w+.-]*:\/\/)[^/]*@/i;
export const hasLogin = (proxy: string): boolean => LOGIN.test(proxy);
export const withoutLogin = (proxy: string): string => proxy.replace(LOGIN, "$1");

export function shownProxy(env: Variables = process.env): string | undefined {
  const proxy = proxyOf(env);
  return proxy && withoutLogin(proxy);
}

/** Windows keeps the spelling a variable got first, and curl in Git Bash reads http_proxy only in small letters: https://curl.se/libcurl/c/libcurl-env.html */
export function tidyProxy(env: NodeJS.ProcessEnv): void {
  if (!proxyOf(env)) return;
  const direct = noProxy(env);
  const [https, http] = [valueOf(env, "https_proxy"), valueOf(env, "http_proxy")];
  const tidy = { https_proxy: https && address(https), http_proxy: http && address(http), no_proxy: direct.includes("*") ? "*" : [...new Set([...direct, ...LOOPBACK])].join(",") };
  for (const [name, value] of Object.entries(tidy)) {
    if (!value) continue;
    const both = [name, name.toUpperCase()];
    for (const key of both) delete env[key];
    for (const key of both) env[key] = value;
  }
}

export const setProxyCommand = (proxy = EXAMPLE): string => (process.platform === "win32" ? `$env:https_proxy="${proxy}"` : `export https_proxy=${proxy}`);

/** https://www.rfc-editor.org/rfc/rfc1918 https://www.rfc-editor.org/rfc/rfc3927 https://www.rfc-editor.org/rfc/rfc4193 */
export function privateAddress(ip: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip);
}

function nearby(url: string): boolean {
  const host = URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, "") : "";
  return LOOPBACK.includes(host) || privateAddress(host);
}

const NO_CONNECTION = /\bfetch failed\b|\bconnection error\b|\bE(?:CONN(?:REFUSED|RESET|ABORTED)|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH)\b/i;

export const noConnection = (error: unknown, url = ""): boolean => NO_CONNECTION.test(error instanceof Error ? error.message : String(error)) && !nearby(url);
