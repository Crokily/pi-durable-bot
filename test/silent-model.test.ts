import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { modelRef, openModels } from "../src/agent/models.ts";

let dir: string;
let server: WebSocketServer;

beforeEach(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = `${part({ alg: "none" })}.${part({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } })}.signature`;
  dir = mkdtempSync(join(tmpdir(), "pots-silent-model-"));
  mkdirSync(join(dir, "pi"));
  writeFileSync(join(dir, "pi", "models.json"), JSON.stringify({ providers: { "openai-codex": { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: token } } }));
  writeFileSync(join(dir, "pi", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 1_000 }));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "pi"));
  vi.stubEnv("PI_OFFLINE", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

it("a ChatGPT answer that stops halfway on an open WebSocket ends as a failure that the bot tries again, after pi's httpIdleTimeoutMs", async () => {
  server.on("connection", (socket) => socket.on("message", () => socket.send(JSON.stringify({ type: "response.created", response: { id: "resp_1" } }))));
  const models = await openModels();
  const { provider, modelId } = modelRef("openai-codex/gpt-6.2-sol");
  const answer = await models.completeSimple(models.getModel(provider, modelId)!, { messages: [{ role: "user", content: "Say OK.", timestamp: Date.now() }] });
  expect(answer).toMatchObject({ stopReason: "error", errorMessage: "WebSocket idle timeout after 1000ms" });
  expect(isRetryableAssistantError(answer)).toBe(true);
});
