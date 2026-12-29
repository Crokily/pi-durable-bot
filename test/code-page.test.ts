import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterAll, describe, expect, it } from "vitest";
import { commandEnv } from "../src/agent/command-env.ts";
import { ProgramOutput } from "../src/windows/code-page.ts";

const dir = mkdtempSync(join(tmpdir(), "code-page-"));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));

const pages = new Map<string, Map<string, number[]>>();
function pageOf(encoding: string): Map<string, number[]> {
  const known = pages.get(encoding);
  if (known) return known;
  const page = new Map<string, number[]>();
  const decoder = new TextDecoder(encoding);
  const add = (bytes: number[]) => {
    const text = decoder.decode(Uint8Array.from(bytes));
    if ([...text].length === 1 && text !== "\ufffd" && !page.has(text)) page.set(text, bytes);
  };
  for (let first = 0; first < 256; first++) {
    add([first]);
    if (first > 0x80 && !encoding.startsWith("windows")) for (let second = 0x40; second < 0xff; second++) add([first, second]);
  }
  pages.set(encoding, page);
  return page;
}
const canWrite = (text: string, encoding: string) => [...text].every((character) => pageOf(encoding).has(character));
function inPage(text: string, encoding = "gbk"): Buffer {
  return Buffer.from([...text].flatMap((character) => pageOf(encoding).get(character) ?? expect.fail(`${encoding} has no ${character}`)));
}

function read(bytes: Buffer, encoding = "gbk", pieces: readonly number[] = [bytes.length]): string {
  const output = new ProgramOutput(encoding);
  const texts: Buffer[] = [];
  for (let at = 0, piece = 0; at < bytes.length; piece++) {
    const size = pieces[piece % pieces.length]!;
    texts.push(output.take(bytes.subarray(at, at + size)));
    at += size;
  }
  return Buffer.concat([...texts, output.end()]).toString();
}

let files = 0;
function writes(...parts: (string | Buffer)[]): string {
  const name = `output-${files++}`;
  writeFileSync(join(dir, name), Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part))));
  return `cat ${name}`;
}
interface Ran {
  text: string;
  pieces: { stream: "stdout" | "stderr"; text: string }[];
  exitCode: number;
  file?: Buffer;
}
async function run(command: string, encoding: string | undefined = "gbk", saw: (text: string) => void = () => {}): Promise<Ran> {
  const pieces: Ran["pieces"] = [];
  const text = () => pieces.map((piece) => piece.text).join("");
  const onOutput = (more: string, _context: unknown, { stream }: { stream: "stdout" | "stderr" }) => {
    pieces.push({ stream, text: more });
    saw(text());
  };
  const result = await commandEnv({ encoding }, { cwd: dir }).exec(command, { onOutput, spill: { afterBytes: 50 * 1024, afterLines: 2_000 } }, BACKGROUND_CONTEXT);
  if (!result.ok) throw result.error;
  const { exitCode, spillPath } = result.value;
  return { text: text(), pieces, exitCode, ...(spillPath === undefined ? {} : { file: readFileSync(spillPath) }) };
}

const NOT_FOUND = "错误: 系统找不到指定的文件。\r\n";
const LANGUAGES = Intl.DisplayNames.supportedLocalesOf([..."abcdefghijklmnopqrstuvwxyz"].flatMap((first) => [..."abcdefghijklmnopqrstuvwxyz"].map((second) => first + second)));
const CODES = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].flatMap((first) => [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((second) => first + second));
function countries(language: string): string[] {
  const names = new Intl.DisplayNames(language, { type: "region", fallback: "none" });
  return CODES.flatMap((code) => names.of(code) ?? []);
}

describe("a command on a Windows whose own programs write code page 936", () => {
  it("is read as it is, beside the UTF-8 of other programs", async () => {
    const node = `"${process.execPath}" -e "console.log('节点 ✓'); console.error('Café')"`;
    const { text, exitCode } = await run(`${writes(inPage(NOT_FOUND))}; ${node} 2>&1; ${writes(inPage("C:/nope: 拒绝访问。\n"))} >&2; exit 3`);
    expect(text).toBe(`${NOT_FOUND}节点 ✓\nCafé\nC:/nope: 拒绝访问。\n`);
    expect(exitCode).toBe(3);
  });

  it("is read as it is in the file that a long output goes into", async () => {
    const lines = Array.from({ length: 3_000 }, (_, line) => [inPage(`${line} 已复制 图片\r\n`), Buffer.from(`${line} 已复制 ✓\n`)]).flat();
    const { text, file } = await run(writes(...lines));
    expect(text).toBe(Array.from({ length: 3_000 }, (_, line) => `${line} 已复制 图片\r\n${line} 已复制 ✓\n`).join(""));
    expect(file?.toString()).toBe(text);
  });

  it("keeps the bytes of UTF-8 in that file", async () => {
    const written = Buffer.from(`\ufeff${"路径/Café/合同.txt: ���\n".repeat(3_000)}`);
    const { file } = await run(writes(written));
    expect(file?.equals(written)).toBe(true);
  });

  it.each([
    ["UTF-8 text", Buffer.from("进度 █"), "进度 █"],
    ["UTF-8 letters", Buffer.from("50% déjà"), "50% déjà"],
    ["text of the code page", inPage("50% 正在安装"), "50% 正在安装"],
    ["the ASCII before half a character", Buffer.concat([Buffer.from("50% "), inPage("错").subarray(0, 1)]), "50% "],
  ])("shows %s of a line that has not ended while the command runs on", async (_what, bytes, shown) => {
    const seen = join(dir, `seen-${files}`);
    const { text } = await run(`${writes(bytes)}; until [ -e seen-${files - 1} ]; do sleep 0.05; done; echo`, "gbk", (text) => {
      if (text.startsWith(shown)) writeFileSync(seen, "");
    });
    expect(text.startsWith(shown)).toBe(true);
  });

  it.each([
    ["in UTF-8", Buffer.from('{"file":"Café.txt"}, résumé.pdf: '), '{"file":"Café.txt"}, résumé.pdf: '],
    ["in the code page", inPage("正在检查 图片/合同.txt: "), "正在检查 图片/合同.txt: "],
    ["in both", Buffer.concat([Buffer.from("Café/合同："), inPage("位置 图片: ")]), "Café/合同：位置 图片: "],
  ])("gives in one piece what a program wrote at once %s, also when an error follows it", async (_what, bytes, text) => {
    const { pieces } = await run(`${writes(bytes)}; cat no-such-file`);
    expect(pieces.filter(({ stream }) => stream === "stdout")).toEqual([{ stream: "stdout", text }]);
  });

  it("does not lose a line without an end when a process it started keeps its output open", async () => {
    const { text } = await run(`${writes(inPage("正在启动"))}; sleep 2 &`);
    expect(text).toBe("正在启动");
  });

  it("leaves everything as it is on a system without such a code page", async () => {
    const env = commandEnv({}, { cwd: dir });
    let text = "";
    await env.exec(writes(inPage("错误"), "\n节点\n"), { onOutput: (more) => void (text += more) }, BACKGROUND_CONTEXT);
    expect(text).toBe(`${new TextDecoder().decode(inPage("错误"))}\n节点\n`);
  });
});

describe("output that mixes a code page and UTF-8", () => {
  it.each(["图片", "学习", "系统", "目录", "模式", "状态", "通知", "同时", "唯一", "小说"])("reads %s, whose bytes are also letters in UTF-8", (name) => {
    expect(new TextDecoder("utf-8", { fatal: true }).decode(inPage(name))).not.toBe(name);
    expect(read(inPage(`${name}\r\n<DIR> ${name}`))).toBe(`${name}\r\n<DIR> ${name}`);
  });

  it.each(["合同/图片.txt: ", "Café: ", "José/résumé.txt: ", "🎉 ", "中 ", "任务："])("reads both in one line that begins with %s in UTF-8", (utf8) => {
    const line = Buffer.concat([Buffer.from(utf8), inPage("第 1 页，C盘的模式 100%"), Buffer.from(" 完成 ✓")]);
    expect(read(line)).toBe(`${utf8}第 1 页，C盘的模式 100% 完成 ✓`);
  });

  it("keeps UTF-8 with a damaged character, as Windows PowerShell writes a file without a byte order mark", () => {
    const damaged = Buffer.concat([Buffer.from("文件里的中文，一"), Buffer.from([0xe8, 0xa1]), Buffer.from("?\r\n")]);
    expect(read(damaged)).toBe(damaged.toString());
  });

  it.each([[1], [2], [3], [4, 1], [5, 2, 9], [7, 1, 1, 3]])("gives UTF-8 as soon as today when it comes in pieces of %s", (...sizes) => {
    const bytes = Buffer.from("节点 ✓ Café\n路径/a.txt: Привет 🎉\r50% ██\r100% déjà");
    const output = new ProgramOutput("gbk");
    const [now, today] = [new TextDecoder(), new TextDecoder()];
    for (let at = 0, piece = 0; at < bytes.length; at += sizes[piece++ % sizes.length]!) {
      const next = bytes.subarray(at, at + sizes[piece % sizes.length]!);
      expect(now.decode(output.take(next), { stream: true })).toBe(today.decode(next, { stream: true }));
    }
  });

  it("reads a character of the code page that comes in two pieces", () => {
    const bytes = inPage(NOT_FOUND);
    for (let cut = 1; cut < bytes.length; cut++) expect(read(bytes, "gbk", [cut, bytes.length])).toBe(NOT_FOUND);
  });

  it.each([
    ["gbk", "zh-CN", []],
    ["big5", "zh-TW", []],
    ["shift_jis", "ja", []],
    ["euc-kr", "ko", []],
    ["windows-874", "th", ["เบนิน"]],
  ])("reads in %s the names that %s has for the countries, but for %j", (encoding, language, alsoUtf8) => {
    const names = countries(language).filter((name) => canWrite(name, encoding) && !alsoUtf8.includes(name));
    expect(names.length).toBeGreaterThan(200);
    expect(read(Buffer.concat(names.map((name) => inPage(`${name}\n`, encoding))), encoding).trimEnd().split("\n")).toEqual(names);
  });

  it.each(["gbk", "big5", "shift_jis", "euc-kr", "windows-874"])("keeps UTF-8 of every language as it is beside %s", (encoding) => {
    expect(LANGUAGES.length).toBeGreaterThan(80);
    const names = [...LANGUAGES.flatMap(countries), "5 Ω·cm", "ϵ = 0.1", "/bɪɡ/", "½ µs", "Oʻzbekcha", "«Да»", "��", "🎉", "a\u0332b \u0336c"];
    expect(read(Buffer.from(names.join("\n")), encoding).split("\n")).toEqual(names);
  });
});
