import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

/** The words of each license that must go with a copy of the code: https://spdx.org/licenses/ */
const TERMS: Readonly<Record<string, RegExp>> = {
  MIT: /Permission is hereby granted, free of charge.*THE SOFTWARE IS PROVIDED .AS IS./s,
  ISC: /Permission to use, copy, modify, and(?:\/or)? distribute this software.*THE SOFTWARE IS PROVIDED .AS IS./s,
  "Apache-2.0": /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION.*END OF TERMS AND CONDITIONS/s,
};

/** A bundler gives a module that it adds itself an ID that starts with \0: https://rollupjs.org/plugin-development/#conventions */
export function packageFolder(moduleId: string): string {
  const name = "(?:@[^\\\\/]+[\\\\/])?[^\\\\/]+";
  const own = new RegExp(`^\\0(${name})/`).exec(moduleId)?.[1];
  const folder = own === undefined ? new RegExp(`^.*[\\\\/]node_modules[\\\\/]${name}(?=[\\\\/])`).exec(moduleId)?.[0] : join(NODE_MODULES, ...own.split("/"));
  if (folder === undefined) throw new Error(`Cannot tell whose code ${JSON.stringify(moduleId)} is, so not which license goes with it.`);
  return folder;
}

export function licenseOf(folder: string): string {
  const { name, version, license } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name: string; version: string; license?: string };
  const about = `${name} ${version} (${license})`;
  const terms = TERMS[license ?? ""];
  if (!terms) throw new Error(`${about}: scripts/licenses.ts does not know this license. See what a copy of the code must carry, and add its words there.`);
  const texts = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /licen[cs]e|notice|copying/i.test(entry.name))
    .map((entry) => readFileSync(join(folder, entry.name), "utf8").trim());
  if (!texts.some((text) => terms.test(text) && /copyright/i.test(text))) throw new Error(`${about}: its folder ${folder.split(sep).join("/")} does not have the whole license, which must go with its code. Keep the code out of the bundle, or add the whole text.`);
  return [about, ...texts].join("\n\n");
}
