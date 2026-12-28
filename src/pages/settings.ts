import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { POTS_HOME } from "../core/home.ts";
import { type ProxyVariables, proxyVariables } from "../core/proxy.ts";

export const SETTINGS_FILE = join(POTS_HOME, "settings.json");

export interface HostSettings {
  publicUrl?: string;
  pagePort?: number;
  extensions?: string[];
  proxy?: ProxyVariables;
}

export function readSettings(file = SETTINGS_FILE): HostSettings {
  if (!existsSync(file)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${file} must hold a JSON object`);
  const settings = value as Record<string, unknown>;
  const result: HostSettings = {};
  if (settings.publicUrl !== undefined && settings.publicUrl !== null && settings.publicUrl !== "") {
    result.publicUrl = publicUrl(settings.publicUrl, file);
  }
  if (settings.pagePort !== undefined && settings.pagePort !== null) {
    const port = settings.pagePort;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${file}: "pagePort" must be a port number from 1 to 65535`);
    result.pagePort = port;
  }
  if (settings.extensions !== undefined && settings.extensions !== null) {
    const extensions = settings.extensions;
    if (!Array.isArray(extensions) || !extensions.every((entry) => typeof entry === "string" && entry !== "")) {
      throw new Error(`${file}: "extensions" must be a list of paths or package sources`);
    }
    result.extensions = extensions;
  }
  const kept = settings.proxy === undefined || settings.proxy === null ? undefined : proxy(settings.proxy, file);
  if (kept) result.proxy = kept;
  return result;
}

function proxy(value: unknown, file: string): ProxyVariables | undefined {
  if (typeof value !== "object" || value === null || !Object.values(value).every((each) => typeof each === "string")) {
    throw new Error(`${file}: "proxy" must hold the variables of a shell, such as { "https_proxy": "http://127.0.0.1:7890" }`);
  }
  try {
    return proxyVariables(value as Record<string, string>);
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function publicUrl(value: unknown, file: string): string {
  let url: URL;
  try {
    if (typeof value !== "string") throw new Error("not a string");
    url = new URL(value);
  } catch {
    throw new Error(`${file}: "publicUrl" must be an address such as "https://coly.tail1234.ts.net"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${file}: "publicUrl" must start with https:// or http://`);
  if (url.search || url.hash) throw new Error(`${file}: "publicUrl" must not have a query or a fragment`);
  return url.href.replace(/\/+$/, "");
}

export async function writeSetting(key: keyof HostSettings, value: HostSettings[keyof HostSettings], file = SETTINGS_FILE): Promise<void> {
  readSettings(file);
  const current = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  current[key] = value;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const part = `${file}.${randomBytes(6).toString("hex")}.part`;
  try {
    await writeFile(part, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
    await rename(part, file);
  } catch (error) {
    await unlink(part).catch(() => {});
    throw error;
  }
}
