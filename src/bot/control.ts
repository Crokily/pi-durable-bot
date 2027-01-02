import { existsSync, unlinkSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { NotMade } from "../agent/app-calls.ts";

const usesNamedPipe = process.platform === "win32";

export type Route = (body: Record<string, unknown>) => Promise<unknown>;

export class ControlServer {
  readonly #path: string;
  readonly #routes: Record<string, Route>;
  #server?: Server;

  constructor(path: string, routes: Record<string, Route>) {
    this.#path = path;
    this.#routes = routes;
  }

  async start(): Promise<void> {
    if (!usesNamedPipe && existsSync(this.#path)) unlinkSync(this.#path);
    const server = createServer((request, response) => {
      void (async () => {
        let status = 200;
        let payload: unknown;
        try {
          const route = this.#routes[`${request.method} ${request.url}`];
          if (!route) {
            status = 404;
            throw new Error(`unknown command ${request.method} ${request.url}`);
          }
          payload = { ok: true, result: (await route(await readJson(request))) ?? null };
        } catch (error) {
          if (status === 200) status = 400;
          const code = (error as { controlCode?: unknown } | undefined)?.controlCode;
          payload = { ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof code === "string" ? { code } : {}) };
        }
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      })();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        // A new socket file has all permissions but those the umask turns off: https://man7.org/linux/man-pages/man7/unix.7.html
        const umask = usesNamedPipe ? undefined : process.umask(0o177);
        try {
          server.listen(this.#path, () => resolve());
        } finally {
          if (umask !== undefined) process.umask(umask);
        }
      });
      if (!usesNamedPipe) await chmod(this.#path, 0o600);
    } catch (error) {
      server.close();
      if (!usesNamedPipe && existsSync(this.#path)) unlinkSync(this.#path);
      throw error;
    }
    this.#server = server;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!usesNamedPipe && existsSync(this.#path)) unlinkSync(this.#path);
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new NotMade((error as Error).message);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new NotMade("the body must be a JSON object");
  return body as Record<string, unknown>;
}
