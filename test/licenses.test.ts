import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { licenseOf, packageFolder } from "../scripts/licenses.ts";

const work = mkdtempSync(join(tmpdir(), "pots-licenses-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const MIT = 'Copyright (c) 2026 Ada\n\nPermission is hereby granted, free of charge, to any person […]\n\nTHE SOFTWARE IS PROVIDED "AS IS"';
const APACHE_HEADER = 'Copyright 2023 Ada\n\nLicensed under the Apache License, Version 2.0 (the "License"); you may obtain a copy at\n\n    http://www.apache.org/licenses/LICENSE-2.0';
const APACHE = "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION\n\n[…]\n\nEND OF TERMS AND CONDITIONS";

function folder(name: string, license: string | undefined, files: Readonly<Record<string, string>>): string {
  const made = join(work, name);
  mkdirSync(made);
  writeFileSync(join(made, "package.json"), JSON.stringify({ name, version: "1.0.0", license }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(made, file), text);
  return made;
}

it("takes the license of a package with every notice beside it", () => {
  const files = { "License.txt": MIT, "THIRD-PARTY-LICENSE": "Copyright (c) 2020 Grace", "NOTICE.md": "Ada's notice", "README.md": "Ada's readme" };
  const text = licenseOf(folder("whole", "MIT", files));
  expect(text).toMatch(/^whole 1\.0\.0 \(MIT\)\n\n/);
  for (const [file, holds] of Object.entries(files)) expect(text.includes(holds), file).toBe(file !== "README.md");
  expect(licenseOf(folder("apache", "Apache-2.0", { LICENSE: `${APACHE}\n\nCopyright 2023 Ada` }))).toContain(APACHE);
});

it.each([
  ["no-file", "MIT", {}, /does not have the whole license/],
  ["only-a-link", "Apache-2.0", { LICENSE: APACHE_HEADER }, /does not have the whole license/],
  ["nobody", "MIT", { LICENSE: MIT.replace(/^Copyright.*/, "") }, /does not have the whole license/],
  ["other", "GPL-3.0-only", { LICENSE: "Copyright Ada" }, /does not know this license/],
  ["none", undefined, { LICENSE: MIT }, /does not know this license/],
])("refuses the package %s", (name, license, files, why) => {
  expect(() => licenseOf(folder(name, license, files))).toThrow(why);
});

it("finds the package of each module, also of what the bundler adds itself", () => {
  const modules = fileURLToPath(new URL("../node_modules", import.meta.url));
  expect(packageFolder(join(modules, "effect", "dist", "index.js"))).toBe(join(modules, "effect"));
  expect(packageFolder(join(modules, "@effect", "platform-node", "dist", "a.js"))).toBe(join(modules, "@effect", "platform-node"));
  expect(packageFolder(join(modules, "a", "node_modules", "b", "index.js"))).toBe(join(modules, "a", "node_modules", "b"));
  expect(packageFolder("\0rolldown/runtime.js")).toBe(join(modules, "rolldown"));
  expect(() => packageFolder("\0helper")).toThrow(/Cannot tell whose code/);
});
