import { createServer, request as httpRequest, type RequestOptions, type Server } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notConnected } from "../src/core/not-connected.ts";
import { download, either, request, within } from "../src/core/request.ts";
import { WAIT_MS } from "./support/limits.ts";

const servers: Server[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function host(answer: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(answer);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const never = new AbortController().signal;

describe("a request to a chat app", () => {
  it("ends at its limit when no answer comes, and when the answer never ends", async () => {
    await expect(request(await host(() => {}), { signal: within(50) })).rejects.toThrow(/timeout/);
    const endless = request(await host((_, response) => void response.write("{")), { signal: either(within(300), never) });
    await expect(endless.then((answer) => answer.text())).rejects.toThrow(/timeout/);
  });

  it("ends when the caller stops it", async () => {
    const stop = new AbortController();
    const asked = request(await host(() => stop.abort(new Error("the channel stopped"))), { signal: either(within(60_000), stop.signal) });
    await expect(asked).rejects.toThrow("the channel stopped");
  });

  it("does not compile without a limit", () => {
    const unlimited = [
      // @ts-expect-error
      () => request("http://localhost", {}),
      // @ts-expect-error
      () => request("http://localhost", { signal: never }),
      // @ts-expect-error
      (signal?: AbortSignal) => request("http://localhost", { ...(signal ? { signal } : {}) }),
      // @ts-expect-error
      () => request("http://localhost", { signal: AbortSignal.any([never]) }),
    ];
    expect(unlimited).toHaveLength(4);
  });
});

describe("a request whose connection did not open", () => {
  const failure = (options: RequestOptions) =>
    new Promise<unknown>((resolve) => httpRequest({ method: "POST", ...options }, () => resolve("answered")).on("error", resolve).end("hello"));

  it("is known as one with fetch, with node:http and when every address of the host refuses, and a request that left is not", async () => {
    const closed = new URL(await host(() => {}));
    for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
    const port = Number(closed.port);
    expect(notConnected(await request(closed, { signal: within(WAIT_MS) }).catch((error: unknown) => error))).toBe(true);
    expect(notConnected(await failure({ host: "127.0.0.1", port }))).toBe(true);
    const lookup: LookupFunction = (_host, _options, callback) => (callback as (error: null, addresses: { address: string; family: number }[]) => void)(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
    const everyAddress = await failure({ host: "slack.test", port, lookup });
    expect(everyAddress).toBeInstanceOf(AggregateError);
    expect(notConnected(everyAddress)).toBe(true);
    const reset = new URL(await host((asked) => asked.socket.resetAndDestroy()));
    const left = await failure({ host: reset.hostname, port: Number(reset.port) });
    expect(left).toMatchObject({ code: "ECONNRESET" });
    expect(notConnected(left)).toBe(false);
  });
});

describe("a file's download", () => {
  it("ends when the host does not begin to answer, and names the host", async () => {
    await expect(download("Slack", await host(() => {}), 50, { signal: never })).rejects.toThrow("Slack did not answer within 1 s");
  });

  it("goes on past the limit once the answer has begun, until the caller stops it", async () => {
    let end = () => {};
    const url = await host((_, response) => {
      response.write("a long ");
      end = () => response.end("file");
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const slow = await download("Slack", url, 15_000, { signal: never });
    await vi.advanceTimersByTimeAsync(15_001);
    end();
    expect(await slow.text()).toBe("a long file");

    const stop = new AbortController();
    const stopped = await download("Slack", url, 15_000, { signal: stop.signal });
    stop.abort(new Error("the wake went on without it"));
    await expect(stopped.text()).rejects.toThrow("the wake went on without it");
  });
});
