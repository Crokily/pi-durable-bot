import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import type { SocketConnection, SocketHandlers } from "../../src/channels/teams/sdk.ts";

const sdk = createRequire(import.meta.url);
const { SignalRSocketConnection } = sdk(join(dirname(sdk.resolve("@microsoft/teams.apps")), "socket-mode", "socket-connection.js")) as {
  SignalRSocketConnection: new (context: Record<string, unknown>, handlers: SocketHandlers) => SocketConnection;
};
const { Client } = sdk("@microsoft/teams.common") as { Client: new () => unknown };
const END = "\u001e";

/** The hub protocol of SignalR: https://github.com/dotnet/aspnetcore/blob/v10.0.0/src/SignalR/docs/specs/HubProtocol.md */
export async function fakeTeamsSocket() {
  let port: number | undefined;
  let envelopes = 0;
  const live = new Set<WebSocket>();
  const server = createServer((request, response) => {
    const json = (body: unknown) => void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.url!.startsWith("/open")) return json({ url: `http://127.0.0.1:${port}/hub`, accessToken: "access", expiresIn: 86_400 });
    json({ negotiateVersion: 1, connectionId: "c", connectionToken: "t", availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }] });
  });
  const sockets = new WebSocketServer({ server, path: "/hub" });
  sockets.on("connection", (socket) => {
    const send = (message: unknown) => socket.send(JSON.stringify(message) + END);
    const pings = setInterval(() => send({ type: 6 }), 15_000);
    socket.on("close", () => {
      clearInterval(pings);
      live.delete(socket);
    });
    socket.once("message", () => {
      send({});
      send({ type: 1, target: "SocketReady", arguments: [{ connectionId: `c${live.size}` }] });
      live.add(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    through: (relay: number) => void (port = relay),
    connection: (handlers: SocketHandlers): SocketConnection =>
      new SignalRSocketConnection({ negotiateUrl: `http://127.0.0.1:${port}/open`, client: new Client(), getBotToken: async () => "token", readinessTimeoutMs: 15_000 }, handlers),
    send(payload: unknown): void {
      const envelope = { protocolVersion: 1, envelopeId: `e${++envelopes}`, type: "message", ackRequired: true, payload };
      [...live].at(-1)?.send(JSON.stringify({ type: 1, invocationId: String(envelopes), target: "Activity", arguments: [envelope] }) + END);
    },
    async close(): Promise<void> {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
