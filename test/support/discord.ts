import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  auth: string | undefined;
  type: string | undefined;
}

export class Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Record<string, string>;

  constructor(status: number, body?: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

type Answer = (request: FakeRequest, match: RegExpExecArray) => unknown;

export class FakeDiscord {
  readonly requests: FakeRequest[] = [];
  identifies = 0;
  port?: number;
  heartbeat = 41_250;
  guilds: string[] = [];
  onReady?: () => void;
  resumes = 0;
  refusesHandshakes = 0;
  readonly #routes: { method: string; path: RegExp; answer: Answer }[] = [];
  readonly #server: Server;
  readonly #gateway: WebSocketServer;
  #socket?: WebSocket;
  #sequence = 0;
  readonly #sent: { op: 0; t: string; s: number; d: unknown }[] = [];

  private constructor(server: Server) {
    this.#server = server;
    this.#gateway = new WebSocketServer({ server, path: "/gateway", verifyClient: () => this.refusesHandshakes-- <= 0 });
    this.#gateway.on("connection", (socket) => this.#connected(socket));
  }

  static async start(): Promise<FakeDiscord> {
    let fake: FakeDiscord | undefined;
    const server = createServer((request, response) => void fake!.#http(request, response));
    fake = new FakeDiscord(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  get #origin(): string {
    return `127.0.0.1:${this.port ?? (this.#server.address() as AddressInfo).port}`;
  }

  get api(): string {
    return `http://${this.#origin}/api`;
  }

  route(method: string, path: string, answer: Answer): void {
    this.#routes.unshift({ method, path: new RegExp(`^${path}$`), answer });
  }

  requested(method: string, path: string): FakeRequest[] {
    const pattern = new RegExp(`^${path}$`);
    return this.requests.filter((request) => request.method === method && pattern.test(request.path));
  }

  dispatch(t: string, d: unknown): void {
    const packet = { op: 0, t, s: ++this.#sequence, d } as const;
    this.#sent.push(packet);
    this.#send(packet);
  }

  invalidSession(): void {
    this.#send({ op: 9, d: false });
  }

  cut(code?: number): void {
    for (const client of this.#gateway.clients) code === undefined ? client.terminate() : client.close(code);
  }

  get open(): number {
    return this.#gateway.clients.size;
  }

  async close(): Promise<void> {
    for (const client of this.#gateway.clients) client.terminate();
    this.#gateway.close();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #send(payload: unknown): void {
    if (!this.#socket) throw new Error("no gateway client");
    this.#socket.send(JSON.stringify(payload));
  }

  #connected(socket: WebSocket): void {
    this.#socket = socket;
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: this.heartbeat } }));
    socket.on("message", (data) => {
      const payload = JSON.parse(String(data)) as { op: number; d: any };
      if (payload.op === 1) socket.send(JSON.stringify({ op: 11 }));
      if (payload.op === 6) {
        this.resumes++;
        for (const packet of this.#sent.filter(({ s }) => s > payload.d.seq)) this.#send(packet);
        this.dispatch("RESUMED", {});
      }
      if (payload.op !== 2) return;
      this.identifies++;
      this.#sequence = 0;
      this.#sent.length = 0;
      this.dispatch("READY", {
        v: 10,
        user: { id: "100", username: "pots", global_name: "Pots", discriminator: "0", avatar: null, bot: true },
        guilds: this.guilds.map((id) => ({ id, unavailable: true })),
        session_id: `session-${this.identifies}`,
        resume_gateway_url: `ws://${this.#origin}/gateway`,
        application: { id: "100", flags: 0 },
        shard: [0, 1],
      });
      this.onReady?.();
    });
  }

  async #http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const url = new URL(request.url ?? "/", `http://${this.#origin}`);
    const raw = (request.url ?? "/").split("?")[0]!.replace(/^\/api\/v10/, "");
    const type = request.headers["content-type"];
    const recorded: FakeRequest = {
      method: request.method ?? "GET",
      path: raw,
      query: url.searchParams,
      body: type?.startsWith("application/json") && text ? JSON.parse(text) : text,
      auth: request.headers.authorization,
      type,
    };
    this.requests.push(recorded);
    let answer: unknown = new Reply(404, { message: "404: Not Found", code: 0 });
    if (recorded.method === "GET" && raw === "/gateway/bot") {
      answer = { url: `ws://${this.#origin}/gateway`, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } };
    } else {
      for (const route of this.#routes) {
        const match = route.method === recorded.method ? route.path.exec(raw) : null;
        if (match) {
          answer = await route.answer(recorded, match);
          break;
        }
      }
    }
    const reply = answer instanceof Reply ? answer : answer === undefined ? new Reply(204) : new Reply(200, answer);
    if (reply.body === undefined) {
      response.writeHead(reply.status, reply.headers).end();
      return;
    }
    response.writeHead(reply.status, { ...reply.headers, "content-type": "application/json" }).end(JSON.stringify(reply.body));
  }
}
