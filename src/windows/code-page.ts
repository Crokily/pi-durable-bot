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

const ALPHABETS = {
  latin: String.raw`\u00c0-\u0137\u0139-\u013e\u0140-\u017f\u01a1\u01af\u01b0\u01b4\u01e6\u01e7\u01ea\u01eb\u01f9-\u01ff\u0233\u0250-\u02b3\u02b7\u02bb\u02bc\u02be\u02bf\u02e2\u0323-\u0338\u03b2\u03b8`,
  greek: String.raw`\u0323-\u0338\u0386-\u03ce\u03f0\u03f5`,
  cyrillic: String.raw`\u0323-\u0338\u0400-\u045f\u048a-\u052f`,
  armenian: String.raw`\p{Script=Armenian}`,
  hebrew: String.raw`\u05b0-\u05f4`,
  arabic: String.raw`\p{Script=Arabic}`,
};
const LETTERS_OF_ONE_ALPHABET = new RegExp(`^(?:${Object.values(ALPHABETS).map((letters) => String.raw`[\u00a0-\u00bf${letters}]+`).join("|")})$`, "u");

const LINE = /[^\r\n]+/g;
const BEYOND_ASCII = String.raw`[\x80-\xff]`;
const LETTERS_IN_UTF8_OR_WORD_IN_THE_PAGE = new RegExp(String.raw`(?<!${BEYOND_ASCII})(?:[\xc2-\xdf][\xa1-\xbf])+(?!${BEYOND_ASCII})`, "g");
const LONG_CHARACTER = String.raw`(?:[\xe0-\xef][\x80-\xbf]{2}|\xf0\x9f[\x80-\xbf]{2})`;
const CUT_OFF_CHARACTER = String.raw`(?:[\xe0-\xef][\x80-\xbf]?(?!${BEYOND_ASCII}))`;
const ACCENTS_AFTER_A_LETTER = String.raw`(?<=[A-Za-z])(?:[\xc3-\xc5][\x80-\xbf])+(?!${BEYOND_ASCII})`;
const UTF8_BESIDE_THE_PAGE = new RegExp(String.raw`(?<!${BEYOND_ASCII})${LONG_CHARACTER}+(?!${BEYOND_ASCII})|${LONG_CHARACTER}{2,}${CUT_OFF_CHARACTER}?|${ACCENTS_AFTER_A_LETTER}`, "g");
const BEGUN_UTF8_CHARACTER = /(?:[\xc2-\xdf]|[\xe0-\xef][\x80-\xbf]?|[\xf0-\xf4][\x80-\xbf]{0,2})$/;

const binaryOf = (bytes: Buffer) => bytes.toString("latin1");
const bytesOf = (binary: string) => Buffer.from(binary, "latin1");

export class ProgramOutput {
  readonly #page: TextDecoder;
  #begun: Buffer = Buffer.alloc(0);

  constructor(encoding: string) {
    this.#page = new TextDecoder(encoding);
  }

  take(bytes: Buffer): Buffer {
    const all = this.#begun.length > 0 ? Buffer.concat([this.#begun, bytes]) : bytes;
    const lastLine = binaryOf(all.subarray(Math.max(all.lastIndexOf("\n"), all.lastIndexOf("\r")) + 1));
    const whole = all.length - this.#lengthOfBegunCharacter(lastLine);
    this.#begun = all.subarray(whole);
    return this.#inUtf8(all.subarray(0, whole));
  }

  end(): Buffer {
    return this.#inUtf8(this.#begun);
  }

  #lengthOfBegunCharacter(line: string): number {
    const inUtf8 = BEGUN_UTF8_CHARACTER.exec(line)?.[0].length ?? 0;
    if (isUtf8(bytesOf(line.slice(0, line.length - inUtf8)))) return inUtf8;
    const inPage = line.split(UTF8_BESIDE_THE_PAGE).at(-1)!;
    return this.#page.decode(bytesOf(inPage)).endsWith("\ufffd") ? 1 : 0;
  }

  #inUtf8(bytes: Buffer): Buffer {
    if (isAscii(bytes)) return bytes;
    const binary = binaryOf(bytes);
    const read = isUtf8(bytes) ? this.#utf8(binary) : binary.replace(LINE, (line) => (isUtf8(bytesOf(line)) ? this.#utf8(line) : this.#mixed(line)));
    return read === binary ? bytes : bytesOf(read);
  }

  #utf8(binary: string): string {
    return binary.replace(LETTERS_IN_UTF8_OR_WORD_IN_THE_PAGE, (word) => (LETTERS_OF_ONE_ALPHABET.test(bytesOf(word).toString()) ? word : this.#fromPage(word)));
  }

  #mixed(line: string): string {
    let read = "";
    let from = 0;
    for (const { 0: text, index } of line.matchAll(UTF8_BESIDE_THE_PAGE)) {
      read += this.#fromPage(line.slice(from, index)) + text;
      from = index + text.length;
    }
    return read + this.#fromPage(line.slice(from));
  }

  #fromPage(binary: string): string {
    return binaryOf(Buffer.from(this.#page.decode(bytesOf(binary))));
  }
}
