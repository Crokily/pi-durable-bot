import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";

export const CHECKED_FOLDERS = ["src", "scripts", "test"];

const TYPESCRIPT_FILE = /\.[cm]?tsx?$/;

export function checkedFiles(root = "."): string[] {
  return CHECKED_FOLDERS.flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && TYPESCRIPT_FILE.test(entry.name))
      .map((entry) => join(entry.parentPath, entry.name)),
  ).sort();
}

const DIRECTIVES = [
  // https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-9.html#-ts-expect-error-comments
  // https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-7.html#-ts-nocheck-in-typescript-files
  /^[/*\s]*@ts-(?:expect-error|ignore|nocheck)\s*$/,
  // https://www.typescriptlang.org/docs/handbook/triple-slash-directives.html
  /^\/\s*<(?:reference|amd-module|amd-dependency)\b[^>]*\/>\s*$/,
  // https://tc39.es/ecma426/#sec-MatchSourceMapURL and https://tc39.es/ecma426/#sec-linking-eval
  /^[@#]\s*source(?:Mapping)?URL=\S*\s*$/,
];

// https://www.rfc-editor.org/rfc/rfc1034#section-3.5, with a top-level domain of letters: no IP address is a source.
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
// https://www.rfc-editor.org/rfc/rfc6761#section-6
const RESERVED_HOST = /(?:^|\.)(?:example|example\.com|example\.net|example\.org|test|invalid|localhost)$/;

function isLink(candidate: string): boolean {
  try {
    const { protocol, hostname } = new URL(candidate.replace(/[)\].,;:!?'"`>]+$/, ""));
    return (protocol === "http:" || protocol === "https:") && HOST_NAME.test(hostname) && !RESERVED_HOST.test(hostname);
  } catch {
    return false;
  }
}

// https://reuse.software/spec-3.3/#format-of-copyright-notices
const COPYRIGHT_NOTICE = /^[\s*]*(?:SPDX-FileCopyrightText:\s*\S|(?:Copyright|©)(?:\s*(?:\(c\)|©))?\s*\d{4})/im;
// https://reuse.software/spec-3.3/#comment-headers, with https://spdx.github.io/spdx-spec/v3.0.1/annexes/spdx-license-expressions/
const LICENSE_TAG = /^[\s*]*SPDX-License-Identifier:\s*\(*[\w.+-]+\)*(?:\s+(?:AND|OR|WITH)\s+\(*[\w.+-]+\)*)*\s*$/m;

const EXCEPTION = /^exception until (\d{4})-(\d{2})-(\d{2}), approved by ([^:]*): (.*\S.*)$/i;

function realDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function unwantedComments(file: string, text: string, today = new Date().toISOString().slice(0, 10)): string[] {
  const lineOf = (offset: number) => text.slice(0, offset).split("\n").length;
  const { program, comments, errors } = parseSync(file, text);
  if (errors.length) return errors.map((error) => `${file}:${lineOf(error.labels[0]?.start ?? 0)}: cannot parse: ${error.message}`);
  const headerEnd = program.body[0]?.start ?? text.length;
  return comments.flatMap((comment) => {
    const firstLine = comment.value.split("\n").map((l) => l.replace(/^\s*\*?/, "").trim()).find(Boolean) ?? "";
    const problem = (why: string) => [`${file}:${lineOf(comment.start)}: ${why}: ${firstLine.slice(0, 100)}`];
    if (/^exception until\b/i.test(firstLine)) {
      const [, year, month, day, person, reason] = EXCEPTION.exec(firstLine) ?? [];
      if (!reason || !/\p{L}/u.test(person!) || !realDate(Number(year), Number(month), Number(day))) {
        return problem("exception without a real date, a person and a reason");
      }
      const until = `${year}-${month}-${day}`;
      return until >= today ? [] : problem(`exception expired on ${until}`);
    }
    if (DIRECTIVES.some((directive) => directive.test(comment.value))) return [];
    if ((comment.value.match(/\bhttps?:\/\/[^\s/?#]+/gi) ?? []).some(isLink)) return [];
    if (comment.end <= headerEnd && (COPYRIGHT_NOTICE.test(comment.value) || LICENSE_TAG.test(comment.value))) return [];
    return problem("comment without a link");
  });
}
