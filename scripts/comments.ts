import { globSync, readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";

const link = /https?:\/\/[\w-]+(\.[\w-]+)+/;
const license = /SPDX-License-Identifier:/;
const exception = /^exception until (\d{4}-\d{2}-\d{2}), approved by [^:]+: \S/;

export function unwantedComments(file: string, text: string, today = new Date().toISOString().slice(0, 10)): string[] {
  const { comments } = parseSync(file, text, { lang: "ts" });
  return comments.flatMap((comment) => {
    if (link.test(comment.value) || license.test(comment.value)) return [];
    const line = text.slice(0, comment.start).split("\n").length;
    const firstLine = comment.value.split("\n").map((l) => l.replace(/^\s*\*?/, "").trim()).find(Boolean) ?? "";
    const until = exception.exec(firstLine)?.[1];
    if (until && until >= today) return [];
    const why = until ? `exception expired on ${until}` : "comment without a link";
    return [`${file}:${line}: ${why}: ${firstLine.slice(0, 100)}`];
  });
}

if (import.meta.main) {
  const files = globSync(["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"]).sort();
  const problems = files.flatMap((file) => unwantedComments(file, readFileSync(file, "utf8")));
  for (const problem of problems) console.error(problem);
  if (problems.length) {
    console.error(
      `\n${problems.length} comments need a link (issue, RFC, vendor doc) or must go: say it with a name, a type or a test.` +
        `\nAn exception goes on the comment's first line: "exception until YYYY-MM-DD, approved by <person>: <reason>".`,
    );
    process.exitCode = 1;
  }
}
