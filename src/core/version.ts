import { readFileSync } from "node:fs";

const PACKAGE = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; version: string; repository?: string | { url?: string } };

export const VERSION = PACKAGE.version;
export const PACKAGE_NAME = PACKAGE.name;

const REPOSITORY = /^(?:git\+)?(https:\/\/github\.com\/[^/]+\/[^/]+?)(?:\.git)?$/.exec(
  (typeof PACKAGE.repository === "string" ? PACKAGE.repository : PACKAGE.repository?.url) ?? "",
)?.[1];

export function changelogAt(version: string): string | undefined {
  return REPOSITORY && `${REPOSITORY}/blob/v${version}/CHANGELOG.md`;
}
