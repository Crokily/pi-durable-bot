import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isNewer, SEMVER } from "../src/core/release.ts";

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const released = SEMVER.exec((JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version);
if (!released) throw new Error("package.json has no version such as 0.9.16");
const [, major, minor, patch] = released;
const version = `${major}.${minor}.${Number(patch) + 1}-next.${git("rev-list", "--count", "HEAD")}.g${git("rev-parse", "--short=7", "HEAD")}`;
const published = process.argv[2] || undefined;
if (published && !isNewer(version, published)) {
  console.log(`npm's next is ${published}, and ${version} is not newer: nothing to publish.`);
} else {
  console.log(`The experimental build of this commit: ${version}${published ? `, after ${published}` : ""}.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
}
