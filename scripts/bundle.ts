import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { rolldown } from "rolldown";
import { licenseOf, packageFolder } from "./licenses.ts";

const dist = realpathSync.native(process.argv[2] ?? "dist");
const cli = join(dist, "cli");

const build = await rolldown({
  input: ["pots", "place", "pots-cmd"].map((name) => join(cli, `${name}.js`)),
  platform: "node",
  external: [/^@earendil-works\//, "../main.js"],
  treeshake: { moduleSideEffects: [{ test: /[\\/]node_modules[\\/]remend[\\/]/, sideEffects: false }] },
});
const { output } = await build.write({ dir: cli, cleanDir: true, chunkFileNames: "[name]-[hash].js" });
const modules = output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : []));

const looksBesideItself = /\b(?:import\.meta\.(?:url|dirname|filename)|__dirname|__filename|require\.resolve)\b/;
const misplaced = modules.filter((file) => existsSync(file) && dirname(dirname(file)) !== dist && looksBesideItself.test(readFileSync(file, "utf8")));
if (misplaced.length > 0) throw new Error(`These modules find files by their own path, which the bundle in ${cli} changes. Load them from outside it:\n${misplaced.join("\n")}`);

const packages = [...new Set(modules.filter((id) => !id.startsWith(`${dist}${sep}`)).map(packageFolder))].sort();
writeFileSync(join(cli, "LICENSES.txt"), `The files in this folder hold code of these packages.\n\n${packages.map(licenseOf).join(`\n\n${"-".repeat(80)}\n\n`)}\n`);

console.log(`${relative(process.cwd(), cli)}: ${modules.length} modules in ${output.length} files`);
