import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { TeamsChannel } from "../src/channels/teams/index.ts";
import { createChannel as telegram } from "../src/channels/telegram/index.ts";
import { createChannel as whatsapp } from "../src/channels/whatsapp/index.ts";
import { type Address, type ChannelAdapter, NotSent, type SentMessage } from "../src/core/channel.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, MemoryChannel, SETTINGS } from "./support/core.ts";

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

async function openGateway(dir: string, channel: ChannelAdapter) {
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const gateway = await Gateway.open(sql, {
    bot: "coworker",
    judge: () => undefined,
    settings: () => SETTINGS,
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: FILES_DIR,
    print: () => {},
  });
  await gateway.start({ name: "Coworker", isWorkingOn: () => false, deliver: async () => ({ submission: "s" }), responsibilities: async () => "" }, [channel]);
  cleanup.push(async () => {
    await gateway.stop();
    await sql.close();
  });
  return { gateway, sql };
}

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

  it("posts with the same send ID after there was no connection to the app", async () => {
    const { platform, channel } = await app.open();
    const { gateway } = await openGateway(folder(), channel());
    const realFetch = globalThis.fetch;
    let online = false;
    const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (online || !String(init?.body).includes("Dinner")) return realFetch(input, init);
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND app.example"), { code: "ENOTFOUND" }) });
    });
    cleanup.push(() => fetching.mockRestore());
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.not.toThrow(MAY);
    online = true;
    platform.next.push("lose the answer");
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
    await expect(gateway.send("reminder-1", app.to, "Dinner at 7")).rejects.toThrow(MAY);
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

  it("posts one of Pots' own lines once when its outcome is not known", async () => {
    const channel = new NewChannel();
    channel.lose = true;
    const { gateway } = await openGateway(folder(), channel);
    const line = { sendId: "stuck:1:mem:#general", place: "mem:#general", text: "I am stuck", since: Date.now() };
    await expect(gateway.postLine(line)).rejects.toThrow(MAY);
    await expect(gateway.postLine(line)).rejects.toThrow(MAY);
    expect(channel.platform).toHaveLength(1);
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
});
