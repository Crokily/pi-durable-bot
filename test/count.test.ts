import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, type MockInstance, vi } from "vitest";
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
const ABOUT = "https://github.com/Crokily/pi-durable-bot#daily-count";

let server: Server | undefined;
let home: string | undefined;
let count: DailyCount | undefined;
let model: FakeModel | undefined;
let gateway: TestGateway | undefined;
let said: string[] = [];

afterEach(async () => {
  count?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await gateway?.dispose();
  await model?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  if (home) rmSync(home, { recursive: true, force: true });
  server = home = count = model = gateway = undefined;
  said = [];
});

async function potsSh(answers: number[] = [], clockAhead = 0): Promise<{ url: string; posts: Post[] }> {
  const posts: Post[] = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      posts.push({ method: request.method, path: request.url, type: request.headers["content-type"], body, day: new Date(Date.now() + clockAhead).toISOString().slice(0, 10), at: Date.now() });
      response.writeHead(answers.shift() ?? 204).end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/count`, posts };
}

function runFrom(url: string, pots = home!): DailyCount {
  count = new DailyCount({ home: pots, settings: join(pots, "settings.json"), print: (message) => said.push(message), url });
  count.start();
  return count;
}

async function minutesPass(minutes: number, fetches: MockInstance): Promise<void> {
  for (let minute = 0; minute < minutes; minute++) {
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(said).toHaveLength(fetches.mock.calls.length));
  }
}

it("counts a Pots once on each UTC day it runs: restarts that day add nothing, and a computer that slept through a day counts on the day it wakes", async () => {
  const site = await potsSh();
  home = mkdtempSync(join(tmpdir(), "pots-count-"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2027-01-02T09:00:00Z") });

  runFrom(site.url);
  await vi.waitFor(() => expect(said).toEqual(["counted on pots.sh"]));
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

it("asks no more that day when pots.sh answers that it does not take this version, also after a restart, and asks again the next day", async () => {
  const site = await potsSh([400]);
  home = mkdtempSync(join(tmpdir(), "pots-count-"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2027-01-02T09:00:00Z") });

  runFrom(site.url);
  await vi.waitFor(() => expect(said).toEqual(["pots.sh did not take the count"]));
  await vi.advanceTimersByTimeAsync(3 * 3_600_000);
  count!.stop();
  runFrom(site.url);
  await vi.advanceTimersByTimeAsync(3 * 3_600_000);
  expect(site.posts).toHaveLength(1);

  vi.setSystemTime(new Date("2027-01-03T09:00:00Z"));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(site.posts.map(({ day }) => day)).toEqual(["2027-01-02", "2027-01-03"]));
});

it.each([
  ["ahead of", 5 * 60_000],
  ["behind", -5 * 60_000],
])("counts a Pots that starts 3 minutes before UTC midnight at most once on each day of pots.sh, whose clock is 5 minutes %s this computer's", async (_, clockAhead) => {
  const site = await potsSh([], clockAhead);
  home = mkdtempSync(join(tmpdir(), "pots-count-"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2027-02-07T23:57:00Z") });
  const fetches = vi.spyOn(globalThis, "fetch");

  runFrom(site.url);
  await minutesPass(33, fetches);
  const days = site.posts.map(({ day }) => day);
  expect(days).toEqual([...new Set(days)]);
  expect(days).toContain("2027-02-08");
});

it('a running gateway sends pots.sh the version it runs and nothing else; "count": false stops it, and a "count" that is not true or false stops only the count and says why', async () => {
  const site = await potsSh();
  model = await startFakeModel();
  gateway = new TestGateway({ model, env: { POTS_TEST_COUNT_URL: site.url, POTS_TEST_TIME_SCALE: "0.01", DO_NOT_TRACK: undefined } });
  const settings = join(gateway.home, "settings.json");
  writeFileSync(settings, JSON.stringify({ count: "false" }));
  await gateway.start();
  await vi.waitFor(() => expect(gateway!.output).toContainEqual(expect.objectContaining({ message: "does not count on pots.sh", why: `"count" in ${settings} is "false", not true or false` })));
  expect(await gateway.command("status")).toMatch(/^pages: port \d+/m);
  expect(gateway.output).not.toContainEqual(expect.objectContaining({ message: "no pi extensions are loaded" }));

  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), count: null }));
  await vi.waitFor(() => expect(gateway!.output).toContainEqual(expect.objectContaining({ message: "does not count on pots.sh", why: `"count" in ${settings} is null, not true or false` })));
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), count: false }));
  await new Promise((resolve) => setTimeout(resolve, 3_000));

  const turnedOn = Date.now();
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), count: true }));
  await vi.waitFor(() => expect(site.posts).toHaveLength(1));
  expect(site.posts[0]!.at).toBeGreaterThanOrEqual(turnedOn);
  expect(site.posts.map(({ method, path, type, body }) => ({ method, path, type, body }))).toEqual([{ method: "POST", path: "/count", type: "application/json", body: BODY }]);
  await vi.waitFor(() => expect(gateway!.output).toContainEqual(expect.objectContaining({ message: "counted on pots.sh", version: VERSION })));
});

it("a person who has DO_NOT_TRACK set when they run pots gets no count from then on, also from a gateway that does not have it, as the service", async () => {
  const site = await potsSh();
  model = await startFakeModel();
  gateway = new TestGateway({ model, env: { POTS_TEST_COUNT_URL: site.url, POTS_TEST_TIME_SCALE: "0.01", DO_NOT_TRACK: undefined } });
  const settings = join(gateway.home, "settings.json");
  writeFileSync(settings, JSON.stringify({ extensions: [] }));
  for (const value of ["", "0", "false"]) await gateway.run(["--version"], { env: { DO_NOT_TRACK: value } });
  expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ extensions: [] });

  for (const args of [["--version"], ["mcp", "list"]]) {
    writeFileSync(settings, JSON.stringify({ extensions: [] }));
    await gateway.run(args, { env: { DO_NOT_TRACK: "1" } });
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ extensions: [], count: false });
  }
  await gateway.start();
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(site.posts).toEqual([]);
});

it("pots init says in the person's language, before the first count, that Pots counts itself on pots.sh and how to turn it off, and not when the count is off or this Pots has counted", async () => {
  model = await startFakeModel();
  gateway = new TestGateway({ model });
  const settings = join(gateway.home, "settings.json");
  const init = async (name: string, env: Record<string, string> = {}) => {
    const args = ["init", "--yes", "--name", name, "--model", "fake/coworker", "--no-service", "--no-chat"];
    const result = await gateway!.run(args, { env: { PI_CODING_AGENT_DIR: join(gateway!.home, "pi"), LC_ALL: "en_US.UTF-8", DO_NOT_TRACK: "", ...env } });
    expect(result.status).toBe(0);
    return result.stdout.split("\n").slice(0, 2);
  };
  const en = `Once a day, Pots tells pots.sh the version it runs, and nothing else (${ABOUT}). To turn this off, put "count": false in ${settings}.`;

  expect(await init("One")).toEqual(["Pots: an AI coworker that lives on your computer.", en]);
  expect(await init("Two", { LC_ALL: "zh_CN.UTF-8" })).toEqual(["Pots：一个住在你电脑上的 AI 同事。", `Pots 每天告诉 pots.sh 一次它在跑的版本，不发别的（${ABOUT}）。要关掉，在 ${settings} 里写上 "count": false。`]);
  expect(await init("Three", { LC_ALL: "pt_BR.UTF-8" })).toEqual([
    "Pots: um colega de trabalho com IA que vive no seu computador.",
    `Uma vez por dia, o Pots informa ao pots.sh a versão que está rodando, e nada mais (${ABOUT}). Para desligar, coloque "count": false em ${settings}.`,
  ]);

  for (const value of [false, "no"]) {
    writeFileSync(settings, JSON.stringify({ count: value }));
    expect(await init(`Off ${String(value)}`)).not.toContain(en);
  }
  rmSync(settings);
  expect(await init("Not tracked", { DO_NOT_TRACK: "1" })).not.toContain(en);
  expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ count: false });
  rmSync(settings);

  const site = await potsSh();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T09:00:00Z") });
  runFrom(site.url, gateway.home);
  await vi.waitFor(() => expect(said).toEqual(["counted on pots.sh"]));
  vi.useRealTimers();
  expect(await init("Counted")).not.toContain(en);
});
