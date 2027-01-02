import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";

interface Link {
  readonly near: Socket;
  far?: Socket;
  silent?: true;
}

export class Relay {
  answers: "all" | "all but WebSocket handshakes" | "nothing" = "all";
  movedAt = 0;
  readonly #server: Server;
  readonly #links = new Set<Link>();
  #port = 0;

  private constructor(to: number) {
    this.#server = createServer({ allowHalfOpen: true }, (near) => {
      const link: Link = { near };
      this.#links.add(link);
      near.on("error", () => {}).on("close", () => {
        this.#links.delete(link);
        link.far?.destroy();
      });
      if (this.answers === "nothing") return void near.resume();
      const far = connect({ port: to, host: "127.0.0.1", allowHalfOpen: true });
      link.far = far;
      far.on("error", () => {}).on("close", () => link.silent ?? near.destroy());
      const carry = (from: Socket, into: Socket) => {
        from.on("data", (data) => {
          if (from === near && this.answers !== "all" && /^upgrade: websocket\r$/im.test(data.toString("latin1"))) link.silent = true;
          if (link.silent) return;
          this.movedAt = performance.now();
          into.write(data);
        });
        from.on("end", () => link.silent ?? into.end());
      };
      carry(near, far);
      carry(far, near);
    });
  }

  static async to(port: number): Promise<Relay> {
    const relay = new Relay(port);
    await relay.up();
    return relay;
  }

  get port(): number {
    return this.#port;
  }

  async up(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(this.#port, "127.0.0.1", resolve));
    this.#port = (this.#server.address() as AddressInfo).port;
  }

  async down(): Promise<void> {
    this.cut();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  silence(): void {
    for (const link of this.#links) link.silent = true;
  }

  cut(): void {
    for (const { near } of this.#links) near.resetAndDestroy();
  }

  async close(): Promise<void> {
    for (const { near } of this.#links) near.destroy();
    if (this.#server.listening) await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
