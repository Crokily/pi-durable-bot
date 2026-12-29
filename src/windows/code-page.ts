import { isAscii, isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Where Windows gives the console and the other programs the same code page: https://learn.microsoft.com/en-us/windows/win32/intl/code-page-identifiers */
const ENCODINGS: Readonly<Record<string, string>> = { 874: "windows-874", 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5" };

export async function encodingOfPrograms(): Promise<string | undefined> {
  const query = ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "OEMCP"];
  const shown = await promisify(execFile)("reg.exe", query, { windowsHide: true, timeout: 5_000 }).then(({ stdout }) => stdout, () => "");
  return ENCODINGS[/OEMCP\s+REG_SZ\s+(\d+)/.exec(shown)?.[1] ?? ""];
}

const MARKS = String.raw`\u0323-\u0331`;
const ALPHABETS = {
  latin: String.raw`${MARKS}\u00c0-\u0137\u0139-\u013e\u0140-\u017f\u01a1\u01af\u01b0\u01b4\u01e6\u01e7\u01ea\u01eb\u01f9-\u01ff\u0233\u0250-\u02b3\u02b7\u02bb\u02bc\u02be\u02bf\u02e2\u03b2\u03b8`,
  greek: String.raw`${MARKS}\u0386-\u03ce\u03f5`,
  cyrillic: String.raw`${MARKS}\u0400-\u045f\u048a-\u052f`,
  armenian: String.raw`\p{Script=Armenian}`,
  hebrew: String.raw`\u05b0-\u05f4`,
  arabic: String.raw`\p{Script=Arabic}`,
};
const LETTERS_OF_ONE_ALPHABET = new RegExp(`^(?:${Object.values(ALPHABETS).map((letters) => String.raw`[\u00a0-\u00bf${letters}]+`).join("|")})$`, "u");
const ACCENTED_WORD = new RegExp(`^(?=.*[A-Za-z])[A-Za-z${ALPHABETS.latin}]+$`, "u");

const LINE = /[^\r\n]+/g;
const WORD_BEYOND_ASCII = /(?<![A-Za-z\x80-\xff])[A-Za-z]*[\x80-\xff][A-Za-z\x80-\xff]*/g;
const LETTER_ONLY_IN_UTF8 = /[\xc2-\xdf][\x80-\xa0]/;
const LETTERS_IN_UTF8_OR_WORDS_IN_THE_PAGE = /(?<![\x80-\xff])(?:[\xc2-\xdf][\xa1-\xbf])+(?![\x80-\xff])/g;
const BEGUN_UTF8_CHARACTER = /(?:[\xc2-\xdf]|[\xe0-\xef][\x80-\xbf]?|[\xf0-\xf4][\x80-\xbf]{0,2})$/;

const binaryOf = (bytes: Buffer) => bytes.toString("latin1");
const bytesOf = (binary: string) => Buffer.from(binary, "latin1");
const count = (text: string, characters: RegExp) => text.match(characters)?.length ?? 0;

function mostlyUtf8(binary: string): boolean {
  const text = bytesOf(binary).toString();
  return count(text, /[^\0-\u07ff\ufffd]/gu) > count(text, /\ufffd/g);
}

function isUtf8Beside(word: string): boolean {
  const bytes = bytesOf(word);
  return mostlyUtf8(word) || (isUtf8(bytes) && (LETTER_ONLY_IN_UTF8.test(word) || ACCENTED_WORD.test(bytes.toString())));
}

function startOfFirstWordBeyondAscii(line: string): number {
  let start = line.search(/[\x80-\xff]/);
  while (start > 0 && /[A-Za-z]/.test(line[start - 1]!)) start--;
  return start;
}

const withoutBegunCharacter = (bytes: Buffer) => bytes.subarray(0, bytes.length - (BEGUN_UTF8_CHARACTER.exec(binaryOf(bytes))?.[0].length ?? 0));

export class ProgramOutput {
  readonly #page: TextDecoder;
  #waiting: Buffer = Buffer.alloc(0);

  constructor(encoding: string) {
    this.#page = new TextDecoder(encoding);
  }

  get waits(): boolean {
    return this.#waiting.length > 0;
  }

  take(bytes: Buffer): Buffer {
    const all = this.waits ? Buffer.concat([this.#waiting, bytes]) : bytes;
    const lines = Math.max(all.lastIndexOf("\n"), all.lastIndexOf("\r")) + 1;
    const begun = startOfFirstWordBeyondAscii(binaryOf(all.subarray(lines)));
    if (begun === -1) return this.#inUtf8Until(all.length, all);
    const known = lines + begun;
    const whole = withoutBegunCharacter(all.subarray(known));
    return this.#inUtf8Until(isUtf8(whole) && mostlyUtf8(binaryOf(whole)) ? known + whole.length : known, all);
  }

  takeWaiting(): Buffer {
    const all = this.#waiting;
    const whole = withoutBegunCharacter(all);
    if (isUtf8(whole)) return this.#inUtf8Until(whole.length, all);
    return this.#inUtf8Until(this.#page.decode(all).endsWith("\ufffd") ? all.length - 1 : all.length, all);
  }

  end(): Buffer {
    return this.#inUtf8Until(this.#waiting.length, this.#waiting);
  }

  #inUtf8Until(end: number, all: Buffer): Buffer {
    this.#waiting = all.subarray(end);
    const bytes = all.subarray(0, end);
    if (isAscii(bytes)) return bytes;
    const binary = binaryOf(bytes);
    const read = isUtf8(bytes) ? this.#utf8(binary) : binary.replace(LINE, (line) => (isUtf8(bytesOf(line)) ? this.#utf8(line) : this.#mixed(line)));
    return read === binary ? bytes : bytesOf(read);
  }

  #utf8(binary: string): string {
    return binary.replace(LETTERS_IN_UTF8_OR_WORDS_IN_THE_PAGE, (word) => (LETTERS_OF_ONE_ALPHABET.test(bytesOf(word).toString()) ? word : this.#fromPage(word)));
  }

  #mixed(line: string): string {
    let read = "";
    let from = 0;
    for (const { 0: word, index } of line.matchAll(WORD_BEYOND_ASCII)) {
      if (!isUtf8Beside(word)) continue;
      read += this.#fromPage(line.slice(from, index)) + word;
      from = index + word.length;
    }
    return read + this.#fromPage(line.slice(from));
  }

  #fromPage(binary: string): string {
    return binaryOf(Buffer.from(this.#page.decode(bytesOf(binary))));
  }
}
