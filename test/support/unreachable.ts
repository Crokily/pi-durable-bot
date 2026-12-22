import { createServer, type Socket } from "node:net";

async function listen(onConnection: (socket: Socket) => void) {
  const server = createServer(onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export type Unreachable = "it refuses the connection" | "it refuses the connection on every address" | "it resets the TLS handshake";

export async function unreachable(how: Unreachable): Promise<{ url: string; close(): Promise<void> }> {
  if (how === "it resets the TLS handshake") {
    const { port, close } = await listen((socket) => void socket.on("error", () => {}).once("data", () => socket.resetAndDestroy()));
    return { url: `https://127.0.0.1:${port}`, close };
  }
  const { port, close } = await listen(() => {});
  await close();
  return { url: `http://${how === "it refuses the connection" ? "127.0.0.1" : "localhost"}:${port}`, close: async () => {} };
}
