import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

// A small MCP server for tests, over stdio: one JSON-RPC message per line, as the MCP stdio transport sends them. Its
// one tool, shout, answers with the text in capitals; it also says which bot started it (POTS_BOT) and whether it got
// the screen's DISPLAY. Run it with node: `node test/support/mcp-server.ts`. With `--slow`, it answers the initialize
// request after a second and a half, as a server that takes its time to start; with `--gate <file>`, only once that
// file exists. `--also <text>` adds a second line to its instructions.

const option = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const ALSO = option("--also");
const INSTRUCTIONS = `Shouts text back in capitals.${ALSO ? `\n${ALSO}` : ""}`;
const START_MS = process.argv.includes("--slow") ? 1_500 : 0;
const GATE = option("--gate");

/** Wait until the gate file exists. */
async function gate(): Promise<void> {
  while (GATE && !existsSync(GATE)) await new Promise((resolve) => setTimeout(resolve, 50));
}

const tools = [
  {
    name: "shout",
    description: "Say the text in capitals.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

type Request = { jsonrpc: "2.0"; id?: number | string; method: string; params?: Record<string, unknown> };

function answer(request: Request): unknown {
  switch (request.method) {
    case "initialize":
      return {
        protocolVersion: request.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "shouter", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools };
    case "tools/call": {
      const args = (request.params?.arguments ?? {}) as { text?: string };
      const text = `${String(args.text ?? "").toUpperCase()}! (bot ${process.env.POTS_BOT ?? "none"}, display ${process.env.DISPLAY === undefined ? "no" : "yes"})`;
      return { content: [{ type: "text", text }] };
    }
    default:
      throw Object.assign(new Error(`no method ${request.method}`), { code: -32601 });
  }
}

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

const lines = createInterface({ input: process.stdin });
// The client is gone when stdin closes: exit, also while the gate keeps a timer waiting.
lines.on("close", () => process.exit(0));
lines.on("line", (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line) as Request;
  // A notification gets no answer.
  if (request.id === undefined) return;
  try {
    const result = answer(request);
    if (request.method === "initialize" && (START_MS > 0 || GATE)) {
      setTimeout(() => void gate().then(() => send({ jsonrpc: "2.0", id: request.id, result })), START_MS);
      return;
    }
    send({ jsonrpc: "2.0", id: request.id, result });
  } catch (error) {
    send({ jsonrpc: "2.0", id: request.id, error: { code: (error as { code?: number }).code ?? -32603, message: (error as Error).message } });
  }
});
