import { execFileSync as execDiag } from "node:child_process";
import { readdirSync as readdirDiag } from "node:fs";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { startFakeModel } from "./support/fake-model.ts";
import { BOT, pause, TestGateway, waitFor } from "./support/gateway.ts";
import { NpmRegistry } from "./support/npm-registry.ts";

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pots-extensions-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const providerCode = (provider: string) => `export default function (pi: any) {
  pi.registerProvider(${JSON.stringify(provider)}, {
    name: ${JSON.stringify(provider)},
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "$TEST_EXTENSION_KEY",
    api: "openai-completions",
    models: [{ type: "chat", id: "m1", name: "m1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
  });
}
`;

const providerExtension = (file: string, provider: string) => writeFileSync(file, providerCode(provider));

async function run(home: string, piDir: string): Promise<{ stdout: string; stderr: string }> {
  return await promisify(execFile)(process.execPath, [POTS, "login", "--list"], {
    cwd: root,
    env: { ...process.env, POTS_HOME: home, PI_CODING_AGENT_DIR: piDir, TEST_EXTENSION_KEY: "key", NO_COLOR: "1" },
  });
}

async function listed(home: string, piDir: string): Promise<string> {
  return (await run(home, piDir)).stdout;
}

describe("pi extensions for Pots", { timeout: 60_000 }, () => {
  it("loads the providers of the extensions in POTS_HOME/settings.json, and not those pi has installed", async () => {
    const piDir = join(root, "pi");
    mkdirSync(join(piDir, "extensions"), { recursive: true });
    providerExtension(join(piDir, "extensions", "global.ts"), "global-ext");
    const home = join(root, "pots");
    mkdirSync(join(home, "extensions"), { recursive: true });
    providerExtension(join(home, "extensions", "own.ts"), "own-ext");

    const without = await listed(home, piDir);
    expect(without).not.toContain("own-ext/m1");
    expect(without).not.toContain("global-ext/m1");

    writeFileSync(join(home, "settings.json"), JSON.stringify({ extensions: ["./extensions/own.ts"] }));
    const withOwn = await listed(home, piDir);
    expect(withOwn).toContain("own-ext/m1");
    expect(withOwn).not.toContain("global-ext/m1");
  });

  it("opens the models without extensions when settings.json cannot be read, and says why", async () => {
    const piDir = join(root, "pi-unreadable");
    mkdirSync(piDir, { recursive: true });
    const home = join(root, "pots-unreadable");
    mkdirSync(join(home, "extensions"), { recursive: true });
    providerExtension(join(home, "extensions", "own.ts"), "own-ext");
    writeFileSync(join(home, "settings.json"), `{ "extensions": ["./extensions/own.ts"], }`);

    const { stdout, stderr } = await run(home, piDir);
    expect(stdout).not.toContain("own-ext/m1");
    expect(stderr).toContain("settings.json is not valid JSON");
    expect(stderr).toContain("no pi extensions are loaded");
  });

  it("adds an extension to settings.json, as pots login adds pi-agy, only once it brought a provider, and says why it did not", async () => {
    const piDir = join(root, "pi-add");
    mkdirSync(piDir, { recursive: true });
    const home = join(root, "pots-add");
    mkdirSync(join(home, "extensions"), { recursive: true });
    providerExtension(join(home, "extensions", "good.ts"), "good-ext");
    writeFileSync(join(home, "extensions", "none.ts"), "export default function () {}\n");
    writeFileSync(join(home, "extensions", "broken.ts"), 'export default function () { throw new Error("broken on purpose"); }\n');
    const script = `
      const { addExtension, openModels } = await import(${JSON.stringify(new URL("../src/agent/models.ts", import.meta.url).href)});
      const models = await openModels();
      const results = [];
      for (const source of ["./extensions/broken.ts", "./extensions/none.ts", "./extensions/good.ts"]) {
        results.push(await addExtension(models, source).then((providers) => ({ providers }), (error) => ({ error: error.message })));
      }
      console.log(JSON.stringify(results));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root,
      env: { ...process.env, POTS_HOME: home, PI_CODING_AGENT_DIR: piDir, TEST_EXTENSION_KEY: "key", NO_COLOR: "1" },
    });
    const [broken, none, good] = JSON.parse(stdout.trim().split("\n").at(-1)!) as { providers?: string[]; error?: string }[];
    expect(broken!.error).toContain("broken on purpose");
    expect(none).toEqual({ error: "it brought no model provider" });
    expect(good).toEqual({ providers: ["good-ext"] });
    expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))).toEqual({ extensions: ["./extensions/good.ts"] });
  });

  it("loads an extension added to settings.json while the gateway runs, and a bot thinks with its provider", async () => {
    const model = await startFakeModel();
    const gateway = new TestGateway({ model });
    try {
      await gateway.start();
      mkdirSync(join(gateway.home, "extensions"), { recursive: true });
      writeFileSync(
        join(gateway.home, "extensions", "late.ts"),
        `export default function (pi: any) {
  pi.registerProvider("late-ext", {
    name: "late-ext",
    baseUrl: ${JSON.stringify(model.url)},
    apiKey: "fake",
    api: "openai-completions",
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    models: [{ type: "chat", id: "m1", name: "m1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  });
}
`,
      );
      const file = join(gateway.home, "settings.json");
      const settings = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
      writeFileSync(file, JSON.stringify({ ...settings, extensions: ["./extensions/late.ts"] }));
      await waitFor(() => gateway.output.some((line) => line.message === "pi extension loaded" && JSON.stringify(line.providers) === JSON.stringify(["late-ext"])), {
        what: "the gateway to load the extension",
      });

      const definition = join(gateway.botDir, "bot.json");
      writeFileSync(definition, JSON.stringify({ ...JSON.parse(readFileSync(definition, "utf8")), model: "late-ext/m1" }, null, 2));
      await waitFor(() => gateway.output.some((line) => line.bot === BOT && line.message === "definition applied" && line.model === "late-ext/m1"), { what: "the new model" });
      expect(gateway.output.some((line) => line.message === "applying bot.json failed")).toBe(false);
      gateway.say("general", "alice", "are you there?");
      await waitFor(() => gateway.sent().some((record) => record.text?.startsWith("ack:") === true), { what: "the answer" });
      expect(model.requests.some((request) => request.model === "m1")).toBe(true);
    } finally {
      await gateway.dispose();
      await model.close();
    }
  });

  it("loads an npm extension in the gateway and in a pots command that starts while the gateway installs it", async () => {
    const npm = await NpmRegistry.start([
      { name: "npm-ext", dependencies: { "npm-ext-part": "1.0.0" }, files: { "extensions/index.js": `import "npm-ext-part";\n${providerCode("npm-ext").replace(": any", "")}` } },
      { name: "npm-ext-part", files: { "index.js": "export {};\n" } },
    ]);
    const model = await startFakeModel();
    const env = { npm_config_registry: npm.url, npm_config_cache: join(root, "npm-cache"), TEST_EXTENSION_KEY: "key" };
    const gateway = new TestGateway({ model, env });
    try {
      await gateway.start();
      const part = npm.hold("npm-ext-part");
      writeFileSync(join(gateway.home, "settings.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(gateway.home, "settings.json"), "utf8")), extensions: ["npm:npm-ext"] }));
      const began = Date.now();
      await waitFor(part.asked, { what: "the gateway's install" }).catch(async (error: Error) => {
        const list = process.platform === "win32" ? execDiag("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|npm|cmd' } | ForEach-Object { \"$($_.ProcessId) <- $($_.ParentProcessId) $($_.CreationDate.ToString('HH:mm:ss')) $($_.CommandLine)\" }"], { encoding: "utf8" }).split("\n").map((l) => l.slice(0, 260)) : [];
        const seen = readdirDiag(gateway.home, { recursive: true }).map(String).filter((f) => /extension|npm|settings/.test(f) && !/node_modules.*node_modules/.test(f)).slice(0, 40);
        await pause(20_000);
        throw new Error(`WHY ${JSON.stringify({ after: Date.now() - began, asked: npm.asked, later: part.asked(), output: gateway.output.map((l) => JSON.stringify(l).slice(0, 300)), settings: readFileSync(join(gateway.home, "settings.json"), "utf8"), seen, list })} ${error.message}`);
      });
      const list = gateway.run(["login", "--list"], { env: { ...env, PI_CODING_AGENT_DIR: join(gateway.home, "pi") } });
      await Promise.race([list, pause(8_000)]);
      part.release();
      expect((await list).stdout).toContain("npm-ext/m1");
      await waitFor(() => gateway.output.some((line) => /pi extension/.test(String(line.message))), { what: "the gateway to load the extension" });
      expect(gateway.output.filter((line) => /pi extension/.test(String(line.message)))).toMatchObject([{ message: "pi extension loaded", providers: ["npm-ext"] }]);
    } finally {
      await gateway.dispose();
      await model.close();
      await npm.close();
    }
  });
});
