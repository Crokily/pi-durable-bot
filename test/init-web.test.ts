import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";

// pots init --browser from outside: the command prints the page's address, and the page's API makes the bot with a
// model that answered, as the page does it. The page's script itself is checked by hand in a browser.

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));

let model: FakeModel;
let home: string;
let init: ChildProcess;
let url: string;
let output = "";
let exited: Promise<number | null>;

beforeAll(async () => {
  model = await startFakeModel();
  home = mkdtempSync(join(tmpdir(), "pots-init-web-"));
  mkdirSync(join(home, "pi"));
  init = spawn(process.execPath, [POTS, "init", "--browser", "--no-service", "--no-chat"], {
    env: { ...process.env, POTS_HOME: home, PI_CODING_AGENT_DIR: join(home, "pi"), BROWSER: "true", NO_COLOR: "1", LC_ALL: "en_US.UTF-8" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  exited = new Promise((resolve) => init.once("exit", resolve));
  url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no address in: ${output}`)), 30_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const found = /http:\/\/127\.0\.0\.1:\d+\/[\w-]+\//.exec(output);
      if (found) {
        clearTimeout(timer);
        resolve(found[0]);
      }
    };
    init.stdout!.on("data", read);
    init.stderr!.on("data", read);
  });
}, 60_000);

afterAll(async () => {
  init?.kill();
  await model?.close();
  rmSync(home, { recursive: true, force: true });
});

/** A request as the page sends it, or with another Host header or body type. */
function call(path: string, options: { method?: string; body?: unknown; host?: string; type?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const target = new URL(path, url);
  return new Promise((resolve, reject) => {
    const req = request(
      target,
      { method: options.method ?? (options.body === undefined ? "GET" : "POST"), headers: { ...(options.host ? { host: options.host } : {}), ...(options.body === undefined ? {} : { "content-type": options.type ?? "application/json" }) } },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}
const json = async (path: string, body?: unknown) => {
  const result = await call(path, { body });
  return { status: result.status, ...(JSON.parse(result.body) as Record<string, unknown>) } as Record<string, unknown>;
};

describe("pots init --browser", { timeout: 60_000 }, () => {
  it("serves the page only at its address, to this computer's names, with a strict CSP", async () => {
    const page = await call("./");
    expect(page.status).toBe(200);
    expect(page.body).toContain('<script src="../kit/init/init.js" defer></script>');
    expect(page.headers["content-security-policy"]).toContain("script-src 'self'");
    expect((await call("/kit/init/init.js")).status).toBe(200);
    const icon = await call("/kit/init/icons/claude-color.svg");
    expect([icon.status, icon.headers["content-type"]]).toEqual([200, "image/svg+xml"]);
    expect((await call("/kit/init/icons/..%2Finit.js")).status).toBe(404);
    expect((await call("/nope/")).status).toBe(404);
    expect((await call("./", { host: "pots.example.com" })).status).toBe(421);
    expect((await call("./api/try", { body: { model: "x/y" }, type: "text/plain" })).status).toBe(415);
  });

  it("offers what pots init offers, in its words, and a bot only with a model that answered", async () => {
    const state = await json("./api/state");
    expect(state.status).toBe(200);
    const ai = state.ai as Record<string, { id: string }[]>;
    expect(ai.ready).toEqual([]);
    expect(ai.subscriptions.length).toBeGreaterThan(0);
    expect(ai.apiKey.length).toBeGreaterThan(0);
    expect(ai.local.map((server) => server.id)).toContain("ollama");
    const words = state.words as Record<string, string>;
    expect(words.whichAI).toBe("Which AI do you pay for?");
    expect(words.done).toBe("All done! You can close this window now.");
    expect(words.permission).toContain(userInfo().username);
    expect(await json("./api/login", { provider: "nope", way: "oauth" })).toEqual({ status: 400, error: "Unknown provider." });
    expect(await json("./api/create", { name: "Web Bot", model: "local/coworker" })).toEqual({ status: 400, error: "Choose a model that answers first." });
    expect(await json("./api/try", { model: "local/coworker" })).toMatchObject({ ok: false, error: expect.stringContaining("pi cannot use local/coworker") });
  });

  it("adds a local server to pi, tries its model, and makes the bot with it", async () => {
    const added = await json("./api/local", { server: "local", baseUrl: model.url, modelId: "coworker", contextWindow: 65_536 });
    expect(added).toEqual({ status: 200, ok: true, model: "local/coworker" });
    const models = JSON.parse(readFileSync(join(home, "pi", "models.json"), "utf8")) as { providers: Record<string, { models: unknown[] }> };
    expect(models.providers.local!.models).toEqual([{ id: "coworker", contextWindow: 65_536 }]);
    expect(await json("./api/create", { name: "", model: "local/coworker" })).toEqual({ status: 400, error: "Give it a name." });
    const made = await json("./api/create", { name: "Web Bot", model: "local/coworker" });
    expect(made).toMatchObject({ status: 200, ok: true, id: "web-bot", name: "Web Bot", next: expect.stringContaining("pots start") });
    expect(await exited).toBe(0);
    // As pots init makes it: the model that answered, no judge, and a first hello that says who made it, and how.
    const bot = JSON.parse(readFileSync(join(home, "bots", "web-bot", "bot.json"), "utf8")) as Record<string, unknown>;
    expect(bot).toMatchObject({ name: "Web Bot", model: "local/coworker", judge: "off" });
    expect(readFileSync(join(home, "bots", "web-bot", "first-wake.md"), "utf8")).toContain(`${userInfo().username} just created you with pots init on this computer`);
    expect(output).toContain("Set up Pots:");
  });
});
