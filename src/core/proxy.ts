const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const EXAMPLE = "http://127.0.0.1:7890";

type Variables = Readonly<Record<string, string | undefined>>;

export interface Proxy {
  readonly https_proxy?: string;
  readonly http_proxy?: string;
  readonly no_proxy?: string;
}

const NAMES = ["https_proxy", "http_proxy", "no_proxy"] as const;

const valueOf = (variables: Variables, name: string) => variables[name]?.trim() || variables[name.toUpperCase()]?.trim() || undefined;

/** curl reads an address with no scheme as http:// and ignores a path after it, which undici refuses: https://curl.se/docs/manpage.html#-x */
const address = (text: string) => (/^[a-z][\w+.-]*:\/\//i.test(text) ? text : `http://${text}`).replace(/^(https?:\/\/[^/?#]+).*$/i, "$1");

export function proxyOf(variables: Variables): Proxy | undefined {
  const [https, http, no_proxy] = NAMES.map((name) => valueOf(variables, name));
  if (!https && !http) return undefined;
  return { ...(https ? { https_proxy: address(https) } : {}), ...(http ? { http_proxy: address(http) } : {}), ...(no_proxy ? { no_proxy } : {}) };
}

export const usable = ({ https_proxy, http_proxy }: Proxy): boolean => [https_proxy, http_proxy].every((each) => each === undefined || (/^https?:/i.test(each) && URL.canParse(each)));

/** Windows keeps the spelling a variable got first, and curl in Git Bash reads http_proxy only in small letters: https://curl.se/libcurl/c/libcurl-env.html */
export function useProxy(env: NodeJS.ProcessEnv, proxy: Proxy): void {
  const direct = (proxy.no_proxy ?? "").split(/[,\s]+/).filter(Boolean);
  const all: Proxy = { ...proxy, no_proxy: direct.includes("*") ? "*" : [...new Set([...direct, ...LOOPBACK])].join(",") };
  for (const name of NAMES) {
    const both = [name, name.toUpperCase()];
    for (const key of both) delete env[key];
    if (all[name] !== undefined) for (const key of both) env[key] = all[name];
  }
}

export function shownProxy(variables: Variables): string | undefined {
  const proxy = proxyOf(variables);
  return (proxy?.https_proxy ?? proxy?.http_proxy)?.replace(/^([a-z][\w+.-]*:\/\/)[^/]*@/i, "$1");
}

export const setProxyCommand = process.platform === "win32" ? `$env:https_proxy="${EXAMPLE}"` : `export https_proxy=${EXAMPLE}`;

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
