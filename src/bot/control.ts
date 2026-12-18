import { existsSync, unlinkSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";

/** Windows uses a named pipe, which is not a file. */
const pipe = process.platform === "win32";

export type Route = (body: Record<string, unknown>) => Promise<unknown>;

/**
 * A local command line endpoint, of a bot or of the gateway: HTTP on a Unix socket readable only by its owner (in its
 * folder, or in the temporary folder when that path is too long), or on a named pipe on Windows. The `pots` command
 * talks to it. Tokens stay in this process.
 */
export class ControlServer {
  readonly #path: string;
  readonly #routes: Record<string, Route>;
  #server?: Server;

  constructor(path: string, routes: Record<string, Route>) {
    this.#path = path;
    this.#routes = routes;
  }

  async start(): Promise<void> {
    if (!pipe && existsSync(this.#path)) unlinkSync(this.#path);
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
          // A failure of a kind the caller acts on (such as "address") says so.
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
        // The socket is its owner's only from the moment it exists: the umask holds while listen() makes it.
        const umask = pipe ? undefined : process.umask(0o177);
        try {
          server.listen(this.#path, () => resolve());
        } finally {
          if (umask !== undefined) process.umask(umask);
        }
      });
      if (!pipe) await chmod(this.#path, 0o600);
    } catch (error) {
      // Nothing is left listening, or on disk, when the endpoint could not be made as it must be.
      server.close();
      if (!pipe && existsSync(this.#path)) unlinkSync(this.#path);
      throw error;
    }
    this.#server = server;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!pipe && existsSync(this.#path)) unlinkSync(this.#path);
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
}
