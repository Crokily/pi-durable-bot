import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkedFiles, unwantedComments } from "../scripts/comment-rules.ts";

const CLI = fileURLToPath(new URL("../scripts/comments.ts", import.meta.url));

const check = (text: string) => unwantedComments("a.ts", text, "2027-01-01");

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function packageFolder(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "pots-comments-"));
  folders.push(root);
  for (const folder of ["src", "scripts", "test"]) mkdirSync(join(root, folder));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

function runCheck(root: string): { status: number | null; stderr: string } {
  const { status, stderr } = spawnSync(process.execPath, [CLI], { cwd: root, encoding: "utf8", timeout: 30_000 });
  return { status, stderr: stderr.replaceAll("\\", "/") };
}

describe("comments check", () => {
  it("fails a comment without a link, with its file and line", () => {
    expect(check("const a = 1;\n// a is one\n")).toEqual(["a.ts:2: comment without a link: a is one"]);
    expect(check("/**\n * Says hello.\n */\nexport function hello() {}\n")).toHaveLength(1);
  });

  it("fails a real comment from main", () => {
    const fromMain =
      "// Diffie-Hellman with the server's group, as a public key in DER (SubjectPublicKeyInfo with PKCS #3's dhKeyAgreement),\n" +
      "// so OpenSSL takes the group as it is: createDiffieHellman would first test that the prime is prime, which takes seconds\n" +
      "// with the 4096-bit group a Mac offers and stops the whole gateway while it does.\n\n" +
      'const DH_KEY_AGREEMENT = Buffer.from("06092a864886f70d010301", "hex");\n';
    expect(check(fromMain)).toHaveLength(3);
  });

  it("passes a comment with a link, a license header, or no comment at all", () => {
    expect(check("// Slack caps it: https://docs.slack.dev/reference/methods/chat.postMessage\nconst limit = 12_000;\n")).toEqual([]);
    expect(check("// See HTTPS://nodejs.org/api/process.html#processenv\n")).toEqual([]);
    expect(check("/** The caps (https://docs.slack.dev/reference/methods/chat.postMessage). */\n")).toEqual([]);
    expect(check("// SPDX-License-Identifier: MIT\n")).toEqual([]);
    expect(check("// SPDX-License-Identifier: MIT AND MPL-2.0\nexport const a = 1;\n")).toEqual([]);
    expect(check("/*\nMIT License\n\nCopyright (c) 2026 Crokily\n\nPermission is hereby granted\n*/\nexport const a = 1;\n")).toEqual([]);
    expect(check('const url = "// not a comment";\nconst re = /\\/\\//;\nconst t = `${url} // still a string`;\n')).toEqual([]);
  });

  it("fails a link that is only an example, a name no one can reach, or not a host name", () => {
    for (const link of [
      "https://…",
      "https://example.com",
      "https://docs.example.org/page",
      "http://example.net",
      "https://pots.example",
      "http://foo.test",
      "http://localhost:3978/api/messages",
      "http://127.0.0.1:8080",
      "http://a_b.c",
      "http://dotless",
    ]) {
      expect(check(`// such as ${link}\n`), link).toHaveLength(1);
    }
  });

  it("fails license words that are not a license header", () => {
    expect(check("const a = 1; // TODO: add SPDX-License-Identifier: later\n")).toHaveLength(1);
    expect(check("// Tools display SPDX-License-Identifier: for metadata; the value here is unrelated.\nexport const answer = 42;\n")).toHaveLength(1);
    expect(check("export const a = 1;\n// SPDX-License-Identifier: MIT\n")).toHaveLength(1);
    expect(check("// Each file says SPDX-License-Identifier: MIT\nexport const a = 1;\n")).toHaveLength(1);
    expect(check("export const a = 1;\n/* Copyright (c) 2026 Crokily */\n")).toHaveLength(1);
    expect(check("// Copyright law does not cover this.\nexport const a = 1;\n")).toHaveLength(1);
  });

  it("passes the directives TypeScript and source maps read, and nothing more in them", () => {
    expect(check("// @ts-expect-error\nconst a: number = 'a';\n")).toEqual([]);
    expect(check("/* @ts-ignore */\n")).toEqual([]);
    expect(check("// @ts-nocheck\n")).toEqual([]);
    expect(check('/// <reference types="node" />\n')).toEqual([]);
    expect(check("//# sourceMappingURL=a.js.map\n")).toEqual([]);
    expect(check("//# sourceURL=virtual-module.ts\n")).toEqual([]);
    expect(check("// @ts-expect-error the types are wrong here\n")).toHaveLength(1);
    expect(check("/// see <reference> below\n")).toHaveLength(1);
  });

  it("passes an exception with a reason, an expiry date and a person, until that date", () => {
    expect(check("// exception until 2027-01-01, approved by Colin: the vendor gives no page for this\n")).toEqual([]);
    expect(check("/*\n * exception until 2027-03-31, approved by Colin: no page yet\n * more words\n */\n")).toEqual([]);
    expect(check("// exception until 2028-02-29, approved by Colin Zheng: a leap day\n")).toEqual([]);
    expect(check("// exception until 2026-12-31, approved by Colin: the vendor gives no page for this\n")).toEqual([
      "a.ts:1: exception expired on 2026-12-31: exception until 2026-12-31, approved by Colin: the vendor gives no page for this",
    ]);
  });

  it("fails an exception without a real date, a person or a reason, and an expired one that holds a link", () => {
    for (const exception of [
      "exception until 2027-03-31: no person approved it",
      "exception until 2027-03-31, approved by Colin:",
      "exception until 2027-03-31, approved by   : no person",
      "exception until 2027-02-29, approved by Colin: no such day",
      "exception until 2027-02-30, approved by Colin: no such day",
      "exception until 2026-99-99, approved by Colin: never expires",
      "exception until 2027-3-31, approved by Colin: not the date's form",
    ]) {
      expect(check(`// ${exception}\n`), exception).toEqual([`a.ts:1: exception without a real date, a person and a reason: ${exception}`]);
    }
    expect(check("// exception until 2026-01-01, approved by Colin: undo after https://docs.slack.dev/\n")).toEqual([
      "a.ts:1: exception expired on 2026-01-01: exception until 2026-01-01, approved by Colin: undo after https://docs.slack.dev/",
    ]);
    expect(check("// exception until 2027-02-30, approved by Colin: see https://docs.slack.dev/\n")).toHaveLength(1);
  });

  it("fails a file it cannot parse, with the line of the error", () => {
    expect(check("const x = ;\n// bare comment\n")).toEqual(["a.ts:1: cannot parse: Unexpected token"]);
  });

  it("lists every TypeScript file in src, scripts and test, also .mts, .cts, .tsx and hidden ones", () => {
    const root = packageFolder({
      "src/a.ts": "",
      "src/deep/b.mts": "",
      "scripts/c.cts": "",
      "scripts/.d.ts": "",
      "test/e.tsx": "",
      "test/types.d.ts": "",
      "test/.hidden/f.ts": "",
      "src/g.js": "",
      "src/h.json": "",
      "kit/i.ts": "",
    });
    expect(checkedFiles(root).map((file) => file.slice(root.length + 1).replaceAll("\\", "/"))).toEqual([
      "scripts/.d.ts",
      "scripts/c.cts",
      "src/a.ts",
      "src/deep/b.mts",
      "test/.hidden/f.ts",
      "test/e.tsx",
      "test/types.d.ts",
    ]);
  });

  it("exits 1 from the package's folder for each file with a problem, and 0 when there is none", () => {
    const bare = "// bare\nconsole.log('hello');\n";
    const root = packageFolder({
      "src/ok.ts": "// https://docs.slack.dev/\nexport const a = 1;\n",
      "scripts/probe.mts": bare,
      "scripts/probe.cts": bare,
      "scripts/.probe.ts": bare,
      "test/broken.ts": "const x = ;\n",
    });
    const { status, stderr } = runCheck(root);
    expect(status).toBe(1);
    for (const line of [
      "scripts/.probe.ts:1: comment without a link: bare",
      "scripts/probe.cts:1: comment without a link: bare",
      "scripts/probe.mts:1: comment without a link: bare",
      "test/broken.ts:1: cannot parse: Unexpected token",
    ]) {
      expect(stderr).toContain(line);
    }
    expect(stderr).not.toContain("src/ok.ts");
    expect(runCheck(packageFolder({ "src/ok.ts": "export const a = 1;\n" }))).toEqual({ status: 0, stderr: "" });
  });

  it("exits 1 when it finds no TypeScript file to check", () => {
    const { status, stderr } = runCheck(packageFolder({}));
    expect(status).toBe(1);
    expect(stderr).toContain("No TypeScript file in src, scripts, test");
  });
});
