import { posix } from "node:path";

const MAX_NAME = 120;
const MAX_EXTENSION = 12;

// What Windows refuses in a file name: https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file#naming-conventions
const REFUSED = /[\u0000-\u001f<>:"|?*]+/g;
const DEVICE = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i;

export function portableFileName(given: string, fallback: string): string {
  let name = posix.basename(given.replace(/\\/g, "/")).replace(REFUSED, "_").trim();
  if (name.length > MAX_NAME) {
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 && name.length - dot <= MAX_EXTENSION ? name.slice(dot) : "";
    name = name.slice(0, MAX_NAME - extension.length) + extension;
  }
  name = name.replace(/[. ]+$/, "");
  if (!name) return fallback;
  return DEVICE.test(name) ? `_${name}` : name;
}
