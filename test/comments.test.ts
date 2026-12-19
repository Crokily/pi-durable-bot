import { describe, expect, it } from "vitest";
import { unwantedComments } from "../scripts/comments.ts";

const check = (text: string) => unwantedComments("a.ts", text, "2027-01-01");

describe("comments check", () => {
  it("fails a comment without a link, with its file and line", () => {
    expect(check("const a = 1;\n// a is one\n")).toEqual(["a.ts:2: comment without a link: a is one"]);
    expect(check("/**\n * Says hello.\n */\nexport function hello() {}\n")).toHaveLength(1);
  });

  it("passes a comment with a link, a license header, or no comment at all", () => {
    expect(check("// Slack caps it: https://docs.slack.dev/reference/methods/chat.postMessage\nconst limit = 12_000;\n")).toEqual([]);
    expect(check("// SPDX-License-Identifier: MIT\n")).toEqual([]);
    expect(check('const url = "// not a comment";\nconst re = /\\/\\//;\nconst t = `${url} // still a string`;\n')).toEqual([]);
  });

  it("fails a link that is only an example address", () => {
    expect(check("// such as https://…\n")).toHaveLength(1);
  });

  it("passes an exception with a reason, an expiry date and a person, until that date", () => {
    expect(check("// exception until 2027-01-01, approved by Colin: the vendor gives no page for this\n")).toEqual([]);
    expect(check("/*\n * exception until 2027-03-31, approved by Colin: no page yet\n * more words\n */\n")).toEqual([]);
    expect(check("// exception until 2026-12-31, approved by Colin: the vendor gives no page for this\n")).toEqual([
      "a.ts:1: exception expired on 2026-12-31: exception until 2026-12-31, approved by Colin: the vendor gives no page for this",
    ]);
    expect(check("// exception until 2027-03-31: no person approved it\n")).toHaveLength(1);
    expect(check("// exception until 2027-03-31, approved by Colin:\n")).toHaveLength(1);
  });
});
