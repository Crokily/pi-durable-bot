import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { htmlOf } from "../src/channels/email/mail.ts";
import type { Address, AutomaticLine, ChannelAdapter, SentMessage } from "../src/core/channel.ts";
import { type Choices, NO_BUTTONS, withNumbers } from "../src/core/choices.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, MemoryChannel, SETTINGS } from "./support/core.ts";

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "pots-choices-"));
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

class ButtonChannel extends MemoryChannel {
  fits: true | string = true;
  readonly posted: { text: string; choices?: Choices }[] = [];

  buttons(): true | string {
    return this.fits;
  }

  override async send(to: Address, text: string, sendId: string, line?: AutomaticLine, choices?: Choices): Promise<SentMessage> {
    this.posted.push({ text, ...(choices ? { choices } : {}) });
    return super.send(to, text, sendId, line);
  }
}

const ASK = "Ship 0.9.17?";
const send = (gateway: Gateway, sendId: string, choices?: Choices, text = ASK) => gateway.send(sendId, "mem:#general", text, [], undefined, choices);

describe("a send with choices", () => {
  it("gives them to a chat app that shows them as buttons, and says so", async () => {
    const channel = new ButtonChannel();
    const { gateway } = await openGateway(folder(), channel);
    const sent = await send(gateway, "s1", ["Ship", "Not yet"]);
    expect(sent.choices).toEqual({ as: "buttons", choices: ["Ship", "Not yet"] });
    expect(channel.posted).toEqual([{ text: ASK, choices: ["Ship", "Not yet"] }]);
  });

  it("puts them at the end of the text as a numbered list where the chat app has no buttons, and says so", async () => {
    const channel = new MemoryChannel();
    const { gateway, sql } = await openGateway(folder(), channel);
    const sent = await send(gateway, "s1", ["Ship", "Not yet"]);
    expect(sent.choices).toEqual({ as: "list", why: NO_BUTTONS });
    expect(channel.platform.map((post) => post.text)).toEqual([`${ASK}\n\n1. Ship\n2. Not yet`]);
    expect(await sql.get("SELECT text, choices FROM gw_outbox WHERE send_id = 's1'")).toEqual({
      text: `${ASK}\n\n1. Ship\n2. Not yet`,
      choices: JSON.stringify({ as: "list", why: NO_BUTTONS }),
    });
  });

  it("puts them in the numbered list, with the chat app's reason, when they do not fit its buttons", async () => {
    const channel = new ButtonChannel();
    channel.fits = "the app shows at most 2 buttons";
    const { gateway } = await openGateway(folder(), channel);
    const sent = await send(gateway, "s1", ["Ship", "Not yet", "Never"]);
    expect(sent.choices).toEqual({ as: "list", why: "the app shows at most 2 buttons" });
    expect(channel.posted).toEqual([{ text: `${ASK}\n\n1. Ship\n2. Not yet\n3. Never` }]);
  });

  it("sends a message without choices as before, also with an empty list", async () => {
    const channel = new ButtonChannel();
    const { gateway } = await openGateway(folder(), channel);
    const sent = await send(gateway, "s1", []);
    expect(sent.choices).toBeUndefined();
    expect(channel.posted).toEqual([{ text: ASK }]);
  });

  it.each([
    ["an empty choice", ["Ship", " "], "choice 2 is empty"],
    ["a choice with a line break", ["Ship\nnow", "Not yet"], "choice 1 has a line break; a choice is one short line"],
    ["a choice twice", ["Ship", "Not yet", "Ship"], 'choice 3, "Ship", is there twice'],
  ])("refuses %s and sends nothing", async (_, choices, why) => {
    const channel = new ButtonChannel();
    const { gateway } = await openGateway(folder(), channel);
    await expect(send(gateway, "s1", choices)).rejects.toThrow(why);
    expect(channel.posted).toEqual([]);
  });

  it("posts the same buttons once when Pots sends it again after a restart, though the app would now take them as a list", async () => {
    const before = folder();
    const channel = new ButtonChannel();
    vi.spyOn(channel, "send").mockRejectedValueOnce(new Error("socket hang up"));
    const { gateway } = await openGateway(before, channel);
    await expect(send(gateway, "s1", ["Ship", "Not yet"])).rejects.toThrow(/may have been sent/);
    const after = folder();
    cpSync(before, after, { recursive: true });
    const next = new ButtonChannel();
    next.fits = "the app shows no buttons now";
    const restarted = await openGateway(after, next);
    const resent = await send(restarted.gateway, "s1", ["Other"]);
    expect(resent.choices).toEqual({ as: "buttons", choices: ["Ship", "Not yet"] });
    expect(await send(restarted.gateway, "s1", ["Other"])).toMatchObject({ repeated: true, choices: { as: "buttons", choices: ["Ship", "Not yet"] } });
    expect(next.posted).toEqual([{ text: ASK, choices: ["Ship", "Not yet"] }]);
  });
});

describe("the numbered list of choices", () => {
  const items = (html: string) => [...html.matchAll(/<ol(?: start="(\d+)")?>([\s\S]*?)<\/ol>/g)].map(([, start, list]) => ({ start: start ?? "1", items: [...list!.matchAll(/<li>(.*?)<\/li>/g)].map((item) => item[1]) }));

  it.each([
    ["a paragraph", "Which one?"],
    ["a numbered list of its own", "Two things:\n\n1. Fix the bill\n2. Delete the draft"],
    ["a numbered list of its own with parentheses", "Two things:\n\n1) Fix the bill\n2) Delete the draft"],
    ["a list with bullets", "Two things:\n\n- Fix the bill\n- Delete the draft"],
  ])("reads 1, 2, 3 in an email when the text ends with %s", (_, text) => {
    const lists = items(htmlOf(withNumbers(text, ["Agree", "Do not agree", "Later"])));
    expect(lists.at(-1)).toEqual({ start: "1", items: ["Agree", "Do not agree", "Later"] });
  });
});
