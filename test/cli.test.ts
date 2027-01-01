import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { CHANNEL, ME, TestGateway, waitFor } from "./support/gateway.ts";
import { botPaths } from "../src/bot/definition.ts";
import { gatewayCommand, gatewayPipe } from "../src/core/home.ts";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
let model: FakeModel;
let gateway: TestGateway;

beforeAll(async () => {
  model = await startFakeModel();
  gateway = new TestGateway({ model, terminal: true });
  await gateway.start();
}, 60_000);

afterAll(async () => {
  await gateway?.dispose();
  await model?.close();
});

const pots = async (...args: string[]) => {
  const result = await gateway.run(args);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return result.stdout;
};

const fails = async (...args: string[]) => {
  const result = await gateway.run(args);
  expect(result.status).toBe(1);
  return result.stderr.trim();
};

describe("pots", { timeout: 120_000 }, () => {
  it("says its version", async () => {
    expect((await pots("--version")).trim()).toBe(`pots v${version}`);
  });

  it("has a control endpoint of the gateway's own, only for its owner, that says its version", async () => {
    const windows = process.platform === "win32";
    const socket = windows ? gatewayPipe(Number(readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim())) : join(gateway.home, "gateway.sock");
    if (!windows) expect(statSync(socket).mode & 0o777).toBe(0o600);
    const ask = (method: string, path: string) =>
      new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = request({ socketPath: socket, method, path }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        });
        req.on("error", reject);
        req.end();
      });
    expect(await ask("GET", "/version")).toEqual({ status: 200, body: { ok: true, result: { version } } });
    expect((await ask("POST", "/no-such-route")).status).toBe(404);
  });

  it.skipIf(process.platform === "win32")("pots init --link and pots chat --link say to wait and open a link again when public DNS did not have its address, and only then", async () => {
    const home = join(gateway.home, "new-link");
    const pal = join(home, "bots", "pal");
    mkdirSync(pal, { recursive: true });
    writeFileSync(join(pal, "bot.json"), "{}");
    const fake = join(home, "pots.mjs");
    writeFileSync(
      fake,
      `import { createServer } from "node:http";
let links = 0;
const link = () => ({ link: "L1", url: "https://made.trycloudflare.com/x/token/", via: "quick-tunnel", ...(++links < 3 ? { unconfirmed: true } : {}) });
const answers = { "/setup/address": () => ({ via: "quick-tunnel" }), "/setup/link": link, "/page/chat": link, "/setup/state": () => ({ state: "expired" }) };
for (const socket of ${JSON.stringify([join(home, "gateway.sock"), botPaths(pal).socket])})
  createServer((req, res) => res.end(JSON.stringify({ ok: true, result: answers[req.url]() }))).listen(socket);
`,
    );
    const process_ = spawn(process.execPath, [fake, "start"], { stdio: "ignore" });
    try {
      writeFileSync(join(home, "gateway.pid"), `${process_.pid}\n`);
      const said = async (...args: string[]) => {
        const { stdout, stderr } = await gateway.run(args, { env: { POTS_HOME: home, HOME: join(home, "user"), PI_CODING_AGENT_DIR: join(home, "pi"), LC_ALL: "en_US.UTF-8" } });
        expect(stderr).toBe("");
        expect(stdout).toContain("  https://made.trycloudflare.com/x/token/\n");
        return stdout.includes("This link may take a few minutes to open, so wait and try again if it does not open.");
      };
      expect(await said("init", "--link")).toBe(true);
      expect(await said("chat", "--link", "--bot", "pal")).toBe(true);
      expect(await said("init", "--link")).toBe(false);
      expect(await said("chat", "--link", "--bot", "pal")).toBe(false);
    } finally {
      process_.kill();
    }
  });

  it.skipIf(process.platform === "win32")("says to restart a gateway from before the setup page, which has no control socket, and pots init --link asks for no terminal", async () => {
    const home = join(gateway.home, "older-home");
    mkdirSync(home, { recursive: true });
    const older = join(home, "pots.mjs");
    writeFileSync(older, "setInterval(() => {}, 1000);\n");
    const process_ = spawn(process.execPath, [older, "start"], { stdio: "ignore" });
    try {
      const pid = join(home, "gateway.pid");
      writeFileSync(pid, `${process_.pid}\n`);
      const minuteAgo = new Date(Date.now() - 60_000);
      utimesSync(pid, minuteAgo, minuteAgo);
      const result = await gateway.run(["init", "--link"], { env: { POTS_HOME: home, HOME: join(home, "user"), PI_CODING_AGENT_DIR: join(home, "pi"), LC_ALL: "en_US.UTF-8" } });
      expect(result.stdout).toContain("The Pots service that runs is older than this pots command");
      expect(result.stdout).not.toContain("The Pots service is starting.");
      expect(result.stderr).toContain("run pots service restart, then pots init again");
      expect(result.stderr).not.toContain("--yes");
      expect(result.status).toBe(1);
    } finally {
      process_.kill();
    }
  });

  it.skipIf(process.platform === "win32")("pots init waits for the link while cloudflared downloads, and says how far it is", async () => {
    const home = join(gateway.home, "slow-home");
    mkdirSync(home, { recursive: true });
    const slow = join(home, "pots.mjs");
    writeFileSync(
      slow,
      `import { createServer } from "node:http";
let asked = 0;
const answers = {
  "GET /setup/address": () => ({ ok: true, result: { via: "quick-tunnel", ...(asked ? { download: { received: asked * 12_000_000, total: 38_000_000 } } : {}) } }),
  "POST /setup/link": () => (++asked < 3 ? { ok: false, error: "still downloading", code: "downloading" } : { ok: true, result: { link: "I3", url: "https://made.trycloudflare.com/i/token/", via: "quick-tunnel" } }),
  "POST /setup/state": () => ({ ok: true, result: { state: "expired" } }),
};
createServer((req, res) => {
  const answer = answers[req.method + " " + req.url]();
  res.writeHead(answer.ok ? 200 : 400).end(JSON.stringify(answer));
}).listen(${JSON.stringify(join(home, "gateway.sock"))});
`,
    );
    const process_ = spawn(process.execPath, [slow, "start"], { stdio: "ignore" });
    try {
      writeFileSync(join(home, "gateway.pid"), `${process_.pid}\n`);
      const result = await gateway.run(["init", "--link"], { env: { POTS_HOME: home, HOME: join(home, "user"), PI_CODING_AGENT_DIR: join(home, "pi"), LC_ALL: "en_US.UTF-8" } });
      expect(result.stderr).toBe("");
      expect(result.stdout.match(/Still downloading .*/g)).toEqual([
        "Still downloading cloudflared, the program that makes the link (12 of 38 MB). A slow connection needs some minutes for it.",
        "Still downloading cloudflared, the program that makes the link (24 of 38 MB). A slow connection needs some minutes for it.",
      ]);
      expect(result.stdout).toContain("  https://made.trycloudflare.com/i/token/\n");
    } finally {
      process_.kill();
    }
  });

  it.skipIf(process.platform === "win32")("pots page desktop waits while a program it needs downloads, says how far it is, and then gives the link", async () => {
    const home = join(gateway.home, "downloading-home");
    const pal = join(home, "bots", "pal");
    mkdirSync(pal, { recursive: true });
    writeFileSync(join(pal, "bot.json"), "{}");
    const still = ["still downloading UltraVNC, Pots' VNC server (6 of 17 MB)", "still downloading cloudflared, the program that makes the link (12 of 38 MB)"];
    const fake = join(home, "bot.mjs");
    writeFileSync(
      fake,
      `import { createServer } from "node:http";
const still = ${JSON.stringify(still)};
let asked = 0;
createServer((req, res) => {
  const answer = asked < still.length ? { ok: false, error: still[asked++], code: "downloading" } : { ok: true, result: { link: "D3", url: "https://made.trycloudflare.com/d/token/", via: "quick-tunnel" } };
  res.writeHead(answer.ok ? 200 : 400).end(JSON.stringify(answer));
}).listen(${JSON.stringify(botPaths(pal).socket)});
`,
    );
    const process_ = spawn(process.execPath, [fake], { stdio: "ignore" });
    try {
      await waitFor(() => existsSync(botPaths(pal).socket));
      const result = await gateway.run(["page", "desktop", "--text", "Sign in, then press Done", "--bot", "pal"], {
        env: { POTS_HOME: home, HOME: join(home, "user"), PI_CODING_AGENT_DIR: join(home, "pi"), LC_ALL: "en_US.UTF-8" },
      });
      expect(result.stderr).toBe(still.map((line) => `${line}\n`).join(""));
      expect(JSON.parse(result.stdout)).toEqual({ link: "D3", url: "https://made.trycloudflare.com/d/token/", via: "quick-tunnel" });
      expect(result.status).toBe(0);
    } finally {
      process_.kill();
    }
  });

  it("ends when a command is done, after all its output, also when something left a connection open", async () => {
    const held = join(gateway.home, "held.mjs");
    writeFileSync(
      held,
      'import { createServer } from "node:net";\ncreateServer().listen(0, "127.0.0.1");\nprocess.stdout.write("x".repeat(1 << 20));\nsetTimeout(() => process.exit(9), 10_000).unref();\n',
    );
    const result = await gateway.run(["--version"], { env: { NODE_OPTIONS: `--import ${pathToFileURL(held).href}` } });
    expect(result.status).toBe(0);
    expect(result.stdout.length).toBe((1 << 20) + `pots v${version}\n`.length);
    expect(result.stdout.slice(1 << 20)).toBe(`pots v${version}\n`);
  });

  it.runIf(process.platform === "linux")("init --system says that it does nothing where Pots is already set up", async () => {
    const init = async (home: string) => (await gateway.run(["init", "--system"], { env: { POTS_HOME: home, LC_ALL: "en_US.UTF-8" } })).stdout;
    const said = "--system does nothing here";
    expect(await init(gateway.home)).toContain(said);
    expect(await init(join(gateway.home, "fresh"))).not.toContain(said);
  });

  it("shows the gateway and its bot", async () => {
    const lines = (await pots("status")).trim().split("\n");
    expect(lines[0]).toBe(`home: ${gateway.home}`);
    expect(lines[1]).toMatch(/^gateway: running \(process \d+\)$/);
    expect(lines[2]).toMatch(/^service: /);
    expect(lines[3]).toMatch(/^pages: port \d+, no public address yet \(quick-tunnel: it starts at the first pots page link\)$/);
    expect(lines.slice(4)).toEqual(["coworker: Coworker, fake/coworker, idle, channels test, terminal"]);
    expect(await pots("bot", "list")).toBe("coworker\tCoworker\tfake/coworker\tidle\n");
  });

  it("sends a message once per send ID, also from standard input", async () => {
    const sent = JSON.parse(await pots("send", `${CHANNEL}:#general`, "hello from the command line")) as { message: string; place: string };
    expect(sent).toEqual({ message: expect.stringMatching(/^test:#general\/m-/), place: `${CHANNEL}:#general` });
    const record = gateway.sent().find((item) => item.text === "hello from the command line")!;
    expect(record.send_id).toMatch(/^cli:/);
    expect(sent.message).toBe(`${CHANNEL}:#general/${record.id}`);

    const first = JSON.parse(await pots("send", `${CHANNEL}:#general`, "once", "--id", "cli-test-1")) as { message: string };
    const again = JSON.parse(await pots("send", `${CHANNEL}:#general`, "once", "--id", "cli-test-1")) as { message: string; repeated?: boolean };
    expect(again).toEqual({ ...first, place: `${CHANNEL}:#general`, repeated: true });
    expect(gateway.sent().filter((item) => item.send_id === "cli-test-1")).toHaveLength(1);

    const piped = await gateway.run(["send", `${CHANNEL}:#general`, "-"], { input: "line one\nline two\n" });
    expect(piped.status).toBe(0);
    expect(gateway.sent().at(-1)!.text).toBe("line one\nline two\n");
  });

  it("reacts and calls the platform", async () => {
    const id = gateway.say("general", "alice", "something to react to");
    expect(await pots("react", `${CHANNEL}:#general/${id}`, ":eyes:")).toBe("ok\n");
    const records = JSON.parse(await pots("call", CHANNEL, "records")) as { type: string; message?: string; emoji?: string; person: string }[];
    expect(records.find((record) => record.type === "reaction_added" && record.message === id)).toMatchObject({ emoji: "eyes", person: ME });

    const edited = JSON.parse(await pots("call", CHANNEL, "edit", JSON.stringify({ message: `${CHANNEL}:#general/${id}`, text: "changed" }))) as { type: string; text: string };
    expect(edited).toMatchObject({ type: "edit", text: "changed", message: id });
    expect(await fails("call", CHANNEL, "edit", "{not json")).toBe("ERROR\n  params must be JSON");
    expect(await fails("call", CHANNEL, "nope", "{}")).toBe('ERROR\n  nope: "message" must be a message address');
    expect(await fails("call", "slack", "chat.postMessage", "{}")).toBe('ERROR\n  unknown channel "slack"; channels: test, terminal');
  });

  it("sets, lists and cancels timed wakes", async () => {
    const before = Date.now();
    const timer = JSON.parse(await pots("wake", "--in", "30m", "--note", "check the build")) as Record<string, unknown>;
    expect(timer).toMatchObject({ note: "check the build", set_by: "agent" });
    expect(Number(timer.due_at)).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(Number(timer.due_at)).toBeLessThan(Date.now() + 30 * 60_000);

    const at = JSON.parse(await pots("wake", "--at", "2099-01-02 03:04", "--note", "far away")) as Record<string, unknown>;
    expect(at.due_at).toBe(new Date(2099, 0, 2, 3, 4).getTime());

    const list = JSON.parse(await pots("wake", "--list")) as { id: number; note: string; set_by: string }[];
    expect(list.map((item) => [item.id, item.note, item.set_by])).toEqual([
      [timer.id, "check the build", "agent"],
      [at.id, "far away", "agent"],
    ]);
    expect(await pots("wake", "--cancel", String(timer.id))).toBe("cancelled\n");
    expect(await pots("wake", "--cancel", String(at.id))).toBe("cancelled\n");
    expect(JSON.parse(await pots("wake", "--list"))).toEqual([]);
    expect(await fails("wake", "--cancel", "999999")).toBe("ERROR\n  no pending wake 999999");
    expect(await fails("wake", "--in", "3q")).toBe('ERROR\n  bad duration "3q"; use for example 90s, 30m, 2h or 1d');
    expect(await fails("wake", "--at", "someday")).toBe('ERROR\n  bad time "someday"; use for example "2026-10-28 09:00" (local time) or Unix ms');
    for (const day of ["2099-02-30", "2099-02-29 09:00", "2099-04-31T08:00", "2099-04-31T08:00+08:00", "2099-2-28 09:00", "02/28/2099 09:00", "2099-01-02 24:00"])
      expect(await fails("wake", "--at", day)).toBe(`ERROR\n  bad time "${day}"; use for example "2026-10-28 09:00" (local time) or Unix ms`);
  });

  it("reads --at in the local time it names, or at the offset after it", async () => {
    const due = async (at: string) => {
      const { id, due_at } = JSON.parse((await gateway.run(["wake", "--at", at], { env: { TZ: "America/New_York" } })).stdout) as { id: number; due_at: number };
      expect(await pots("wake", "--cancel", String(id))).toBe("cancelled\n");
      return due_at;
    };
    expect(await due("2096-02-29 09:00")).toBe(Date.parse("2096-02-29T09:00-05:00"));
    expect(await due("2099-07-02T03:04:05.250")).toBe(Date.parse("2099-07-02T03:04:05.250-04:00"));
    expect(await due("2099-01-02T03:04:05.250Z")).toBe(Date.UTC(2099, 0, 2, 3, 4, 5, 250));
    expect(await due("2099-01-02 03:04+02:00")).toBe(Date.UTC(2099, 0, 2, 1, 4));
    expect(await due("2099-01-02 03:04-0230")).toBe(Date.UTC(2099, 0, 2, 5, 34));
  });

  it("takes a date without a time as local midnight", async () => {
    const wake = await gateway.run(["wake", "--at", "2099-01-02"], { env: { TZ: "America/New_York" } });
    const { id, due_at } = JSON.parse(wake.stdout) as { id: number; due_at: number };
    expect(await pots("wake", "--cancel", String(id))).toBe("cancelled\n");
    expect(due_at).toBe(Date.parse("2099-01-02T00:00-05:00"));
  });

  it("says where a wake comes from, and sets a wake once per ID", async () => {
    const first = JSON.parse(await pots("wake", "--in", "30m", "--note", "new mail", "--from", "inbox-watch", "--id", "mail-1")) as Record<string, unknown>;
    expect(first).toMatchObject({ note: "new mail", set_by: "agent", source: "inbox-watch", request_id: "mail-1" });
    const again = JSON.parse(await pots("wake", "--in", "45m", "--note", "new mail", "--from", "inbox-watch", "--id", "mail-1")) as Record<string, unknown>;
    expect(again).toEqual({ ...first, state: "pending", repeated: true });

    const run = async (args: string[], env: Record<string, string>) => JSON.parse((await gateway.run(args, { env })).stdout) as { id: number; source: string | null };
    const fromEnv = await run(["wake", "--in", "30m", "--note", "from the routine"], { POTS_FROM: "nightly" });
    const fromFlag = await run(["wake", "--in", "30m", "--from", "other"], { POTS_FROM: "nightly" });
    expect([fromEnv.source, fromFlag.source]).toEqual(["nightly", "other"]);
    const list = JSON.parse(await pots("wake", "--list")) as { id: number; source: string | null }[];
    expect(list.map((item) => [item.id, item.source])).toEqual([
      [first.id, "inbox-watch"],
      [fromEnv.id, "nightly"],
      [fromFlag.id, "other"],
    ]);
    expect(await fails("wake", "--from", "two words")).toBe('ERROR\n  bad --from "two words": use letters, digits, "-" and "_", at most 64 characters');
    expect(await fails("wake", "--from", "pages")).toContain("--from pages is kept for the answers that come from your pages");
    expect(await fails("wake", "--from", "prompt-cache")).toContain("--from prompt-cache and request IDs that start with \"prompt-cache:\" are kept for Pots' own wakes");
    expect(await fails("wake", "--id", "prompt-cache:1")).toContain("are kept for Pots' own wakes");
    for (const item of list) await pots("wake", "--cancel", String(item.id));

    const fromChild = async (bot: string, ...args: string[]) => {
      const result = await gateway.run(["wake", "--bot", "coworker", "--in", "30m", "--note", "handed over", ...args], { env: { POTS_BOT: bot, POTS_CHILD: "c7" } });
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as { id: number; child: string | null; source: string | null };
    };
    const own = await fromChild("coworker");
    const other = await fromChild("coly");
    const named = await fromChild("coly", "--from", "inbox-watch");
    const reserved = await fromChild("pages");
    expect([own, other, named, reserved].map((item) => [item.child, item.source])).toEqual([
      ["c7", null],
      [null, "coly"],
      [null, "inbox-watch"],
      [null, null],
    ]);
    for (const item of [own, other, named, reserved]) await pots("wake", "--cancel", String(item.id));

    for (const stop of [["--stop", "c1"], ["--stop-all"]]) {
      const result = await gateway.run(["children", "--bot", "coworker", ...stop], { env: { POTS_BOT: "coly", POTS_CHILD: "c7" } });
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe("ERROR\n  a child stops only children it started, in its own bot (coly); not in coworker");
    }
  });

  it("adds, lists, replaces and removes routines", async () => {
    const plain = (text: string) => text.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \w+ \([^)]*\)/g, "<time>");
    expect(await pots("routine", "list")).toBe("No routines added.\n");

    const standup = await pots("routine", "add", "standup", "--cron", "0 9 * * 1-5", "--note", "prepare the standup");
    expect(plain(standup)).toBe('Added routine standup: cron "0 9 * * 1-5", wakes the bot with the note "prepare the standup"\n  next: <time>\n');
    expect(standup).toMatch(/next: \d{4}-\d{2}-\d{2} 09:00:00 (Monday|Tuesday|Wednesday|Thursday|Friday) /);
    expect(plain(await pots("routine", "add", "backup", "--every", "1d", "--run", "./backup.sh", "--timeout", "30m"))).toBe(
      'Added routine backup: every 1d, runs "./backup.sh" (timeout 30m)\n  next: <time>\n',
    );
    expect(plain(await pots("routine", "add", "backup", "--every", "2h", "--run", "./backup.sh"))).toBe(
      'Replaced routine backup: every 2h, runs "./backup.sh" (timeout 10m)\n  next: <time>\n',
    );
    expect(plain(await pots("routine", "add", "mail", "--every", "2h", "--child", "look at the new mail"))).toBe(
      'Added routine mail: every 2h, starts a child with the brief "look at the new mail"\n  next: <time>\n',
    );
    expect(plain(await pots("routine", "add", "digest", "--every", "1d", "--child", "sum up the day", "--model", "fake/coworker", "--thinking", "low"))).toBe(
      'Added routine digest: every 1d, starts a child with the brief "sum up the day" (model fake/coworker, thinking low)\n  next: <time>\n',
    );
    expect(plain(await pots("routine", "list"))).toBe(
      [
        "Routines (4):",
        '- backup: every 2h, runs "./backup.sh" (timeout 10m)',
        "  next: <time>",
        "  last: none in the last 7 days",
        '- digest: every 1d, starts a child with the brief "sum up the day" (model fake/coworker, thinking low)',
        "  next: <time>",
        "  last: none in the last 7 days",
        '- mail: every 2h, starts a child with the brief "look at the new mail"',
        "  next: <time>",
        "  last: none in the last 7 days",
        '- standup: cron "0 9 * * 1-5", wakes the bot with the note "prepare the standup"',
        "  next: <time>",
        "  last: none in the last 7 days",
      ].join("\n") + "\n",
    );

    expect(await fails("routine", "add", "x", "--every", "1h", "--cron", "0 9 * * *", "--note", "")).toBe("ERROR\n  give exactly one of --every and --cron");
    expect(await fails("routine", "add", "x", "--note", "hi")).toBe("ERROR\n  give exactly one of --every and --cron");
    expect(await fails("routine", "add", "prompt-cache", "--every", "1h", "--note", "hi")).toContain("the name prompt-cache is kept for Pots' own wakes");
    expect(await fails("routine", "add", "x", "--every", "1h")).toBe("ERROR\n  give exactly one of --note, --run and --child");
    expect(await fails("routine", "add", "x", "--every", "1h", "--note", "hi", "--run", "true")).toBe("ERROR\n  give exactly one of --note, --run and --child");
    expect(await fails("routine", "add", "x", "--cron", "every morning", "--note", "hi")).toBe('ERROR\n  bad cron expression "every morning": Invalid number of segments in cron expression');
    expect(await fails("routine", "add", "x", "--every", "3q", "--note", "hi")).toBe('ERROR\n  bad duration "3q"; use for example 90s, 30m, 2h or 1d');
    expect(await fails("routine", "add", "no/slash", "--every", "1h", "--note", "hi")).toBe('ERROR\n  bad routine name "no/slash": use letters, digits, "-" and "_", at most 64 characters');
    const list = 'a codemode script lists the models you can use with models.getAvailableOfType("chat").';
    expect(await fails("routine", "add", "x", "--every", "1h", "--child", "hi", "--model", "fake/nope")).toBe(`ERROR\n  unknown model fake/nope; ${list}`);
    expect(await fails("routine", "add", "x", "--every", "1h", "--child", "hi", "--model", "nope")).toBe('ERROR\n  the model must be "provider/modelId", not "nope".');
    expect(await fails("routine", "add", "x", "--every", "1h", "--child", "hi", "--thinking", "huge")).toBe('ERROR\n  unknown thinking level "huge"; use one of off, minimal, low, medium, high, xhigh, max.');
    expect(await fails("routine", "add", "x", "--every", "1h", "--note", "hi", "--model", "fake/coworker")).toBe("ERROR\n  --model is for --child");
    expect(await fails("routine", "remove", "nope")).toBe('ERROR\n  there is no routine "nope"');

    expect(await pots("routine", "remove", "backup")).toBe("Removed routine backup.\n");
    expect(await pots("routine", "remove", "mail")).toBe("Removed routine mail.\n");
    expect(await pots("routine", "remove", "digest")).toBe("Removed routine digest.\n");
    expect(await pots("routine", "remove", "standup")).toBe("Removed routine standup.\n");
    expect(await pots("routine", "list")).toBe("No routines added.\n");
  });

  it("stores, lists, replaces and removes forms as the bot gives them", async () => {
    const plain = (text: string) => text.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \w+ \([^)]*\)/g, "<time>");
    const view = { type: "modal", title: { type: "plain_text", text: "Deploy" }, blocks: [{ type: "input", label: { type: "plain_text", text: "Why" }, element: { type: "plain_text_input", action_id: "why" } }] };
    const modal = { title: "Ask", custom_id: "ask", components: [{ type: 18, label: "Question", component: { type: 4, custom_id: "q", style: 1 } }] };
    expect(await pots("form", "list")).toBe("No forms stored.\n");
    expect(await pots("form", "add", "deploy", JSON.stringify(view))).toBe("Added form deploy. A button with the ID form:deploy or form:deploy:<extra> opens it.\n");
    const piped = await gateway.run(["form", "add", "ask", "-"], { input: JSON.stringify(modal) });
    expect(piped).toMatchObject({ status: 0, stdout: "Added form ask. A button with the ID form:ask or form:ask:<extra> opens it.\n" });
    expect(await pots("form", "add", "deploy", JSON.stringify(view))).toMatch(/^Replaced form deploy\. /);
    expect(plain(await pots("form", "list"))).toBe("ask: updated <time>\ndeploy: updated <time>\n");

    expect(await fails("form", "add", "x", "{not json")).toBe("ERROR\n  the form must be JSON");
    expect(await fails("form", "add", "x", "[1, 2]")).toBe(
      "ERROR\n  a form is a JSON object, in the platform's own format (the channel's skill says which)",
    );
    expect(await fails("form", "add", "a:b", JSON.stringify(view))).toBe('ERROR\n  bad form name "a:b": use letters, digits, "-" and "_", at most 64 characters');
    expect(await fails("form", "remove", "nope")).toBe('ERROR\n  there is no form "nope"');
    expect(await pots("form", "remove", "deploy")).toBe("Removed form deploy.\n");
    expect(await pots("form", "remove", "ask")).toBe("Removed form ask.\n");
    expect(await pots("form", "list")).toBe("No forms stored.\n");
  });

  it("shows the context and turns the page", async () => {
    const context = JSON.parse(await pots("context")) as { used: number; window: number; compactAt: number; cache: { requests: number }; text: string };
    expect(context.window).toBe(128_000);
    expect(context.compactAt).toBeLessThan(context.window);
    const [use, cache] = context.text.split("\n");
    expect(use).toMatch(/^Context: about \d+k tokens used, window 128k; pi compacts automatically at about \d+k\.$/);
    expect(cache).toMatch(
      context.cache.requests === 0
        ? /^Prompt cache: no model requests in this context yet\.$/
        : /^Prompt cache in this context: \d+ requests?, \d+k input tokens, 80% read from the cache, \$0\.0000\. 0 requests read less than half from the cache: \$0\.0000\.$/,
    );
    expect(JSON.parse(await pots("turn-page"))).toEqual({ notesChars: 0 });
  });

  it("turns the page only when the list is short enough, and says why it did not", async () => {
    const notes = join(gateway.botDir, "notes.md");
    writeFileSync(notes, `${"x".repeat(12001)}\n`);
    expect(await fails("turn-page")).toBe(
      `ERROR\n  the page has not turned: ${notes} has 12001 characters, and a page turns with at most 12000. One line for each open thing, its name and where it was talked about; take out what is done, and what a line says of how a thing stands.`,
    );
    expect(readFileSync(notes, "utf8")).toHaveLength(12002);
    writeFileSync(notes, `${"y".repeat(12000)}\n`);
    expect(JSON.parse(await pots("turn-page"))).toEqual({ notesChars: 12000 });
    writeFileSync(notes, `- 🗓 ${"z".repeat(11_992)}\r\n- a\r\n`);
    expect(JSON.parse(await pots("turn-page"))).toEqual({ notesChars: 12000 });
    rmSync(notes);
  });

  it("talks to the bot in its terminal channel", async () => {
    const answer = await pots("chat", "--message", "are you there?", "--timeout", "60");
    expect(answer).toBe("Coworker: ack: [wake] DM\n");
    await waitFor(() => gateway.query("SELECT 1 FROM gw_events WHERE channel = 'terminal' AND text = 'are you there?'").length === 1, { what: "the message in the log" });

    const person = userInfo().username.toLowerCase().replace(/[^\w-]+/g, "-") || "you";
    await pots("send", `terminal:@${person}`, "the build is done");
    expect(await pots("chat", "--message", "thanks", "--timeout", "60")).toBe("Coworker: the build is done\nCoworker: ack: [wake] DM\n");
    expect(await pots("chat", "--message", "anything else?", "--timeout", "60")).toBe("Coworker: ack: [wake] DM\n");
  });

  it("asks for secrets in pots chat, where the bot does not see them", async () => {
    const params = { text: "Your two Slack tokens, please", file: "slack.env", keys: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"] };
    const asked = JSON.parse(await pots("call", "terminal", "ask-secret", JSON.stringify(params))) as { message: string; asked: unknown };
    expect(asked.asked).toEqual({ file: "slack.env", keys: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"] });
    expect(await fails("call", "terminal", "ask-secret", JSON.stringify({ ...params, file: "../bot.json" }))).toBe(
      'ERROR\n  ask-secret: "file" must be a file name in the secrets folder, such as "slack.env"',
    );

    const file = join(gateway.home, "secrets", "slack.env");
    const chat = await gateway.run(["chat"], { input: "xapp-hidden-1\nxoxb-hidden-2\n" });
    expect(chat.stdout).toContain("Coworker: Your two Slack tokens, please");
    expect(chat.stdout).toContain(`wrote SLACK_APP_TOKEN, SLACK_BOT_TOKEN to ${file}`);
    expect(chat.stdout).not.toContain("hidden");
    expect(readFileSync(file, "utf8")).toBe("SLACK_APP_TOKEN=xapp-hidden-1\nSLACK_BOT_TOKEN=xoxb-hidden-2\n");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    await waitFor(() => gateway.query("SELECT 1 FROM gw_events WHERE channel = 'terminal' AND text LIKE '(pots chat: wrote %'").length === 1, { what: "the answer in the log" });
    expect(gateway.query("SELECT 1 FROM gw_events WHERE text LIKE '%hidden%' OR raw LIKE '%hidden%'")).toEqual([]);
    expect(JSON.stringify(model.requests)).not.toContain("hidden");
  });

  it("says what is wrong in one line", async () => {
    expect(await fails("send", "test:#general", "hi", "--bot", "nope")).toBe(`ERROR\n  there is no bot "nope" in ${join(gateway.home, "bots")}`);
    expect(await fails("send", "nope:#x", "hi")).toBe('ERROR\n  no channel for address "nope:#x". Copy addresses from a wake message or the log.');
    expect(await fails("send", "test:#general", "  ")).toBe("ERROR\n  text is empty");
    expect(await fails("react")).toBe("ERROR\n  Missing required argument: message");
  });

  it("says what went wrong also when its code did not expect it, not ending without a word", async () => {
    const home = join(gateway.home, "bots-is-a-file");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "bots"), "");
    const result = await gateway.run(["bot", "list"], { env: { POTS_HOME: home } });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^pots: Error: E[A-Z]+: /);
    expect(result.stderr).toContain(join(home, "bots"));
  });

  it("gives the command a mistyped one most likely means, not the whole help", async () => {
    const mistyped = await gateway.run(["bots", "new", "Ada", "--about", "our team's helper"]);
    expect(mistyped).toEqual({ status: 1, stdout: "", stderr: expect.any(String) });
    expect(mistyped.stderr.trim()).toBe(`ERROR\n  Unknown subcommand "bots" for "pots"\n\n  Did you mean this?\n    pots bot new Ada --about 'our team'\\''s helper'`);
    expect(await fails("bot", "lst")).toBe('ERROR\n  Unknown subcommand "lst" for "pots bot"\n\n  Did you mean this?\n    pots bot list');
    const unknown = await gateway.run(["nothing-like-it"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toContain("SUBCOMMANDS");
    expect(unknown.stderr.trim()).toBe('ERROR\n  Unknown subcommand "nothing-like-it" for "pots"');
    expect(existsSync(join(gateway.home, "bots", "ada"))).toBe(false);
  });

  it("says at once why a bot it made does not start, and pots status says it too", async () => {
    const dir = join(gateway.home, "bots", "wrong-model");
    const errorFile = botPaths(dir).definitionError;
    try {
      const made = await fails("bot", "new", "Wrong Model", "--model", "nonsense");
      const reason = readFileSync(errorFile, "utf8").trim().split("\n")[0]!.replace(/\.$/, "");
      expect(reason).toContain('"model" must be "provider/modelId"');
      expect(made).toBe(`ERROR\n  wrong-model did not start: ${reason} (${errorFile})`);
      expect(await pots("status")).toContain(`\nwrong-model: not running: ${reason} (${errorFile})\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pots status says when a running bot's bot.json has an error, and that it keeps its last good settings", async () => {
    const file = botPaths(gateway.botDir).definition;
    const errorFile = botPaths(gateway.botDir).definitionError;
    const good = readFileSync(file, "utf8");
    try {
      writeFileSync(file, "{");
      await waitFor(() => existsSync(errorFile), { timeout: 30_000, what: "bot.json.error" });
      const error = readFileSync(errorFile, "utf8").trim().split("\n")[0]!;
      expect((await pots("status")).split("\n").find((line) => line.startsWith("coworker: "))).toContain(`; bot.json has an error, so it keeps its last good settings: ${error}`);
    } finally {
      writeFileSync(file, good);
      await waitFor(() => !existsSync(errorFile), { timeout: 30_000, what: "bot.json.error gone" });
    }
  });

  it("lists a bot whose bot.json is not valid with the reason the gateway gives, and the others as usual", async () => {
    const broken = join(gateway.home, "bots", "broken");
    mkdirSync(broken);
    try {
      const errorFile = join(broken, "bot.json.error");
      for (const text of ["{", "null", '{"name":"Broken","model":"fake/coworker","channels":"typo"}']) {
        rmSync(errorFile, { force: true });
        writeFileSync(join(broken, "bot.json"), text);
        await waitFor(() => existsSync(errorFile), { timeout: 30_000, what: "bot.json.error" });
        const reason = readFileSync(errorFile, "utf8").trim().split("\n")[0]!.replace(/\.$/, "");
        expect(await pots("bot", "list")).toBe(`broken\t\t\tnot running; bot.json is not valid: ${reason} (${errorFile})\ncoworker\tCoworker\tfake/coworker\tidle\n`);
      }
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });
});

describe("pots without a running gateway", { timeout: 120_000 }, () => {
  it("creates bots, lists them and says when one is not running", async () => {
    await gateway.stop();
    const dir = (await pots("bot", "new", "Second Bot", "--model", "fake/coworker", "--about", "helps with releases")).trim();
    expect(dir).toBe(join(gateway.home, "bots", "second-bot"));
    expect(JSON.parse(readFileSync(join(dir, "bot.json"), "utf8"))).toEqual({
      name: "Second Bot",
      model: "fake/coworker",
      thinking: "medium",
      judge: "off",
      channels: [{ id: "terminal", type: "terminal" }],
    });
    expect(readFileSync(join(dir, "responsibilities.md"), "utf8")).toBe("helps with releases\n");
    const wake = readFileSync(join(dir, "first-wake.md"), "utf8");
    expect(wake).toContain(`This is your first start. ${userInfo().username} just created you with pots bot new on this computer`);
    expect(wake).toContain("pots chat --bot second-bot");
    expect(wake).toContain('They described you in one sentence: "helps with releases".');
    expect(wake).toContain("Other bots already work on this computer: Coworker (coworker)");
    expect(wake).toContain("bots that share a screen wait for each other");
    expect(wake).toContain(process.platform === "darwin" || process.platform === "win32" ? "a second screen of your own is not practical" : "TigerVNC's Xvnc");
    expect(wake).toContain("as an app of your own with a token file of your own");
    expect((await pots("bot", "new", "Second Bot", "--model", "fake/coworker")).trim()).toBe(join(gateway.home, "bots", "second-bot-2"));
    expect(await fails("bot", "new", "X", "--id", "Bad ID")).toBe('ERROR\n  bad bot ID "Bad ID": use lowercase letters, digits, "_" and "-"');
    expect(await fails("bot", "new", "   ")).toBe("ERROR\n  Give it a name.");
    expect(await fails("bot", "new", "x".repeat(81))).toBe("ERROR\n  The name is longer than 80 characters.");
    expect(existsSync(join(gateway.home, "bots", "bot"))).toBe(false);
    expect(await pots("bot", "list")).toBe(
      ["coworker\tCoworker\tfake/coworker\tnot running", "second-bot\tSecond Bot\tfake/coworker\tnot running", "second-bot-2\tSecond Bot\tfake/coworker\tnot running", ""].join("\n"),
    );
    expect((await pots("status")).trim().split("\n").slice(1)).toEqual(
      expect.arrayContaining(["gateway: not running", "coworker: not running", "second-bot: not running", "second-bot-2: not running"]),
    );
    const broken = join(gateway.home, "bots", "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, "bot.json"), "{");
    const reason = (() => {
      try {
        return JSON.parse("{");
      } catch (error) {
        return (error as Error).message;
      }
    })() as string;
    expect((await pots("bot", "list")).split("\n")[0]).toBe(`broken\t\t\tnot running; bot.json is not valid: ${reason} (${join(broken, "bot.json")})`);
    for (const [text, why] of [
      ["null", /^broken\t\t\tnot running; bot.json is not valid: .+ \(.+bot\.json\)$/],
      ['{"name":"Broken","model":"fake/coworker","channels":"typo"}', /^broken\t\t\tnot running; bot.json is not valid: "channels" must be a list \(.+bot\.json\)$/],
    ] as const) {
      writeFileSync(join(broken, "bot.json"), text);
      const listed = await pots("bot", "list");
      expect(listed.split("\n")[0]).toMatch(why);
      expect(listed.split("\n")[1]).toBe("coworker\tCoworker\tfake/coworker\tnot running");
    }
    rmSync(broken, { recursive: true, force: true });
    expect(await fails("send", "test:#general", "hi")).toBe("ERROR\n  say which bot with --bot <id> (bots: coworker, second-bot, second-bot-2)");
    expect(await fails("send", "test:#general", "hi", "--bot", "coworker")).toMatch(/^ERROR\n {2}the bot is not running \(.*\); start it with pots service install or pots start$/);
    expect(await pots("send", "test:#general", "hi", "--bot", "coworker", "--help")).toContain("Send a message.");
  });

  it.skipIf(process.platform === "win32")("says that the gateway runs when it comes up while pots status asks for its bots", async () => {
    await gateway.stop();
    const running = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)", "pots.js", "start"], { stdio: "ignore" });
    const bot = createServer((_, res) => {
      writeFileSync(join(gateway.home, "gateway.pid"), `${running.pid}\n`);
      res.end(JSON.stringify({ ok: true, result: { name: "Coworker", model: "fake/coworker", busy: false, channels: [] } }));
    });
    try {
      const { socket } = botPaths(join(gateway.home, "bots", "coworker"));
      rmSync(socket, { force: true });
      bot.listen(socket);
      await once(bot, "listening");
      const lines = (await pots("status")).split("\n");
      expect(lines).toContain("coworker: Coworker, fake/coworker, idle, channels none");
      expect(lines).toContain(`gateway: running (process ${running.pid})`);
    } finally {
      running.kill();
      bot.close();
      rmSync(join(gateway.home, "gateway.pid"), { force: true });
    }
  });

  it("does not take a gateway.pid left by a crash, whose process is another program now, for a running gateway", async () => {
    await gateway.stop();
    const status = async () => (await pots("status")).split("\n")[1];
    writeFileSync(join(gateway.home, "gateway.pid"), `${process.pid}\n`);
    expect(await status()).toBe("gateway: not running");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)", "pots start"], { stdio: "ignore" });
    try {
      writeFileSync(join(gateway.home, "gateway.pid"), `${other.pid}\n`);
      expect(await status()).toBe("gateway: not running");
    } finally {
      other.kill();
    }
    if (process.platform === "win32") {
      const home = pathToFileURL(join(import.meta.dirname, "..", "src", "core", "home.ts")).href;
      const listening = `import(process.argv[1]).then(({ gatewayPipe }) => require("node:net").createServer().listen(gatewayPipe(process.pid), () => console.log("listening")))`;
      const piped = spawn(process.execPath, ["-e", listening, home], { stdio: ["ignore", "pipe", "inherit"] });
      try {
        await once(piped.stdout!, "data");
        writeFileSync(join(gateway.home, "gateway.pid"), `${piped.pid}\n`);
        expect(await status()).toBe(`gateway: running (process ${piped.pid})`);
      } finally {
        piped.kill();
      }
    }
    writeFileSync(join(gateway.home, "gateway.pid"), `${process.platform === "win32" ? 4 : process.platform === "linux" ? 2 : 1}\n`);
    expect(await status()).toBe("gateway: not running");
    await gateway.start(["--log-level", "debug", "start"]);
    try {
      expect(await status()).toMatch(/^gateway: running \(process \d+\)$/);
    } finally {
      await gateway.stop();
    }
    expect(gatewayCommand(["/usr/bin/node", "/usr/lib/node_modules/pi-durable-bot/dist/cli/pots.js", "start"])).toBe(true);
    expect(gatewayCommand(["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\a\\pots\\dist\\cli\\pots.js", "start"])).toBe(true);
    expect(gatewayCommand(["node", "/home/a/.local/bin/pots", "--log-level", "debug", "start"])).toBe(true);
    expect(gatewayCommand(["node", "/home/a/.local/bin/pots", "status"])).toBe(false);
    expect(gatewayCommand(["node", "/home/a/.local/bin/pots", "send", "test:#general", "start"])).toBe(false);
    expect(gatewayCommand(["node", "-e", "", "pots start"])).toBe(false);
    expect(gatewayCommand(["node", "-e", "", "pots", "start"])).toBe(false);
    expect(gatewayCommand(["node", "pots.js", "start"])).toBe(true);
    expect(gatewayCommand(["node", "/home/a/spots", "start"])).toBe(false);
  });

  it("tells a bot that another bot made that this bot passes messages for it", async () => {
    const made = await gateway.run(["bot", "new", "Helper", "--model", "fake/coworker", "--about", "answers questions"], { env: { POTS_BOT: "coworker" } });
    expect(made).toMatchObject({ status: 0, stderr: "" });
    const wake = readFileSync(join(gateway.home, "bots", "helper", "first-wake.md"), "utf8");
    expect(wake).toContain(`This is your first start. Coworker, the bot whose folder is ${join(gateway.home, "bots", "coworker")}, created you with pots bot new`);
    expect(wake).toContain("Until you join a chat app, Coworker passes messages both ways");
    expect(wake).toContain('pots wake --bot coworker --from helper --note "<what to pass on>"');
    expect(wake).toContain('Coworker described you in one sentence: "answers questions".');
    expect(wake).toContain("Say hello in your terminal channel, which Coworker passes on; then start the first step");
    expect(wake).toContain("Other bots already work on this computer: Coworker (coworker), Second Bot (second-bot), Second Bot (second-bot-2)");
  });

  it("init checks that pi can use the model before it makes a bot", async () => {
    const init = async (model: string, name = "Third") => {
      const result = await gateway.run(["init", "--yes", "--name", name, "--model", model, "--no-service", "--no-chat"], { env: { PI_CODING_AGENT_DIR: join(gateway.home, "pi") } });
      return { status: result.status, error: result.stderr.trim() };
    };
    expect(await init("fake/coworker", "   ")).toEqual({ status: 1, error: "ERROR\n  Give it a name." });
    expect(existsSync(join(gateway.home, "bots", "bot"))).toBe(false);
    expect(await init("nope/x")).toEqual({
      status: 1,
      error: 'ERROR\n  nope/x cannot be used: pi has no login or key for "nope" on this computer. Run pots login in a terminal to sign in or add a key.',
    });
    expect(await init("fake/nope")).toEqual({ status: 1, error: 'ERROR\n  fake/nope cannot be used: "fake" has no model "nope". It has: coworker' });
    expect(await init("coworker")).toEqual({ status: 1, error: 'ERROR\n  --model must be "provider/modelId", for example anthropic/claude-opus-5-6' });
    expect(existsSync(join(gateway.home, "bots", "third"))).toBe(false);
    const dead = join(gateway.home, "pi-dead");
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, "models.json"), JSON.stringify({ providers: { dead: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: [{ id: "m", contextWindow: 32_768 }] } } }));
    const silent = await gateway.run(["init", "--yes", "--name", "Third", "--model", "dead/m", "--no-service", "--no-chat"], { env: { PI_CODING_AGENT_DIR: dead } });
    expect(silent.status).toBe(1);
    expect(silent.stderr.trim()).toMatch(/^ERROR\n {2}dead\/m cannot be used with this login: .+/);
    expect(existsSync(join(gateway.home, "bots", "third"))).toBe(false);
    expect(await init("fake/coworker")).toEqual({ status: 0, error: "" });
    expect(JSON.parse(readFileSync(join(gateway.home, "bots", "third", "bot.json"), "utf8"))).toMatchObject({ model: "fake/coworker", judge: "off" });
  });

  it("login lists the models pi can use, and needs a terminal to sign in", async () => {
    const run = (args: string[], pi: string) => gateway.run(args, { env: { PI_CODING_AGENT_DIR: pi } });
    const listed = await run(["login", "--list"], join(gateway.home, "pi"));
    expect(listed).toMatchObject({ status: 0, stdout: "Models (for --model):\n  fake/coworker\n" });
    const empty = join(gateway.home, "pi-empty");
    mkdirSync(empty, { recursive: true });
    expect((await run(["login", "--list"], empty)).stdout).toBe("pi can use no model on this computer yet. Run pots login in a terminal to sign in or add a key.\n");
    const asked = await run(["login"], empty);
    expect({ status: asked.status, error: asked.stderr.trim() }).toEqual({
      status: 1,
      error: "ERROR\n  pots login asks questions, so it needs a terminal: run it in your own terminal. pots login --list works anywhere.",
    });
  });

  it("init checks that the judge given with --judge can answer before it makes a bot", async () => {
    const init = async (name: string, judge: string) => {
      const args = ["init", "--yes", "--name", name, "--model", "fake/coworker", "--judge", judge, "--no-service", "--no-chat"];
      const result = await gateway.run(args, { env: { PI_CODING_AGENT_DIR: join(gateway.home, "pi") } });
      return { status: result.status, error: result.stderr.trim() };
    };
    expect(await init("Fourth", "jev")).toEqual({ status: 1, error: 'ERROR\n  --judge must be "off", "main" or "provider/modelId", for example typesafe/jev-latest' });
    expect(await init("Fourth", "nope/x")).toEqual({ status: 1, error: "ERROR\n  nope/x cannot be used as the judge: unknown model nope/x" });
    expect(existsSync(join(gateway.home, "bots", "fourth"))).toBe(false);
    expect(await init("Fourth", "main")).toEqual({ status: 0, error: "" });
    expect(JSON.parse(readFileSync(join(gateway.home, "bots", "fourth", "bot.json"), "utf8")).judge).toBe("main");
  });
});
