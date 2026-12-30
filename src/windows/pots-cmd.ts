import { lstatSync, symlinkSync, unlinkSync } from "node:fs";
import { win32 } from "node:path";

export const ascii = (text: string) => /^[\x00-\x7f]*$/.test(text);

function nameInAscii(file: string, bin: string, junction: string): string {
  const fromBin = win32.relative(bin, file);
  if (ascii(file) && !fromBin.startsWith(`${junction}\\`)) return file;
  if (ascii(fromBin)) return `%~dp0${fromBin}`;
  const link = win32.join(bin, junction);
  try {
    if (lstatSync(link, { throwIfNoEntry: false })) unlinkSync(link);
    symlinkSync(win32.dirname(file), link, "junction");
  } catch {
    return file;
  }
  return `%~dp0${junction}\\${win32.basename(file)}`;
}

/** cmd reads a batch file in the code page of its console, and code pages agree only on ASCII: https://learn.microsoft.com/en-us/windows/win32/intl/code-pages */
export function potsCmd(bin: string, node: string, entry: string): string {
  return `@"${nameInAscii(node, bin, "pots-node")}" "${nameInAscii(entry, bin, "pots-cli")}" %*\r\n`;
}
