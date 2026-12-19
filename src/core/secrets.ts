import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandHome } from "./env-file.ts";

export const MASK = "[secret]";
const MIN_SECRET_LENGTH = 8;
const MAX_FILE_BYTES = 1_000_000;
const CHECK_MS = 1_000;
const READ_AGAIN = "";

const NAMING_KEY = /(?:^|_)(?:NAME|USER|USERNAME|LOGIN|EMAIL|URL|URI|HOST|PORT|REGION|DOMAIN|ENDPOINT|DIR|PATH|FILE|(?:CLIENT|APP|ACCOUNT|TENANT|PROJECT|ORG|USER)?_?ID)$/i;

function add(values: Set<string>, value: string): void {
  const text = value.trim();
  if (text.length >= MIN_SECRET_LENGTH && new Set(text).size >= 4) values.add(text);
}

export function secretsOfText(text: string): string[] {
  const values = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    const base64 = /^[A-Za-z0-9+/]+={1,2}$/.test(line.trim()) && /[a-z]/.test(line) && !line.includes("_");
    if (!match || base64) add(values, line);
    else if (!NAMING_KEY.test(match[1]!)) add(values, match[2]!.replace(/^(["'])(.*)\1$/, "$2"));
  }
  return [...values];
}

const text = new TextDecoder("utf-8", { fatal: true });

function secretsOfFile(file: string, binary: (data: Buffer) => string | undefined): string[] {
  const data = readFileSync(file);
  try {
    const decoded = text.decode(data);
    if (!/[\0-\x08\x0e-\x1f]/.test(decoded)) return secretsOfText(decoded);
  } catch {
  }
  return secretsOfText(binary(data) ?? "");
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface MaskableResult {
  readonly output?: readonly ({ type: string; text?: string } | object)[];
  readonly structuredOutput?: unknown;
  readonly details?: unknown;
  readonly diagnostics?: readonly { message: string }[];
}

export interface MaskedStream {
  write(chunk: string): string;
  flush(): string;
}

export class KnownSecrets {
  readonly #sources: () => readonly string[];
  readonly #binary: (data: Buffer) => string | undefined;
  #checked = -Infinity;
  #read = new Map<string, { signature: string; values: readonly string[] }>();
  #values: readonly string[] = [];
  #pattern: RegExp | undefined;
  #longest = 0;
  #firsts = new Set<string>();

  constructor(sources: () => readonly string[], binary: (data: Buffer) => string | undefined = () => undefined) {
    this.#sources = sources;
    this.#binary = binary;
  }

  paths(): readonly string[] {
    return this.#sources().map((source) => resolve(expandHome(source)));
  }

  values(): readonly string[] {
    this.#refresh();
    return this.#values;
  }

  mask(text: string): string {
    this.#refresh();
    const pattern = this.#pattern;
    if (!pattern || text.length < MIN_SECRET_LENGTH) return text;
    pattern.lastIndex = 0;
    if (!pattern.test(text)) return text;
    pattern.lastIndex = 0;
    return text.replace(pattern, MASK);
  }

  maskValue<T>(value: T): T {
    if (typeof value === "string") return this.mask(value) as T;
    if (Array.isArray(value)) {
      let changed = false;
      const items = value.map((item: unknown) => {
        const masked = this.maskValue(item);
        if (masked !== item) changed = true;
        return masked;
      });
      return (changed ? items : value) as T;
    }
    if (value && typeof value === "object" && !ArrayBuffer.isView(value)) {
      let changed = false;
      const entries = Object.entries(value).map(([key, item]) => {
        const masked = key === "data" && (value as { type?: unknown }).type === "image" ? item : this.maskValue(item);
        if (masked !== item) changed = true;
        return [key, masked] as const;
      });
      return (changed ? Object.fromEntries(entries) : value) as T;
    }
    return value;
  }

  maskResult<T extends MaskableResult>(result: T): T | undefined {
    this.#refresh();
    if (!this.#pattern) return undefined;
    const output = this.maskValue(result.output);
    const structuredOutput = this.maskValue(result.structuredOutput);
    const details = this.maskValue(result.details);
    const diagnostics = this.maskValue(result.diagnostics);
    if (output === result.output && structuredOutput === result.structuredOutput && details === result.details && diagnostics === result.diagnostics) return undefined;
    return {
      ...result,
      ...(output === undefined ? {} : { output }),
      ...(structuredOutput === undefined ? {} : { structuredOutput }),
      ...(details === undefined ? {} : { details }),
      ...(diagnostics === undefined ? {} : { diagnostics }),
    };
  }

  stream(): MaskedStream {
    let held = "";
    return {
      write: (chunk) => {
        const text = this.mask(held + chunk);
        const keep = this.#startOfSecret(text);
        held = keep === 0 ? "" : text.slice(text.length - keep);
        return keep === 0 ? text : text.slice(0, text.length - keep);
      },
      flush: () => {
        const rest = held;
        held = "";
        return rest;
      },
    };
  }

  #startOfSecret(text: string): number {
    if (this.#longest === 0) return 0;
    for (let at = Math.max(0, text.length - this.#longest + 1); at < text.length; at++) {
      if (!this.#firsts.has(text[at]!)) continue;
      const end = text.length - at;
      for (const value of this.#values) if (value.length > end && value.startsWith(text.slice(at))) return end;
    }
    return 0;
  }

  #refresh(): void {
    const now = Date.now();
    if (now - this.#checked < CHECK_MS) return;
    this.#checked = now;
    const files = this.#files();
    let changed = files.length !== this.#read.size;
    const read = new Map<string, { signature: string; values: readonly string[] }>();
    for (const file of files) {
      const before = this.#read.get(file.path);
      if (before?.signature === file.signature) {
        read.set(file.path, before);
        continue;
      }
      changed = true;
      try {
        read.set(file.path, { signature: file.signature, values: secretsOfFile(file.path, this.#binary) });
      } catch {
        read.set(file.path, { signature: READ_AGAIN, values: before?.values ?? [] });
      }
    }
    this.#read = read;
    if (!changed) return;
    this.#values = [...new Set([...read.values()].flatMap((file) => file.values))].sort((a, b) => b.length - a.length);
    this.#pattern = this.#values.length === 0 ? undefined : new RegExp(this.#values.map(escape).join("|"), "g");
    this.#longest = this.#values[0]?.length ?? 0;
    this.#firsts = new Set(this.#values.map((value) => value[0]!));
  }

  #files(): { path: string; signature: string }[] {
    const files = new Map<string, { path: string; signature: string }>();
    const take = (path: string) => {
      try {
        const stat = statSync(path);
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_FILE_BYTES) files.set(path, { path, signature: `${stat.mtimeMs}:${stat.size}` });
        return stat.isDirectory();
      } catch {
        return false;
      }
    };
    for (const source of this.#sources()) {
      const path = resolve(expandHome(source));
      if (!take(path)) continue;
      try {
        for (const name of readdirSync(path)) take(join(path, name));
      } catch {
      }
    }
    return [...files.values()];
  }
}
