import { existsSync } from "node:fs";
import { join } from "node:path";

export interface LauncherFiles {
  readonly vbs: string;
  readonly js: string;
}

export const launcherFiles = (bin: string, name: string): LauncherFiles => ({ vbs: join(bin, `${name}.vbs`), js: join(bin, `${name}.js`) });

/** VBScript is a Windows feature that can be missing, and is off by default in later versions: https://techcommunity.microsoft.com/blog/windows-itpro-blog/vbscript-deprecation-timelines-and-next-steps/4148301 */
export const hasVbscript = () => existsSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "vbscript.dll"));

export const JSCRIPT_ENGINE = "//E:JScript";

/** Without //E, wscript takes the engine from what .js is registered to, which can be an editor: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/wscript */
export const wscriptArguments = (launcher: string) => (launcher.endsWith(".js") ? `//Nologo ${JSCRIPT_ENGINE} "${launcher}"` : `"${launcher}"`);

/** https://learn.microsoft.com/en-us/windows/win32/taskschd/taskschedulerschema-enabled-settingstype-element */
export const taskIsOff = (oneByteOrUtf16: string) => /<Settings>.*<Enabled>false<\/Enabled>.*<\/Settings>/s.test(oneByteOrUtf16.replaceAll("\0", ""));

export const jscriptString = (text: string) => JSON.stringify(text).replace(/[^ -~]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
