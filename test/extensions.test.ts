import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

// The pi extensions Pots loads for their model providers: only those in POTS_HOME/settings.json's "extensions", never the
// ones pi itself has installed. Seen from outside, in `pots login --list`.

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pots-extensions-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An extension that registers a provider with one model, whose key is set in the environment. */
function providerExtension(file: string, provider: string): void {
  writeFileSync(
    file,
    `export default function (pi: any) {
  pi.registerProvider(${JSON.stringify(provider)}, {
    name: ${JSON.stringify(provider)},
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "$TEST_EXTENSION_KEY",
    api: "openai-completions",
    models: [{ type: "chat", id: "m1", name: "m1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
  });
}
`,
  );
}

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
});
