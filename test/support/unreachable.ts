import { createServer, type Socket } from "node:net";

async function listen(onConnection: (socket: Socket) => void) {
  const server = createServer(onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Below every system's range for port 0, so no test server is given it; not 1, which fetch refuses without connecting: https://fetch.spec.whatwg.org/#bad-port */
const REFUSED_PORT = 2;

export type Unreachable = "it refuses the connection" | "it refuses the connection on every address" | "it resets the TLS handshake";

export async function unreachable(how: Unreachable): Promise<{ url: string; close(): Promise<void> }> {
  if (how === "it resets the TLS handshake") {
    const { port, close } = await listen((socket) => void socket.on("error", () => {}).once("data", () => socket.resetAndDestroy()));
    return { url: `https://127.0.0.1:${port}`, close };
  }
  return { url: `http://${how === "it refuses the connection" ? "127.0.0.1" : "localhost"}:${REFUSED_PORT}`, close: async () => {} };
}
