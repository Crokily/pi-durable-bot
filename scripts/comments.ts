import { readFileSync } from "node:fs";
import { CHECKED_FOLDERS, checkedFiles, unwantedComments } from "./comment-rules.ts";

const files = checkedFiles();
if (files.length === 0) {
  console.error(`No TypeScript file in ${CHECKED_FOLDERS.join(", ")}: run the comment check from the package's folder.`);
  process.exit(1);
}
const problems = files.flatMap((file) => unwantedComments(file, readFileSync(file, "utf8")));
for (const problem of problems) console.error(problem);
if (problems.length) {
  console.error(
    `\nA comment needs a link (issue, RFC, vendor doc) or must go: say it with a name, a type or a test.` +
      `\nAn exception goes on the comment's first line: "exception until YYYY-MM-DD, approved by <person>: <reason>".`,
  );
  process.exitCode = 1;
}
