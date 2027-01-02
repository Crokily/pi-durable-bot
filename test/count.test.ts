import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DailyCount } from "../src/core/count.ts";
import { VERSION } from "../src/core/version.ts";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { TestGateway } from "./support/gateway.ts";

interface Post {
  method: string | undefined;
  path: string | undefined;
  type: string | undefined;
  body: string;
  day: string;
  at: number;
}

const BODY = JSON.stringify({ version: VERSION });

let server: Server | undefined;
let home: string | undefined;
let count: DailyCount | undefined;
let model: FakeModel | undefined;
let gateway: TestGateway | undefined;

afterEach(async () => {
  count?.stop();
  vi.useRealTimers();
  await gateway?.dispose();
  await model?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  if (home) rmSync(home, { recursive: true, force: true });
  server = home = count = model = gateway = undefined;
});

async function potsSh(answers: number[] = []): Promise<{ url: string; posts: Post[] }> {
  const posts: Post[] = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      posts.push({ method: request.method, path: request.url, type: request.headers["content-type"], body, day: new Date().toISOString().slice(0, 10), at: Date.now() });
      response.writeHead(answers.shift() ?? 204).end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/count`, posts };
}

function runFrom(url: string): DailyCount {
  count = new DailyCount({ home: home!, on: () => true, print: () => {}, url });
  count.start();
  return count;
}

it("counts a Pots once on each UTC day it runs: restarts that day add nothing, and a computer that slept through a day counts on the day it wakes", async () => {
  const site = await potsSh();
  home = mkdtempSync(join(tmpdir(), "pots-count-"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2027-01-02T09:00:00Z") });

  runFrom(site.url);
  await vi.waitFor(() => expect(site.posts).toHaveLength(1));
  count!.stop();
  vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
  runFrom(site.url).stop();
  vi.setSystemTime(new Date("2027-01-02T23:00:00Z"));
  runFrom(site.url);
  await vi.advanceTimersByTimeAsync(30 * 60_000);

  vi.setSystemTime(new Date("2027-01-04T07:00:00Z"));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(site.posts).toHaveLength(2));
  expect(site.posts.map(({ day, body }) => [day, body])).toEqual([
    ["2027-01-02", BODY],
    ["2027-01-04", BODY],
  ]);
});

it("tries again within minutes when pots.sh did not take the count, as when a computer wakes before its network", async () => {
  const site = await potsSh([503]);
  home = mkdtempSync(join(tmpdir(), "pots-count-"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2027-01-02T09:00:00Z") });

  runFrom(site.url);
  await vi.waitFor(() => expect(site.posts).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  await vi.waitFor(() => expect(site.posts).toHaveLength(2));
  expect(site.posts.map(({ body }) => body)).toEqual([BODY, BODY]);
});

it('a running gateway sends pots.sh the version it runs and nothing else, and nothing while settings.json says "count": false', async () => {
  const site = await potsSh();
  model = await startFakeModel();
  gateway = new TestGateway({ model, env: { POTS_TEST_COUNT_URL: site.url, POTS_TEST_TIME_SCALE: "0.01" } });
  const settings = join(gateway.home, "settings.json");
  writeFileSync(settings, JSON.stringify({ count: false }));
  await gateway.start();
  await new Promise((resolve) => setTimeout(resolve, 3_000));

  const turnedOn = Date.now();
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), count: true }));
  await vi.waitFor(() => expect(site.posts).toHaveLength(1));
  expect(site.posts[0]!.at).toBeGreaterThanOrEqual(turnedOn);
  expect(site.posts.map(({ method, path, type, body }) => ({ method, path, type, body }))).toEqual([{ method: "POST", path: "/count", type: "application/json", body: BODY }]);
  await vi.waitFor(() => expect(gateway!.output).toContainEqual(expect.objectContaining({ message: "counted on pots.sh", version: VERSION })));
});
