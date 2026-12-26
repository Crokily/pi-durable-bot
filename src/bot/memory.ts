import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

const INDEX = "MEMORY.md";
const INDEX_LINES = 200;
const INDEX_CHARS = 25_000;
const HEAD_LINES = 30;
const HEAD_BYTES = 65_536;

function size(chars: number): string {
  const kb = chars / 1024;
  if (kb < 1) return `${chars} bytes`;
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`;
  return `${(kb / 1024).toFixed(1).replace(/\.0$/, "")}MB`;
}

function shorten(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const cut = [...text].slice(0, chars - 1).join("");
  const space = cut.search(/\s\S*$/);
  const words = space === -1 ? "" : cut.slice(0, space).trimEnd();
  return `${words.length > chars / 2 ? words : cut.trimEnd()}…`;
}

export function cutIndex(text: string): string {
  const trimmed = text.trim();
  const lines = trimmed.split("\n").length;
  const chars = trimmed.length;
  const tooManyLines = lines > INDEX_LINES;
  const tooLong = chars > INDEX_CHARS;
  if (!tooManyLines && !tooLong) return trimmed;
  let kept = tooManyLines ? trimmed.split("\n").slice(0, INDEX_LINES).join("\n") : trimmed;
  if (kept.length > INDEX_CHARS) {
    const end = kept.lastIndexOf("\n", INDEX_CHARS);
    kept = kept.slice(0, end > 0 ? end : INDEX_CHARS);
  }
  const keptLines = trimmed[kept.length] === "\n" ? kept.split("\n").length : 0;
  const next = trimmed.indexOf("\n", kept.length + 1);
  const nextLine = trimmed.slice(kept.length + 1, next < 0 ? undefined : next).trim();
  const cutOff =
    keptLines === 0
      ? `everything after the first ${kept.length} characters of line 1 was cut off`
      : `${lines - keptLines} of ${lines} lines were cut off, starting at line ${keptLines + 1}${nextLine ? ` ("${shorten(nextLine, 80)}")` : ""}`;
  const what =
    tooLong && !tooManyLines
      ? `${size(chars)} (limit: ${size(INDEX_CHARS)}) — index entries are too long`
      : tooManyLines && !tooLong
        ? `${lines} lines (limit: ${INDEX_LINES})`
        : `${lines} lines and ${size(chars)}`;
  return `${kept}\n\n> WARNING: ${INDEX} is ${what}. Only part of it was loaded: ${cutOff}. Keep index entries to one line under ~200 chars; move detail into topic files.`;
}

export interface LoadedIndex {
  text: string;
  missing: string[];
  unlisted: string[];
  expired: string[];
  status: string;
  unreadable?: string;
}

interface MemoryFile {
  path: string;
  expires?: string;
}

export function today(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

function expired(file: MemoryFile | undefined, day: string): boolean {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(file?.expires ?? "")?.[0];
  return date !== undefined && date < day;
}

function links(line: string): string[] {
  const targets: string[] = [];
  for (const match of line.matchAll(/\]\(<?([^)\s>]+)>?\)/g)) {
    const target = match[1]!.replace(/#.*$/, "");
    if (target.endsWith(".md") && !/^[a-z][a-z0-9+.-]*:/i.test(target)) targets.push(target);
  }
  return targets;
}

export async function loadIndex(folder: string, day = today()): Promise<LoadedIndex> {
  const failed: string[] = [];
  const absent = (what: string) => (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") failed.push(`${what} (${error.code ?? error.message})`);
  };
  const raw = (await readFile(join(folder, INDEX), "utf8").catch(absent(INDEX))) ?? "";
  const files = new Map((await memoryFiles(folder, absent("the folder"))).map((file) => [file.path, file]));
  const linked = new Set<string>();
  const missing: string[] = [];
  const kept: string[] = [];
  for (const line of raw.split("\n")) {
    const targets = links(line);
    const paths = targets.map((target) => resolve(folder, safeDecode(target)));
    for (const path of paths) linked.add(path);
    if (paths.some((path) => expired(files.get(path), day))) continue;
    kept.push(line);
    for (const [index, path] of paths.entries()) {
      if (!files.has(path) && !(await stat(path).then((info) => info.isFile()).catch(() => false))) missing.push(targets[index]!);
    }
  }
  const unlisted = [...files.values()].filter((file) => !linked.has(file.path) && !expired(file, day)).map((file) => relative(folder, file.path));
  const gone = [...files.values()].filter((file) => expired(file, day)).map((file) => relative(folder, file.path));
  const text = kept.join("\n");
  return {
    text: text.trim() ? cutIndex(text) : "",
    missing: [...new Set(missing)],
    unlisted: unlisted.sort(),
    expired: gone.sort(),
    status: indexStatus(raw, raw.split("\n").length - kept.length),
    ...(failed.length > 0 ? { missing: [], unlisted: [], unreadable: failed.join(", ") } : {}),
  };
}

export function indexStatus(raw: string, expiredLines: number): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lines = trimmed.split("\n").length;
  const thousands = trimmed.length / 1000;
  const kb = thousands < 10 ? thousands.toFixed(1).replace(/\.0$/, "") : String(Math.round(thousands));
  const expired = expiredLines === 1 ? "1 line links to an expired memory" : `${expiredLines} lines link to expired memories`;
  return `${INDEX}: ${lines}/${INDEX_LINES} lines, ${kb}/${INDEX_CHARS / 1000} KB; ${expired}.`;
}

function safeDecode(target: string): string {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

async function memoryFiles(folder: string, failed?: (error: NodeJS.ErrnoException) => void): Promise<MemoryFile[]> {
  const names = await readdir(folder, { recursive: true }).catch((error: NodeJS.ErrnoException) => (failed?.(error), [] as string[]));
  const files = await Promise.all(
    names
      .filter((name) => name.endsWith(".md") && basename(name) !== INDEX)
      .map(async (name): Promise<MemoryFile | undefined> => {
        const path = join(folder, name);
        try {
          if (!(await stat(path)).isFile()) return undefined;
          return { path, ...frontmatter(await head(path)) };
        } catch {
          return undefined;
        }
      }),
  );
  return files.filter((file) => file !== undefined);
}

async function head(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await file.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n").slice(0, HEAD_LINES).join("\n");
  } finally {
    await file.close();
  }
}

function frontmatter(text: string): Pick<MemoryFile, "expires"> {
  const match = /^\uFEFF?---\s*\n([\s\S]*?)---\s*(?:\n|$)/.exec(text);
  const expires = /^expires:\s*["']?([^"'\s]+)/m.exec(match?.[1] ?? "")?.[1];
  return expires === undefined ? {} : { expires };
}
