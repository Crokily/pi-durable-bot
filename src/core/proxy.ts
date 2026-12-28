const ADDRESS = /^https?_proxy$/i;
const VARIABLE = /^(?:https?|no)_proxy$/i;
const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const EXAMPLE = "http://127.0.0.1:7890";

export type ProxyVariables = Readonly<Record<string, string>>;

const setIn = (env: Readonly<Record<string, string | undefined>>, name: RegExp) =>
  Object.entries(env).flatMap(([key, value]) => (name.test(key) && value?.trim() ? [[key, value.trim()] as const] : []));

const withoutLogin = (address: string) => address.replace(/^([a-z][\w+.-]*:\/\/)?[^/]*@/i, "$1");

/**
 * curl reads an address with no scheme as http://, and lets the proxy of socks5h:// resolve names, as undici does for socks5://:
 * https://curl.se/docs/manpage.html#-x
 * https://github.com/nodejs/undici/blob/v8.12.4/lib/dispatcher/socks5-proxy-agent.js#L183
 */
function address(name: string, value: string): string {
  const url = (/^[a-z][\w+.-]*:\/\//i.test(value) ? value : `http://${value}`).replace(/^socks5h:/i, "socks5:");
  if (URL.canParse(url) && /^(?:https?|socks5):$/.test(new URL(url).protocol)) return url;
  throw new Error(`${name} is ${JSON.stringify(withoutLogin(value))}, which is not the address of a proxy that Pots can use, such as ${EXAMPLE}`);
}

export function proxyVariables(env: Readonly<Record<string, string | undefined>>): ProxyVariables | undefined {
  if (setIn(env, ADDRESS).length === 0) return undefined;
  return Object.fromEntries(setIn(env, VARIABLE).map(([name, value]) => [name, ADDRESS.test(name) ? address(name, value) : value]));
}

export function applyProxy(env: NodeJS.ProcessEnv): void {
  const variables = proxyVariables(env);
  if (!variables) return;
  const direct = (env.no_proxy ?? env.NO_PROXY ?? "").split(/[,\s]+/).filter(Boolean);
  Object.assign(env, variables, { no_proxy: direct.includes("*") ? "*" : [...new Set([...direct, ...LOOPBACK])].join(",") });
}

export const shownProxy = (variables: Readonly<Record<string, string | undefined>>): string | undefined => {
  const addresses = setIn(variables, ADDRESS);
  const [, value] = addresses.find(([name]) => /^https/i.test(name)) ?? addresses[0] ?? [];
  return value && withoutLogin(value);
};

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
