import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { rolldown } from "rolldown";

const dist = resolve(process.argv[2] ?? "dist");
const cli = join(dist, "cli");

const build = await rolldown({
  input: ["pots", "place", "pots-cmd"].map((name) => join(cli, `${name}.js`)),
  platform: "node",
  external: [/^@earendil-works\//, "../main.js"],
});
const { output } = await build.write({ dir: cli, cleanDir: true, chunkFileNames: "[name]-[hash].js" });
const modules = output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : [])).filter(existsSync);

const looksBesideItself = /\b(?:import\.meta\.(?:url|dirname|filename)|__dirname|__filename|require\.resolve)\b/;
const misplaced = modules.filter((file) => dirname(dirname(file)) !== dist && looksBesideItself.test(readFileSync(file, "utf8")));
if (misplaced.length > 0) throw new Error(`These modules find files by their own path, which the bundle in ${cli} changes. Load them from outside it:\n${misplaced.join("\n")}`);

const packages = new Set(modules.filter((file) => file.includes(`${sep}node_modules${sep}`)).map((file) => /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/.exec(file)![0]));
const licenses = [...packages].sort().map((folder) => {
  const { name, version, license } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name: string; version: string; license: string };
  const texts = readdirSync(folder).filter((file) => /^(?:licen[cs]e|notice)/i.test(file));
  if (texts.length === 0) console.warn(`${name} has no license file`);
  return [`${name} ${version} (${license})`, ...texts.map((file) => readFileSync(join(folder, file), "utf8").trim())].join("\n\n");
});
writeFileSync(join(cli, "LICENSES.txt"), `The files in this folder hold code of these packages.\n\n${licenses.join(`\n\n${"-".repeat(80)}\n\n`)}\n`);

console.log(`${relative(process.cwd(), cli)}: ${modules.length} modules in ${output.length} files`);
