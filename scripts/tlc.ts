import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownTempFolder } from "./checks.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const specDir = join(root, "spec");
const jar = process.env.TLA2TOOLS ?? join(root, ".tla", "tla2tools.jar");
if (!existsSync(jar)) {
  console.error(`no tla2tools.jar at ${jar}. Download it from https://github.com/tlaplus/tlaplus/releases, or set TLA2TOOLS.`);
  process.exit(2);
}
const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";

const only = process.argv[2];
const configs = readdirSync(specDir)
  .filter((file) => file.endsWith(".cfg") && (!only || file === only || file.split(".")[0] === only))
  .sort();
if (configs.length === 0) {
  console.error(`no configuration for ${only ?? "any model"} in ${specDir}`);
  process.exit(2);
}

ownTempFolder("tlc-");
const letASignalEndTheRun = () => new Promise((resolve) => setImmediate(resolve));
let failed = 0;
for (const config of configs) {
  const model = `${config.split(".")[0]}.tla`;
  const meta = mkdtempSync(join(tmpdir(), "states-"));
  const started = Date.now();
  const result = spawnSync(
    java,
    ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "auto", "-cleanup", "-metadir", meta, "-config", config, model],
    { cwd: specDir, encoding: "utf8" },
  );
  rmSync(meta, { recursive: true, force: true });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status === 0) {
    const states = /(\d[\d,]*) distinct states found, 0 states left on queue\.\n(?!.*distinct states found)/s.exec(output)?.[1] ?? "?";
    console.log(`ok    ${config}: ${states} distinct states, ${seconds} s`);
  } else {
    failed++;
    console.log(`FAIL  ${config} (exit ${result.status ?? result.error?.message}), ${seconds} s\n${output}`);
  }
  await letASignalEndTheRun();
}
process.exit(failed > 0 ? 1 : 0);
