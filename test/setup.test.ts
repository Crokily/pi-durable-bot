import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gatewayPipe } from "../src/core/home.ts";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";

// The setup page from outside, against a real gateway: pots init asks the gateway's control endpoint for a link, and the
// browser makes the bot on the page; the gateway writes its folder and starts it at once, in its own process.

let model: FakeModel;
let gateway: TestGateway;

beforeAll(async () => {
  model = await startFakeModel();
  gateway = new TestGateway({ model });
  writeFileSync(join(gateway.home, "settings.json"), JSON.stringify({ publicUrl: "https://pages.example.test/" }));
  await gateway.start();
}, 60_000);

afterAll(async () => {
  await gateway?.dispose();
  await model?.close();
});

/** A request to the gateway's control endpoint. */
function control(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const socket = process.platform === "win32" ? gatewayPipe(Number(readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim())) : join(gateway.home, "gateway.sock");
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: payload ? { "content-type": "application/json" } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const port = () => (JSON.parse(readFileSync(join(gateway.home, "settings.json"), "utf8")) as { pagePort: number }).pagePort;

/** The browser on this computer. */
function page(method: string, path: string, options: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; json: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { origin: `http://127.0.0.1:${port()}` };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.cookie) headers.cookie = options.cookie;
    const req = request({ host: "127.0.0.1", port: port(), method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown = {};
        try {
          json = JSON.parse(text);
        } catch {
          // HTML
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

describe("the setup page", { timeout: 120_000 }, () => {
  it("makes a bot that the gateway starts at once", async () => {
    const link = await control("POST", "/setup/link", { local: true, language: "pt" });
    expect(link.status).toBe(200);
    expect(link.body.result).toMatchObject({ via: "local", url: expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:${port()}/i/[A-Za-z0-9_-]{24}/$`)) });
    const path = new URL(link.body.result.url).pathname;
    expect((await page("GET", path)).status).toBe(200);
    const start = await page("POST", `${path}start`, { body: {} });
    expect(start.json).toMatchObject({ ok: true, login: expect.any(String) });
    const cookie = String(start.headers["set-cookie"]).split(";")[0]!;
    // The login link it made is the setup store's, at /g/ of the same server.
    expect((await page("GET", `/g/${start.json.login}/state`)).json).toMatchObject({ state: "open" });
    expect((await page("POST", `${path}try`, { body: { model: "fake/coworker" }, cookie })).json).toMatchObject({ ok: true, model: "fake/coworker" });
    const made = await page("POST", `${path}create`, { body: { name: "Ada" }, cookie });
    expect(made.json).toMatchObject({ ok: true, bot: { id: "ada", name: "Ada" }, chat: expect.stringMatching(/^\.\.\/\.\.\/c\/[A-Za-z0-9_-]{24}\/$/), handoff: expect.any(String) });
    // It runs now, with no wait for the gateway's next scan, and greets in the language of the page.
    expect(gateway.pots("status")).toMatch(/^ada: Ada, fake\/coworker, /m);
    // The bot takes its first wake from first-wake.md; it greets in the language of the page.
    await waitFor(() => model.requests.some((each) => JSON.stringify(each).includes("This computer is set to Brazilian Portuguese")), { what: "the new bot's first wake" });
    // The page moves to the bot's chat link with the hand-off code, in one step, and talks in the bot's terminal DM.
    const chat = new URL(made.json.chat, `http://127.0.0.1${path}`).pathname;
    const chatStart = await page("POST", `${chat}start`, { body: { handoff: made.json.handoff } });
    expect(chatStart.json).toMatchObject({ ok: true });
    const chatCookie = String(chatStart.headers["set-cookie"]).split(";")[0]!;
    const state = await page("GET", `${chat}state`, { cookie: chatCookie });
    expect(state.json).toMatchObject({ ok: true, status: { running: true, channels: ["terminal"] } });
    expect((await page("POST", `${chat}send`, { body: { id: "first", text: "Olá, Ada" }, cookie: chatCookie })).json).toMatchObject({ ok: true });
    await waitFor(() => model.requests.some((each) => JSON.stringify(each).includes("Olá, Ada")), { what: "the message from the chat page" });
    // The bot made the link: pots page list shows it.
    expect(gateway.pots("page", "list", "--bot", "ada")).toContain("/c/");
  });
});
