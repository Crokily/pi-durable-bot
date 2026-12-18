import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

/** Expand a leading "~/". */
export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? `${homedir()}/${path.slice(2)}` : path;
}

/** Read KEY=value lines and return only the asked keys. Values are never logged. */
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

/**
 * The comment line a password page, or the terminal chat's answer to a request for secrets, writes with its values,
 * which says which submission wrote them.
 */
export const CLAIM_LINE = "# pots-secret-claim: ";

/**
 * Set KEY=value lines in a file readable only by this user: keys already there are replaced, other lines are kept.
 * Written whole: to a part file next to it first, then renamed, so a crash leaves the old file or the new one. With a
 * claim, a comment line names it in the same write; readers skip comment lines. The lines of other claims stay: another
 * submission may not have recorded its outcome yet, and removes its own line once it has (removeClaim).
 */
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

/** Take a claim's comment line out of a file that writeSecrets wrote, once the claim's outcome is recorded. */
export function removeClaim(path: string, claim: string): void {
  const file = expandHome(path);
  if (!existsSync(file)) return;
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
  const kept = lines.filter((line) => line !== `${CLAIM_LINE}${claim}`);
  if (kept.length < lines.length) writeWhole(file, kept);
}

/** Lines of KEY=value, written with writePrivateFile. */
function writeWhole(file: string, lines: readonly string[]): void {
  writePrivateFile(file, `${lines.join("\n")}\n`);
}

/**
 * Write a file whole and readable only by this user, also one that was there, in a folder only this user opens when it
 * is made: to a part file next to it, then renamed, so a crash leaves the old file or the new one. A symbolic link
 * stays one: the file it points to is written, also when that is not there yet.
 */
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

/** A folder as the file system finds it, its links followed; as given when it cannot be found. */
function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return folder;
  }
}

/** The file a path names after its symbolic links, as writeFileSync follows them; the path itself when it is no link. */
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
    // From the folder the link is in, as the file system finds it, also when that folder is reached through a link.
    path = resolve(realFolder(dirname(path)), link);
  }
}

/** Write a channel's state file as JSON with writePrivateFile; indent as JSON.stringify takes it. */
export function writeState(file: string, state: unknown, indent?: number): void {
  writePrivateFile(file, `${JSON.stringify(state, null, indent)}\n`);
}
