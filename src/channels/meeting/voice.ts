import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Voice = (sentence: string, message: string) => Promise<Buffer>;

export class NoSound extends Error {}

const COMMAND_MS = 60_000;

function run(command: string, args: readonly string[] | undefined, input: string | Buffer, env: NodeJS.ProcessEnv): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args ?? [], { shell: args === undefined, env, timeout: COMMAND_MS, windowsHide: true });
    const out: Buffer[] = [];
    let error = "";
    child.stdout.on("data", (data: Buffer) => out.push(data));
    child.stderr.on("data", (data: Buffer) => (error = (error + String(data)).slice(-500)));
    child.on("error", reject);
    child.on("close", (code, signal) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${signal ? `it did not end within ${COMMAND_MS / 1_000} s` : `exit code ${code}`}${error.trim() ? `: ${error.trim()}` : ""}`)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const intoFile = (make: (file: string, sentence: string, message: string) => Promise<unknown>): Voice => async (sentence, message) => {
  const dir = await mkdtemp(join(tmpdir(), "pots-voice-"));
  try {
    const file = join(dir, "sentence.wav");
    await make(file, sentence, message);
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// `say` leaves out what its voice cannot read, so each text gets a voice of its language: https://developer.apple.com/documentation/avfaudio/avspeechsynthesisvoice/init(language:)
const VOICES = `ObjC.import("AppKit"); ObjC.import("NaturalLanguage"); ObjC.import("AVFoundation");
const env = (name) => ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey(name)) ?? "";
const short = (language) => String(language).split(/[-_]/)[0];
const own = short(ObjC.unwrap($.NSSpeechSynthesizer.attributesForVoice($.NSSpeechSynthesizer.defaultVoice).objectForKey("VoiceLocaleIdentifier")));
const voice = (text, sure) => {
  if (!text.trim()) return {};
  const reader = $.NLLanguageRecognizer.alloc.init;
  reader.processString(text);
  const [language, chance] = Object.entries(ObjC.deepUnwrap(reader.languageHypothesesWithMaximum(3)) ?? {}).sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!language || chance < sure || short(language) === own) return {};
  const best = $.AVSpeechSynthesisVoice.voiceWithLanguage(language);
  if (best.isNil()) return { language };
  const [name, locale] = [ObjC.unwrap(best.name), ObjC.unwrap(best.language).replace("_", "-")];
  const known = ObjC.deepUnwrap($.NSSpeechSynthesizer.availableVoices).map((id) => {
    const about = $.NSSpeechSynthesizer.attributesForVoice(id);
    return { id, name: ObjC.unwrap(about.objectForKey("VoiceName")), locale: String(ObjC.unwrap(about.objectForKey("VoiceLocaleIdentifier"))).replace("_", "-") };
  }).filter((each) => each.locale === locale);
  return { language, id: (known.find((each) => each.name.startsWith(name)) ?? known[0])?.id };
};
JSON.stringify({ latin: voice(env("POTS_LATIN"), 0.9), other: voice(env("POTS_OTHER"), 0) });`;

interface MacVoice {
  readonly language?: string;
  readonly id?: string;
}

const OTHER_LETTERS = /(?!\p{Script=Latin})\p{L}/u;

async function macVoices(message: string, env: NodeJS.ProcessEnv): Promise<{ readonly latin: MacVoice; readonly other: MacVoice }> {
  const only = (keep: (char: string) => boolean) => [...message].map((char) => (keep(char) ? char : " ")).join("").slice(0, 2_000);
  const texts = { POTS_LATIN: only((char) => /[\p{Script=Latin}\p{M}'’]/u.test(char)), POTS_OTHER: only((char) => OTHER_LETTERS.test(char) || /\p{M}/u.test(char)) };
  try {
    return JSON.parse(String(await run("osascript", ["-l", "JavaScript", "-e", VOICES], "", { ...env, ...texts }))) as { latin: MacVoice; other: MacVoice };
  } catch {
    return { latin: {}, other: {} };
  }
}

function macVoice(env: NodeJS.ProcessEnv): Voice {
  let last: { readonly message: string; readonly voices: ReturnType<typeof macVoices> } | undefined;
  return intoFile(async (file, sentence, message) => {
    if (last?.message !== message) last = { message, voices: macVoices(message, env) };
    const { latin, other } = await last.voices;
    const { language, id } = OTHER_LETTERS.test(sentence) ? other : latin;
    if (language && !id && OTHER_LETTERS.test(sentence)) throw new Error(`this Mac has no voice for the language "${language}"; macOS can download one in System Settings > Accessibility, where the voice for spoken content is chosen`);
    await run("say", [...(id ? ["-v", id] : []), "-o", file, "--file-format=WAVE", "--data-format=LEI16@24000", "--", sentence], "", env);
  });
}

const SAPI = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Speech; [Console]::InputEncoding = [Text.Encoding]::UTF8; $v = New-Object System.Speech.Synthesis.SpeechSynthesizer; $v.SetOutputToWaveFile($env:POTS_VOICE_FILE); $v.Speak([Console]::In.ReadToEnd()); [Console]::Out.Write($v.Voice.Name); $v.Dispose()`;

const windowsVoice = (env: NodeJS.ProcessEnv): Voice =>
  intoFile(async (file, sentence) => {
    const name = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", SAPI], sentence, { ...env, POTS_VOICE_FILE: file });
    const wav = await readFile(file);
    if (wav.readUInt32LE(wav.indexOf("data") + 4) === 0) throw new NoSound(`${String(name)}, the voice of this computer, has no sound for these words`);
  });

export function voiceOf(command: string | undefined, env: NodeJS.ProcessEnv, platform = process.platform): Voice | undefined {
  if (command !== undefined)
    return async (sentence) => {
      const sound = await run(command, undefined, sentence, env);
      if (sound.length === 0) throw new NoSound("it wrote no sound to stdout");
      return sound;
    };
  if (platform === "darwin") return macVoice(env);
  if (platform === "win32") return windowsVoice(env);
  return undefined;
}

export async function transcribed(command: string, wav: Buffer, env: NodeJS.ProcessEnv): Promise<string> {
  return (await run(command, undefined, wav, env)).toString("utf8").trim();
}

const SHORTEST = 12;
const CLAUSE = 24;

const width = (text: string): number => [...text].reduce((sum, char) => sum + (/[\u2e80-\uffef]/.test(char) ? 2 : 1), 0);

const SCRIPTS = [
  "[\\p{sc=Hiragana}\\p{sc=Katakana}ー]",
  ..."Latin Han Hangul Cyrillic Greek Arabic Hebrew Devanagari Bengali Gurmukhi Gujarati Oriya Tamil Telugu Kannada Malayalam Sinhala Thai Lao Khmer Myanmar Georgian Armenian Ethiopic".split(" ").map((name) => `\\p{sc=${name}}`),
];
const ANY_OTHER_SCRIPT = `[\\p{L}--[${SCRIPTS.join("")}]]`;

export function wordsByScript(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const letter of [...SCRIPTS, ANY_OTHER_SCRIPT]) {
    const words = text.match(new RegExp(`${letter}[${letter}\\p{M}'’]*`, "gv"));
    if (words) found.set(letter, words.join(" "));
  }
  return found;
}

const LONGER_THAN_A_NOISE = 40;

export function longEnough(words: string): string {
  let out = "";
  for (const char of `${words} `.repeat(LONGER_THAN_A_NOISE)) if (width(out) < LONGER_THAN_A_NOISE) out += char;
  return out;
}

function add(out: string[], text: string): void {
  const part = text.replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(part)) return;
  const last = out.at(-1);
  if (last !== undefined && out.length > 1 && width(last) < SHORTEST) out[out.length - 1] = `${last} ${part}`;
  else out.push(part);
}

const comparable = (words: string) =>
  words
    .toLowerCase()
    .replace(/[.,!?;:…]+(?=\s|$)/gu, "")
    .replace(/(?<!\p{Nd})[，。！？、；：…]+|[，。！？、；：…]+(?!\p{Nd})/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/(?<=[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}]) | (?=[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}])/gu, "")
    .trim();

export const sameWords = (a: string, b: string): boolean => comparable(a) === comparable(b);

export function sentences(text: string): string[] {
  const spoken = text
    .replace(/```(\w*\n)?/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>|]+/g, " ");
  const out: string[] = [];
  for (const [sentence] of spoken.matchAll(/[^。！？!?；;\n.]+(?:\.(?!\s|$)[^。！？!?；;\n.]*)*[。！？!?；;.\n]*/g)) {
    let part = "";
    for (const clause of sentence.split(/(?<=[，、：—])|(?<=[,:]\s)/)) {
      part += clause;
      if (width(part) >= CLAUSE) {
        add(out, part);
        part = "";
      }
    }
    add(out, part);
  }
  return out;
}
