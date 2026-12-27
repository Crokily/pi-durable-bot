import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

const NAME = /^(?:keep\/)?[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function pageNameProblem(name: string): string | undefined {
  if (!NAME.test(name) || name === "keep") return `bad page name ${JSON.stringify(name)}: use a folder name in pages/ (letters, digits, "-" and "_"), or keep/<name>`;
  return undefined;
}

const pagesDir = (botDir: string) => join(botDir, "pages");

/** macOS and Windows can have case-sensitive folders too: https://support.apple.com/guide/disk-utility/file-system-formats-dsku19ed921c/mac https://learn.microsoft.com/en-us/windows/wsl/case-sensitivity */
export function inside(root: string, path: string, allowRoot = false): boolean {
  if (path === root) return allowRoot;
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export async function identity(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch {
    return undefined;
  }
}

/**
 * A disk can have another device number after a restart: https://wiki.archlinux.org/title/Persistent_block_device_naming
 * The links still keep it, as Pots up to 0.9.13 compares it: https://github.com/Crokily/pi-durable-bot/blob/v0.9.13/src/pages/store.ts#L249
 */
export const withoutDevice = (identity: string) => identity.slice(identity.indexOf(":"));

export async function pageFolder(botDir: string, name: string): Promise<string | undefined> {
  if (pageNameProblem(name)) return undefined;
  try {
    const base = await realpath(botDir);
    const expected = join(base, "pages", ...name.split("/"));
    const folder = await realpath(join(botDir, "pages", ...name.split("/")));
    if (folder !== expected) return undefined;
    let path = join(base, "pages");
    for (const part of ["", ...name.split("/")]) {
      if (part) path = join(path, part);
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    }
    return folder;
  } catch {
    return undefined;
  }
}

/** Windows reserves these names, also with an extension: https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file#naming-conventions */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;

/** Windows reserves ":" and does not take a name that ends with a dot or a space: https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file#naming-conventions */
export function pathSegments(raw: string): string[] | undefined {
  if (raw === "") return [];
  if (/%(?:2f|5c|00)/i.test(raw) || raw.includes("\\")) return undefined;
  const parts = raw.split("/");
  const segments: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (part === "") {
      if (index === parts.length - 1) break;
      return undefined;
    }
    let segment: string;
    try {
      segment = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (segment === "." || segment === ".." || /[\\/\0]/.test(segment)) return undefined;
    if (process.platform === "win32" && (segment.includes(":") || WINDOWS_DEVICE.test(segment) || /[. ]$/.test(segment))) return undefined;
    segments.push(segment);
  }
  return segments;
}

export type Resolved =
  | { kind: "file"; path: string; handle: FileHandle; size: number; mtimeMs: number }
  /** Without the closing "/", relative links resolve against the parent folder: https://www.rfc-editor.org/rfc/rfc3986#section-5.2.3 */
  | { kind: "folder" };

export const fileTestHooks: { beforeOpen?: (path: string) => Promise<void> | void } = {};

/** Not refused: a folder above the file swapped for a link during the walk. That needs openat2's RESOLVE_BENEATH, which only Linux has: https://man7.org/linux/man-pages/man2/openat2.2.html */
export async function openFile(root: string, segments: readonly string[], trailingSlash: boolean, refuseHardLinks: boolean): Promise<Resolved | undefined> {
  let path: string;
  try {
    path = await realpath(join(root, ...segments));
    if (!inside(root, path, true)) return undefined;
    const info = await stat(path);
    if (info.isDirectory()) {
      if (!trailingSlash && segments.length > 0) return { kind: "folder" };
      path = await realpath(join(path, "index.html"));
      if (!inside(root, path)) return undefined;
    } else if (trailingSlash) return undefined;
    await fileTestHooks.beforeOpen?.(path);
  } catch {
    return undefined;
  }
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || (refuseHardLinks && opened.nlink > 1n)) throw new Error("not a plain file");
    const again = await realpath(path);
    if (!inside(root, again)) throw new Error("left the folder");
    const there = await stat(again, { bigint: true });
    if (there.dev !== opened.dev || there.ino !== opened.ino) throw new Error("another file");
    return { kind: "file", path: again, handle, size: Number(opened.size), mtimeMs: Number(opened.mtimeMs) };
  } catch {
    await handle.close().catch(() => {});
    return undefined;
  }
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

export const contentType = (path: string) => TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

const VERSION_ENTRIES = 5_000;

export async function folderVersion(folder: string): Promise<string | undefined> {
  const hash = createHash("sha256");
  let count = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++count > VERSION_ENTRIES) return;
      const path = join(dir, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (!info) continue;
      hash.update(`${relative(folder, path)}\0${info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f"}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}\n`);
      if (info.isDirectory()) await walk(path);
    }
  };
  try {
    await walk(folder);
  } catch {
    return undefined;
  }
  return hash.digest("hex").slice(0, 16);
}

export async function listPageNames(botDir: string): Promise<string[]> {
  const names: string[] = [];
  const folders = async (dir: string) =>
    (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name);
  for (const name of await folders(pagesDir(botDir))) {
    if (name === "keep") {
      for (const kept of await folders(join(pagesDir(botDir), "keep"))) if (!pageNameProblem(`keep/${kept}`)) names.push(`keep/${kept}`);
    } else if (!pageNameProblem(name)) names.push(name);
  }
  return names.sort();
}
