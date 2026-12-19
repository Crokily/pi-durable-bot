import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? `${homedir()}/${path.slice(2)}` : path;
}

export function readSecrets(path: string, keys: readonly string[]): Record<string, string> {
  const file = expandHome(path);
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || !keys.includes(match[1]!)) continue;
    values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  const missing = keys.filter((key) => !values[key]);
  if (missing.length > 0) throw new Error(`${file}: missing ${missing.join(", ")}`);
  return values;
}

export const CLAIM_LINE = "# pots-secret-claim: ";

export function writeSecrets(path: string, values: Record<string, string>, claim?: string): void {
  const file = expandHome(path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim()) : [];
  const kept = lines.filter((line) => {
    const key = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=/.exec(line)?.[1];
    return !(key && key in values);
  });
  writeWhole(file, [...kept, ...Object.entries(values).map(([key, value]) => `${key}=${value}`), ...(claim === undefined ? [] : [`${CLAIM_LINE}${claim}`])]);
}

export function removeClaim(path: string, claim: string): void {
  const file = expandHome(path);
  if (!existsSync(file)) return;
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
  const kept = lines.filter((line) => line !== `${CLAIM_LINE}${claim}`);
  if (kept.length < lines.length) writeWhole(file, kept);
}

function writeWhole(file: string, lines: readonly string[]): void {
  writePrivateFile(file, `${lines.join("\n")}\n`);
}

export function writePrivateFile(file: string, text: string): void {
  const target = linkTarget(file);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const part = `${target}.${randomBytes(6).toString("hex")}.part`;
  try {
    writeFileSync(part, text, { mode: 0o600 });
    chmodSync(part, 0o600);
    renameSync(part, target);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return folder;
  }
}

function linkTarget(file: string): string {
  let path = file;
  for (let links = 0; ; links++) {
    let link: string;
    try {
      if (!lstatSync(path).isSymbolicLink()) return path;
      link = readlinkSync(path);
    } catch {
      return path;
    }
    if (links >= 40) throw new Error(`${file}: too many symbolic links`);
    // The kernel resolves a link from the folder it found the link in: https://man7.org/linux/man-pages/man7/path_resolution.7.html
    path = resolve(realFolder(dirname(path)), link);
  }
}

export function writeState(file: string, state: unknown, indent?: number): void {
  writePrivateFile(file, `${JSON.stringify(state, null, indent)}\n`);
}
