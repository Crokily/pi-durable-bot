import { spawnSync } from "node:child_process";

export type Language = "en" | "zh" | "pt";

export function systemLanguage(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const set = (value: string | undefined) => (value?.trim() ? value.trim() : undefined);
  const posix = set(env.LC_ALL) ?? set(env.LC_MESSAGES);
  if (posix) return posix;
  if (platform === "darwin") {
    // A list such as ( "zh-Hans-CN", "en-AU" ).
    const listed = run("defaults", ["read", "-g", "AppleLanguages"]);
    const first = /"?([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)"?/.exec(listed.replace(/^\s*\(/, ""))?.[1];
    if (first) return first;
  }
  if (platform === "win32") {
    const name = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write([Globalization.CultureInfo]::CurrentUICulture.Name)"]).trim();
    if (name) return name;
    return Intl.DateTimeFormat().resolvedOptions().locale;
  }
  return set(env.LANG);
}

export function languageOf(tag: string | undefined): Language {
  const code = (tag ?? "").toLowerCase().split(/[-_.@]/)[0];
  return code === "zh" ? "zh" : code === "pt" ? "pt" : "en";
}

let cached: Language | undefined;

export function language(): Language {
  cached ??= languageOf(systemLanguage());
  return cached;
}

function run(command: string, args: string[]): string {
  try {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 ? result.stdout : "";
  } catch {
    return "";
  }
}
