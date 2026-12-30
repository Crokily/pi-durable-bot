import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { createChannel as emailChannel } from "../src/channels/email/index.ts";
import { TeamsChannel } from "../src/channels/teams/index.ts";
import { createChannel as telegram } from "../src/channels/telegram/index.ts";
import { createChannel as whatsapp } from "../src/channels/whatsapp/index.ts";
import { type Address, type ChannelAdapter, NotSent, type SentMessage } from "../src/core/channel.ts";
import type { Sql } from "../src/core/sql.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, MemoryChannel, SETTINGS } from "./support/core.ts";
import { mailServer, PASSWORD, resolver } from "./support/email.ts";
import { type Unreachable, unreachable } from "./support/unreachable.ts";

const MAY = /it may have gone through \(a message may have been sent\), so it was not sent again$/;

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "pots-outcome-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function openGateway(dir: string, ...channels: ChannelAdapter[]) {
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const gateway = await Gateway.open(sql, {
    bot: "coworker",
    judge: () => undefined,
    settings: () => SETTINGS,
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: FILES_DIR,
    print: () => {},
  });
  await gateway.start({ name: "Coworker", isWorkingOn: () => false, deliver: async () => ({ submission: "s" }), responsibilities: async () => "" }, channels);
  cleanup.push(async () => {
    await gateway.stop();
    await sql.close();
  });
  return { gateway, sql };
}

const stateOf = async (sql: Sql, sendId: string) => (await sql.get<{ state: string }>("SELECT state FROM gw_outbox WHERE send_id = ?", sendId))?.state;

type Next = "take" | "lose the answer" | "never answer" | "refuse" | "fail";

class Platform {
  readonly took: string[] = [];
  readonly next: Next[] = [];
  readonly answers: { taken(text: string, id: number): unknown; refusal: unknown };
  url = "";

  constructor(answers: Platform["answers"]) {
    this.answers = answers;
  }

  async open(other: (path: string, response: ServerResponse) => unknown, textOf: (body: any) => string | undefined): Promise<this> {
    const server = createServer(async (request, response) => {
      const raw = Buffer.concat(await request.toArray()).toString();
      const text = raw ? textOf(JSON.parse(raw)) : undefined;
      const json = (status: number, body: unknown) => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (text === undefined) {
        const answer = other(request.url!, response);
        return answer === undefined ? undefined : json(200, answer);
      }
      const next = this.next.shift() ?? "take";
      if (next === "refuse") return json(403, this.answers.refusal);
      this.took.push(text);
      if (next === "lose the answer") return void response.socket!.destroy();
      if (next === "fail") return json(502, {});
      if (next === "take") json(200, this.answers.taken(text, this.took.length));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return this;
  }
}

interface App {
  to: Address;
  open(): Promise<{ platform: Platform; channel(): ChannelAdapter }>;
}

const env = (dir: string) => ({ botDir: dir, botName: "Pots", log: () => {}, http: { serve: () => ({ path: "/hook", close: () => {} }), publicUrl: () => "https://pots.example" } });

const APPS: Record<string, App> = {
  Telegram: {
    to: "telegram:#5",
    open: async () => {
      const from = { id: 7, is_bot: true, first_name: "Pots", username: "pots_bot" };
      const platform = await new Platform({
        taken: (text, id) => ({ ok: true, result: { message_id: id, date: 1, chat: { id: 5, type: "private" }, from, text } }),
        refusal: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
      }).open((path) => (path.endsWith("/getUpdates") ? undefined : { ok: true, result: path.endsWith("/getMe") ? from : true }), (body) => body.rich_message?.markdown);
      return {
        platform,
        channel: () => {
          const dir = folder();
          writeFileSync(join(dir, "app.env"), "TELEGRAM_BOT_TOKEN=1:x\n");
          return telegram({ id: "telegram", type: "telegram", secrets: join(dir, "app.env") }, env(dir), platform.url);
        },
      };
    },
  },
  WhatsApp: {
    to: "whatsapp:#123/5511999999999",
    open: async () => {
      const platform = await new Platform({
        taken: (_text, id) => ({ messages: [{ id: `wamid.${id}` }] }),
        refusal: { error: { message: "Re-engagement message", code: 131047 } },
      }).open(() => ({ id: "123", display_phone_number: "+1", verified_name: "Pots" }), (body) => body.text?.body);
      return {
        platform,
        channel: () => {
          const dir = folder();
          writeFileSync(join(dir, "app.env"), "WHATSAPP_ACCESS_TOKEN=t\nWHATSAPP_APP_SECRET=s\nWHATSAPP_PHONE_NUMBER_ID=123\nWHATSAPP_VERIFY_TOKEN=v\n");
          return whatsapp({ id: "whatsapp", type: "whatsapp", secrets: join(dir, "app.env") }, env(dir), platform.url);
        },
      };
    },
  },
  Teams: {
    to: "teams:#19:chat@thread.v2",
    open: async () => {
      const platform = await new Platform({
        taken: (_text, id) => ({ id: String(1731800000000 + id) }),
        refusal: { error: { code: "BotNotInConversationRoster", message: "The bot is not part of the conversation roster." } },
      }).open(() => ({}), (body) => body.text);
      return {
        platform,
        channel: () => {
          const dir = folder();
          writeFileSync(join(dir, "app.env"), "CLIENT_ID=11111111-2222-3333-4444-555555555555\nCLIENT_SECRET=s\nTENANT_ID=t\n");
          return new TeamsChannel("teams", { secrets: join(dir, "app.env"), mode: "socket", playground: false }, env(dir), {
            serviceUrl: `${platform.url}/teams`,
            graph: `${platform.url}/graph`,
            token: () => `x.${Buffer.from(JSON.stringify({ exp: 4e9 })).toString("base64url")}.x`,
            socket: (handlers) => ({ start: async () => handlers.onReady({ connectionId: "c" }), stop: async () => {} }),
            timeouts: { retry: 300 },
          });
        },
      };
    },
  },
};

describe.each(Object.entries(APPS))("a send on %s, which cannot look a message up", (_, app) => {
  it.each<Next>(["lose the answer", "fail"])("posts once per send ID when the app takes the message and then: %s", async (next) => {
    const { platform, channel } = await app.open();
    const { gateway } = await openGateway(folder(), channel());
    platform.next.push(next);
    const ended = () => gateway.send("reminder-1", app.to, "Dinner at 7").then(({ message }) => `sent ${message}`, (error: Error) => error.message);
    const [first, second] = [await ended(), await ended()];
    expect(platform.took).toEqual(["Dinner at 7"]);
    expect(first).toMatch(MAY);
    expect(second).toMatch(MAY);
    await gateway.send("reminder-2", app.to, "Dinner at 7");
    expect(platform.took).toEqual(["Dinner at 7", "Dinner at 7"]);
  });

  it("does not post again after the gateway was killed in the middle of the send", async () => {
    const { platform, channel } = await app.open();
    const before = folder();
    const { gateway } = await openGateway(before, channel());
    platform.next.push("never answer");
    void gateway.send("reminder-1", app.to, "Dinner at 7").catch(() => {});
    await vi.waitFor(() => expect(platform.took).toHaveLength(1));
    const after = folder();
    cpSync(before, after, { recursive: true });

    const restarted = await openGateway(after, channel());
    await expect(restarted.gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
    expect(platform.took).toEqual(["Dinner at 7"]);
    await restarted.gateway.send("reminder-2", app.to, "Dinner at 7");
    expect(platform.took).toHaveLength(2);
  });

  it("posts with the same send ID after the app refused it, and then only once", async () => {
    const { platform, channel } = await app.open();
    const { gateway } = await openGateway(folder(), channel());
    platform.next.push("refuse", "lose the answer");
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.not.toThrow(MAY);
    expect(platform.took).toEqual([]);
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
    expect(platform.took).toEqual(["Dinner at 7"]);
  });

  it.each<Unreachable>(["it refuses the connection", "it resets the TLS handshake"])("posts with the same send ID after there was no connection to the app: %s", async (how) => {
    const { platform, channel } = await app.open();
    const { gateway, sql } = await openGateway(folder(), channel());
    const { url, close } = await unreachable(how);
    cleanup.push(close);
    const realFetch = globalThis.fetch;
    let online = false;
    const fetching = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => realFetch(online || !String(init?.body).includes("Dinner") ? input : url, init));
    cleanup.push(() => fetching.mockRestore());
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.not.toThrow(MAY);
    expect(await stateOf(sql, "reminder-1")).toBe("unsent");
    online = true;
    platform.next.push("lose the answer");
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
    expect(platform.took).toEqual(["Dinner at 7"]);
  });

  it("posts with the same send ID after a wrong address", async () => {
    const { platform, channel } = await app.open();
    const { gateway, sql } = await openGateway(folder(), channel());
    const wrong = `${app.to.split(":")[0]}:Alice`;
    await expect(gateway.send("reminder-1", wrong, "Dinner at 7")).rejects.toThrow(new RegExp(`^(not a|bad) \\w+ address: ${wrong}$`));
    expect(await stateOf(sql, "reminder-1")).toBe("unsent");
    await gateway.send("reminder-1", app.to, "Dinner at 7");
    await gateway.send("reminder-1", app.to, "Dinner at 7");
    expect(platform.took).toEqual(["Dinner at 7"]);
  });

  it("posts with the same send ID after the channel stopped before the request", async () => {
    const { platform, channel } = await app.open();
    const dir = folder();
    const stopped = channel();
    const { gateway, sql } = await openGateway(dir, stopped);
    await stopped.stop();
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(/^channel \w+ stopped$/);
    expect(await stateOf(sql, "reminder-1")).toBe("unsent");
    await gateway.stop();
    const restarted = await openGateway(dir, channel());
    await restarted.gateway.send("reminder-1", app.to, "Dinner at 7");
    expect(platform.took).toEqual(["Dinner at 7"]);
  });
});

class NewChannel extends MemoryChannel {
  lose = false;
  posting: Promise<void> | undefined;

  constructor() {
    super();
    Object.assign(this, { findSent: undefined });
  }

  override async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const sent = await super.send(to, text, sendId);
    await this.posting;
    if (this.lose) throw new Error("socket hang up");
    return sent;
  }
}

describe("a channel that says nothing about how a send ended", () => {
  it("posts once per send ID, and the bot hears that the message may have been sent", async () => {
    const channel = new NewChannel();
    channel.lose = true;
    const { gateway } = await openGateway(folder(), channel);
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(/^socket hang up; it may have gone through/);
    channel.lose = false;
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    expect(channel.platform).toHaveLength(1);
    await gateway.send("s2", "mem:#general", "hi");
    expect(channel.platform).toHaveLength(2);
  });

  it("does not post again after the clock went back", async () => {
    const channel = new NewChannel();
    channel.lose = true;
    const { gateway, sql } = await openGateway(folder(), channel);
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    await sql.run("UPDATE gw_outbox SET created_at = created_at + 3600000");
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    Object.assign(channel, { repeatsDroppedFor: 60_000 });
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    expect(channel.platform).toHaveLength(1);
  });

  it("takes a send while it connects for the first time, and one between two tries, and it stops only just before the next try", async () => {
    const channel = new NewChannel();
    const connecting = Promise.withResolvers<void>();
    const start = vi.spyOn(channel, "start").mockReturnValueOnce(connecting.promise);
    const stop = vi.spyOn(channel, "stop");
    const { gateway, sql } = await openGateway(folder());
    const added = gateway.addChannel(channel);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await gateway.send("s1", "mem:#general", "early");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(() => void vi.useRealTimers());
    connecting.reject(new Error("no network yet"));
    await added;
    expect(stop).toHaveBeenCalledTimes(0);
    await gateway.send("s2", "mem:#general", "hi");
    expect(await stateOf(sql, "s2")).toBe("sent");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(channel.platform.map(({ text }) => text)).toEqual(["early", "hi"]);
  });

  it("posts one of Pots' own lines again when its outcome is not known, until it knows that it went out", async () => {
    const channel = new NewChannel();
    channel.lose = true;
    const { gateway } = await openGateway(folder(), channel);
    const line = { sendId: "stuck:1:mem:#general", place: "mem:#general", text: "I am stuck", since: Date.now() };
    await expect(gateway.postLine(line)).rejects.toThrow(MAY);
    channel.lose = false;
    await gateway.postLine(line);
    await gateway.postLine(line);
    expect(channel.platform).toHaveLength(2);
  });

  it("does not post again after a crash in a second try of a send that did not go out the first time", async () => {
    const before = folder();
    const channel = new NewChannel();
    const refuse = vi.spyOn(channel, "send").mockRejectedValueOnce(new NotSent("not in the room"));
    const { gateway } = await openGateway(before, channel);
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(/^not in the room$/);
    refuse.mockRestore();
    channel.posting = new Promise(() => {});
    void gateway.send("s1", "mem:#general", "hi").catch(() => {});
    await vi.waitFor(() => expect(channel.platform).toHaveLength(1));
    const after = folder();
    cpSync(before, after, { recursive: true });
    const next = new NewChannel();
    const restarted = await openGateway(after, next);
    await expect(restarted.gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    expect(next.platform).toEqual([]);
  });
});

describe("a channel whose app drops a repeat of a send ID for some time", () => {
  it("posts with the same send ID within that time, and not after it", async () => {
    const channel = Object.assign(new NewChannel(), { repeatsDroppedFor: 60_000, lose: true });
    const { gateway, sql } = await openGateway(folder(), channel);
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    channel.lose = false;
    const { message } = await gateway.send("s1", "mem:#general", "hi");
    expect(message).toBe("mem:#general/s2");
    channel.lose = true;
    await expect(gateway.send("s2", "mem:#general", "hi")).rejects.toThrow(MAY);
    vi.spyOn(channel, "send").mockRejectedValueOnce(new NotSent("offline"));
    await expect(gateway.send("s2", "mem:#general", "hi")).rejects.toThrow(/^offline; it may have gone through/);
    await sql.run("UPDATE gw_outbox SET created_at = created_at - 60000 WHERE send_id = 's2'");
    channel.lose = false;
    await expect(gateway.send("s2", "mem:#general", "hi")).rejects.toThrow(MAY);
    expect(channel.platform).toHaveLength(3);
  });
});

describe("a channel that can look a message up", () => {
  it("answers with the message it finds, posts when there is none, and does not post when it cannot look", async () => {
    const channel = new MemoryChannel();
    const { gateway } = await openGateway(folder(), channel);
    const post = channel.send.bind(channel);
    const send = vi.spyOn(channel, "send");
    send.mockImplementationOnce(async (...args) => {
      await post(...args);
      throw new Error("socket hang up");
    });
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(MAY);
    const look = vi.spyOn(channel, "findSent").mockRejectedValueOnce(new Error("history is down"));
    await expect(gateway.send("s1", "mem:#general", "hi")).rejects.toThrow(/^history is down; it may have gone through/);
    look.mockRestore();
    expect(await gateway.send("s1", "mem:#general", "hi")).toMatchObject({ message: "mem:#general/s1", recovered: true });
    send.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(gateway.send("s2", "mem:#general", "ho")).rejects.toThrow(MAY);
    expect(await gateway.send("s2", "mem:#general", "ho")).toMatchObject({ message: "mem:#general/s2" });
    expect(channel.platform.map((each) => each.text)).toEqual(["hi", "ho"]);
  });

  it("tells a channel that looks for the words which messages other sends wrote", async () => {
    const channel = new MemoryChannel();
    channel.findSent = async (_to: Address, _sendId: string, _since?: number, text?: string, ofOtherSends?: ReadonlySet<Address>) => {
      const found = channel.platform.find((each) => each.text === text && !ofOtherSends!.has(`mem:#general/${each.id}`));
      return found && { message: `mem:#general/${found.id}`, place: "mem:#general", raw: found };
    };
    const { gateway } = await openGateway(folder(), channel);
    await gateway.send("s1", "mem:#general", "done");
    vi.spyOn(channel, "send").mockRejectedValueOnce(new Error("socket hang up"));
    await expect(gateway.send("s2", "mem:#general", "done")).rejects.toThrow(MAY);
    expect(await gateway.send("s2", "mem:#general", "done")).toMatchObject({ message: "mem:#general/s2" });
    expect(channel.platform.map((each) => each.text)).toEqual(["done", "done"]);
  });
});

describe("a send whose outcome Pots cannot write down, since another program holds the database", () => {
  async function open(channel: MemoryChannel, answer: () => void = () => {}) {
    const dir = folder();
    const { gateway, sql } = await openGateway(dir, channel);
    await sql.exec("PRAGMA busy_timeout = 0");
    const other = new DatabaseSync(join(dir, "bot.sqlite"));
    cleanup.push(() => other.close());
    const post = channel.send.bind(channel);
    vi.spyOn(channel, "send").mockImplementationOnce(async (...args) => {
      other.exec("BEGIN IMMEDIATE");
      answer();
      return post(...args);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(() => void vi.useRealTimers());
    const send = async (releaseAfterMs?: number) => {
      const ended = gateway.send("s1", "mem:#general", "hi").then(({ message }) => `sent ${message}`, (error: Error) => error.message);
      if (releaseAfterMs !== undefined) {
        await vi.advanceTimersByTimeAsync(releaseAfterMs);
        other.exec("COMMIT");
      }
      await vi.advanceTimersByTimeAsync(60_000);
      return ended;
    };
    return { sql, send, release: () => other.exec("COMMIT") };
  }

  it("tells the bot that the message went out, and logs it, once the database is free", async () => {
    const channel = new NewChannel();
    const { sql, send } = await open(channel);
    expect(await send(5_000)).toBe("sent mem:#general/s1");
    expect(await stateOf(sql, "s1")).toBe("sent");
    await vi.waitFor(async () => expect(await sql.all("SELECT send_id, text FROM gw_messages")).toEqual([{ send_id: "s1", text: "hi" }]));
    expect(channel.platform).toHaveLength(1);
  });

  it.each<[string, () => MemoryChannel, RegExp]>([
    ["can", () => new MemoryChannel(), /^sent mem:#general\/s1$/],
    ["cannot", () => new NewChannel(), MAY],
  ])("tells the bot that the message may have been sent when the database stays held, on a channel that %s look it up", async (_, make, later) => {
    const channel = make();
    const { send, release } = await open(channel);
    expect(await send()).toMatch(/^database is locked; it may have gone through/);
    expect(await send()).toMatch(MAY);
    release();
    expect(await send()).toMatch(later);
    expect(channel.platform).toHaveLength(1);
  });

  it("tells the bot that the message may have been sent when the disk is full right after the post", async () => {
    const channel = new NewChannel();
    const { gateway, sql } = await openGateway(folder(), channel);
    const long = "word ".repeat(20_000);
    vi.spyOn(channel, "send").mockImplementationOnce(async (...args) => {
      await sql.exec("PRAGMA max_page_count = 1");
      return NewChannel.prototype.send.apply(channel, args);
    });
    await expect(gateway.send("s1", "mem:#general", long)).rejects.toThrow(/^database or disk is full; it may have gone through/);
    expect(channel.platform).toHaveLength(1);
  });

  it("tells the bot why the app refused the message, and the same send ID posts it later", async () => {
    const channel = new NewChannel();
    const { sql, send } = await open(channel, () => {
      throw new NotSent("not in the room");
    });
    expect(await send(5_000)).toBe("not in the room");
    expect(await stateOf(sql, "s1")).toBe("unsent");
    expect(await send()).toBe("sent mem:#general/s1");
  });
});

describe("a send by email", () => {
  const to = "email:@colin@example.com";

  async function open(options: Parameters<typeof mailServer>[0], change?: (server: Awaited<ReturnType<typeof mailServer>>) => void, smtpPort?: number) {
    const server = await mailServer(options);
    cleanup.push(() => server.close());
    change?.(server);
    const dir = folder();
    writeFileSync(join(dir, "email.env"), `EMAIL_PASSWORD=${PASSWORD}\n`);
    const config = server.config(join(dir, "email.env"));
    const channel = emailChannel({ ...config, smtp: { ...config.smtp, port: smtpPort ?? server.smtpPort } }, env(dir), resolver({}));
    return { server, channel, ...(await openGateway(dir, channel)) };
  }

  it("is not sent again when the answer was lost and Sent does not have it, but one of Pots' own lines is", async () => {
    const { server, gateway, channel } = await open({ loseAnswer: () => true });
    await expect(gateway.send("s1", to, "Hi")).rejects.toThrow(MAY);
    await expect(gateway.send("s1", to, "Hi")).rejects.toThrow(/^the Sent folder does not have the email; it may have gone through/);
    expect(server.received).toHaveLength(1);
    vi.spyOn(channel, "checkText").mockResolvedValue(undefined);
    const line = { sendId: "stuck:1:email", place: to, text: "I am stuck", since: Date.now() };
    await expect(gateway.postLine(line)).rejects.toThrow(MAY);
    await expect(gateway.postLine(line)).rejects.toThrow(MAY);
    expect(server.received).toHaveLength(3);
  });

  it("is found in Sent when the answer was lost", async () => {
    const { server, gateway } = await open({ keepSent: true, loseAnswer: () => true });
    await expect(gateway.send("s1", to, "Hi")).rejects.toThrow(MAY);
    expect(await gateway.send("s1", to, "Hi")).toMatchObject({ recovered: true });
    expect(server.received).toHaveLength(1);
  });

  it("is sent with the same send ID after the SMTP server closed the connection before its greeting, also when there is no Sent folder", async () => {
    let connections = 0;
    let smtpPort = 0;
    const flaky = createTcpServer((socket) => {
      if (++connections === 2) return void socket.end();
      const upstream = connect(smtpPort, "127.0.0.1");
      socket.on("error", () => upstream.destroy()).pipe(upstream).on("error", () => socket.destroy()).pipe(socket);
    });
    await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => flaky.close(() => resolve())));
    const { server, gateway, sql } = await open({}, (opened) => {
      smtpPort = opened.smtpPort;
      opened.control.deleteMailbox("Sent");
    }, (flaky.address() as AddressInfo).port);
    await expect(gateway.send("s1", to, "Hi")).rejects.toThrow(/^Connection closed unexpectedly$/);
    expect(await stateOf(sql, "s1")).toBe("unsent");
    await gateway.send("s1", to, "Hi");
    expect(server.received).toHaveLength(1);
  });
});
