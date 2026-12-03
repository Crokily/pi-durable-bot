import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChannel } from "../src/channels/whatsapp/index.ts";
import type { ChannelAdapter, ChannelHttp, ChannelRequest, ChannelResponse, ChannelSink, Happening } from "../src/core/channel.ts";
import { APP_SECRET, PHONE_ID, TOKEN, VERIFY_TOKEN, WA, fakeWhatsApp, imageMessage, reactionMessage, signature, textMessage, webhook } from "./support/whatsapp.ts";

// The WhatsApp channel against a small Graph API server and webhook deliveries in Meta's shape: what it stores and
// when, what it makes of each message, and what it sends.

let dir: string;
let graph: Awaited<ReturnType<typeof fakeWhatsApp>>;
let channel: ChannelAdapter;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pots-whatsapp-"));
  writeFileSync(join(dir, "whatsapp.env"), `WHATSAPP_ACCESS_TOKEN=${TOKEN}\nWHATSAPP_APP_SECRET=${APP_SECRET}\nWHATSAPP_PHONE_NUMBER_ID=${PHONE_ID}\nWHATSAPP_VERIFY_TOKEN=${VERIFY_TOKEN}\n`);
  graph = await fakeWhatsApp();
});

afterEach(async () => {
  await channel?.stop();
  await graph.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The fake page server: the handler the channel serves, called as the page server calls it. */
function fakeHttp() {
  let handler: ((request: ChannelRequest) => Promise<ChannelResponse>) | undefined;
  const http: ChannelHttp = {
    serve: (serve) => {
      handler = serve;
      return { path: "/channel/ada/whatsapp", close: () => (handler = undefined) };
    },
    publicUrl: () => "https://pots.example.ts.net",
  };
  const get = (query: string) => {
    if (!handler) throw new Error("not served");
    return handler({ method: "GET", headers: {}, body: Buffer.alloc(0), url: `/channel/ada/whatsapp?${query}` });
  };
  /** A body exactly as given, signed as Meta signs it unless another signature is given. */
  const postRaw = (body: string, header = signature(body)) => {
    if (!handler) throw new Error("not served");
    return handler({ method: "POST", headers: { "x-hub-signature-256": header }, body: Buffer.from(body), url: "/channel/ada/whatsapp" });
  };
  const post = (payload: unknown, secret = APP_SECRET) => {
    const body = JSON.stringify(payload);
    return postRaw(body, signature(body, secret));
  };
  return { http, get, post, postRaw, served: () => handler !== undefined };
}

/** The sink, recording what the adapter stores. */
function sink(receive: ChannelSink["receive"] = async () => {}): ChannelSink & { stored: { eventId: string; raw: unknown }[]; logs: string[]; sendingTo: string[] } {
  const stored: { eventId: string; raw: unknown }[] = [];
  const logs: string[] = [];
  const sendingTo: string[] = [];
  return {
    stored,
    logs,
    sendingTo,
    receive: async (eventId, raw) => {
      await receive(eventId, raw);
      stored.push({ eventId, raw });
    },
    newestMessage: async () => undefined,
    logged: async () => [],
    threads: async () => [],
    places: async () => [],
    lastAlive: () => undefined,
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    sending: async (place) => {
      sendingTo.push(place);
    },
    log: (message) => logs.push(message),
  };
}

function make(http: ChannelHttp = fakeHttp().http): ChannelAdapter {
  return createChannel({ id: "whatsapp", type: "whatsapp", secrets: join(dir, "whatsapp.env") }, { botDir: dir, botName: "Pots", http, log: () => {} }, graph.url);
}

/** A fresh page server and the channel it serves, started with this sink. */
async function started(store: ReturnType<typeof sink> = sink()) {
  const page = fakeHttp();
  channel = make(page.http);
  await channel.start(store);
  return { page, store };
}

const place = `whatsapp:#${PHONE_ID}/${WA}`;
const message = (id: string) => `whatsapp:#${PHONE_ID}/${WA}/${id}`;
const person = `whatsapp:@${WA}`;

describe("the webhook", () => {
  it("answers Meta's challenge with the verify token, and refuses another", async () => {
    const { page } = await started();
    expect(await page.get(`hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=12345`)).toEqual({ status: 200, text: "12345" });
    expect((await page.get("hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345")).status).toBe(403);
    expect(await page.get("")).toMatchObject({ status: 403 });
  });

  it("refuses a delivery signed with another secret, and stores nothing", async () => {
    const { page, store } = await started();
    const answer = await page.post(webhook([textMessage("hello")]), "not-the-app-secret");
    expect(answer.status).toBe(401);
    expect(store.stored).toEqual([]);
  });

  it("checks the signature on the raw bytes, as Meta sent them, also with unicode escaped or not", async () => {
    const { page, store } = await started();
    const escaped = JSON.stringify(webhook([textMessage("café", { id: "wamid.in.esc" })])).replace("é", "\\u00e9");
    expect((await page.postRaw(escaped)).status).toBe(200);
    expect((await page.postRaw(JSON.stringify(webhook([textMessage("café 🎉", { id: "wamid.in.utf8" })])))).status).toBe(200);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["wa:wamid.in.esc", "wa:wamid.in.utf8"]);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    expect(happening!.text).toBe("café");
    const body = JSON.stringify(webhook([textMessage("hello")]));
    for (const header of [signature(body).toUpperCase(), `${signature(body)}00`, signature(body).replace("sha256=", "sha1="), ""]) {
      expect((await page.postRaw(body, header)).status).toBe(401);
    }
    expect(store.stored).toHaveLength(2);
  });

  it("stores a send WhatsApp could not deliver, and not the ones it delivered", async () => {
    const { page, store } = await started();
    const status = (id: string, value: string, errors?: unknown[]) => ({ id, status: value, timestamp: "1793080400", recipient_id: WA, ...(errors ? { errors } : {}) });
    const payload = webhook([]);
    payload.entry[0]!.changes[0]!.value = {
      ...payload.entry[0]!.changes[0]!.value,
      statuses: [status("wamid.out.1", "delivered"), status("wamid.out.2", "failed", [{ code: 131047, title: "Re-engagement message", message: "Re-engagement message" }])],
    } as typeof payload.entry[0]["changes"][0]["value"];
    expect((await page.post(payload)).status).toBe(200);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["wa-failed:wamid.out.2"]);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    expect(happening).toMatchObject({ kind: "system", fromMe: false, message: message("wamid.out.2"), place: { address: place, kind: "dm" }, at: 1793080400000 });
    expect(happening!.text).toMatch(/did not deliver.*131047.*24 hours/);
  });

  it("stores a message before it answers, and Meta's delivery again is stored again for the inbox to drop", async () => {
    const { page, store } = await started();
    expect((await page.post(webhook([textMessage("hello")]))).status).toBe(200);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["wa:wamid.in.1"]);
    expect((await page.post(webhook([textMessage("hello")]))).status).toBe(200);
    expect(store.stored).toHaveLength(2);
    expect(store.stored[0]!.eventId).toBe(store.stored[1]!.eventId);
  });

  it("leaves a delivery for another number of the same Meta app to that number's channel", async () => {
    const { page, store } = await started();
    expect((await page.post(webhook([textMessage("hello")], "999999999999999"))).status).toBe(200);
    expect(store.stored).toEqual([]);
    expect(store.logs.some((line) => line.includes("another number"))).toBe(true);
  });

  it("fails the request when the store fails, so Meta sends the event again", async () => {
    let fail = true;
    const store = sink(async () => {
      if (fail) {
        fail = false;
        throw new Error("disk is full");
      }
    });
    const { page } = await started(store);
    await expect(page.post(webhook([textMessage("hello")]))).rejects.toThrow("disk is full");
    expect((await page.post(webhook([textMessage("hello")]))).status).toBe(200);
    expect(store.stored).toHaveLength(1);
  });
});

describe("what the bot sees", () => {
  beforeEach(async () => {
    await started();
  });

  it("makes a text message a happening in the person's DM", async () => {
    const [raw] = await channel.translate({ ...textMessage("when do we launch?"), phoneNumberId: PHONE_ID });
    expect(raw).toEqual({
      kind: "message",
      at: 1793080400000,
      place: { address: place, kind: "dm", name: "Alice" },
      person: { address: person, name: "Alice" },
      message: message("wamid.in.1"),
      fromMe: false,
      text: "when do we launch?",
    });
  });

  it("marks the message a reply answers", async () => {
    const [happening] = await channel.translate({ ...textMessage("yes", { replyTo: "wamid.in.0" }), phoneNumberId: PHONE_ID });
    expect(happening!.replyTo).toBe(message("wamid.in.0"));
  });

  it("makes a reaction an event about the message it is on", async () => {
    const [added] = await channel.translate({ ...reactionMessage("wamid.in.1", "👍"), phoneNumberId: PHONE_ID });
    expect(added).toMatchObject({ kind: "reaction_added", message: message("wamid.in.1"), text: "👍", place: { address: place, kind: "dm" } });
    const [removed] = await channel.translate({ ...reactionMessage("wamid.in.1", ""), phoneNumberId: PHONE_ID });
    expect(removed).toMatchObject({ kind: "reaction_removed", text: "" });
  });

  it("takes the old reaction away when a person replaces it or clears it", async () => {
    const store = sink();
    const prior = { message: { id: "wamid.in.0", from: WA, timestamp: "1793080300", type: "reaction", reaction: { message_id: "wamid.in.1", emoji: "👍" } }, contact: { wa_id: WA }, phoneNumberId: PHONE_ID };
    store.logged = async () => [prior];
    await started(store);
    const replaced = await channel.translate({ ...reactionMessage("wamid.in.1", "👎"), phoneNumberId: PHONE_ID });
    expect(replaced.map((h) => [h.kind, h.text])).toEqual([["reaction_removed", "👍"], ["reaction_added", "👎"]]);
    const cleared = await channel.translate({ ...reactionMessage("wamid.in.1", ""), phoneNumberId: PHONE_ID });
    expect(cleared.map((h) => [h.kind, h.text])).toEqual([["reaction_removed", "👍"]]);
  });

  it("gives an image as a file with its caption, fetched by the adapter later", async () => {
    const [happening] = await channel.translate({ ...imageMessage("MEDIA1", "the screen"), phoneNumberId: PHONE_ID });
    expect(happening).toMatchObject({ kind: "message", text: "the screen", files: [{ url: "whatsapp-file:MEDIA1", type: "image/jpeg" }] });
  });

  it("gives a location as its coordinates and name, and an unknown type as a word", async () => {
    const [location] = await channel.translate({
      message: { id: "wamid.loc", from: WA, timestamp: "1793080400", type: "location", location: { latitude: -23.55, longitude: -46.63, name: "Office" } },
      contact: { wa_id: WA },
      phoneNumberId: PHONE_ID,
    });
    expect(location).toMatchObject({ kind: "message", text: "-23.55,-46.63 — Office" });
    const [unknown] = await channel.translate({ message: { id: "wamid.x", from: WA, timestamp: "1793080400", type: "poll" }, phoneNumberId: PHONE_ID });
    expect(unknown).toMatchObject({ kind: "message", text: "[poll message]" });
  });

  it("gives a reply to a form, a number change and a sticker without a type, not nothing", async () => {
    const at = { from: WA, timestamp: "1793080400" };
    const [flow] = await channel.translate({ message: { id: "wamid.f", ...at, type: "interactive", interactive: { type: "nfm_reply" } }, phoneNumberId: PHONE_ID });
    expect(flow).toMatchObject({ kind: "message", text: "[interactive message]" });
    const [button] = await channel.translate({ message: { id: "wamid.b", ...at, type: "interactive", interactive: { type: "button_reply", button_reply: { id: "deploy:prod", title: "Production" } } }, phoneNumberId: PHONE_ID });
    expect(button).toMatchObject({ kind: "interaction", text: "Production" });
    const [system] = await channel.translate({ message: { id: "wamid.s", ...at, type: "system", system: { body: "Alice changed from 5511999999999 to 5511888888888" } }, phoneNumberId: PHONE_ID });
    expect(system).toMatchObject({ kind: "system", text: "Alice changed from 5511999999999 to 5511888888888" });
    const [sticker] = await channel.translate({ message: { id: "wamid.st", ...at, type: "sticker", sticker: { id: "MEDIA2" } }, phoneNumberId: PHONE_ID });
    expect(sticker!.files).toEqual([{ url: "whatsapp-file:MEDIA2", type: "image/webp" }]);
  });

  it("keeps a wamid that holds a slash whole, and refuses an address that is not WhatsApp's", async () => {
    const id = "wamid.HBgN+ab/cd==";
    expect(channel.placeOf(message(id))).toBe(place);
    await channel.send(message(id), "yes", "send-5");
    expect(graph.calls.at(-1)!.body.context).toEqual({ message_id: id });
    expect(() => channel.placeOf("whatsapp:#abc/def")).toThrow("not a whatsapp address");
    expect(() => channel.placeOf("whatsapp:@a/b")).toThrow("not a whatsapp address");
    expect(() => channel.placeOf("slack:#C1")).toThrow("not a whatsapp address");
  });

  it("gives the bot's own send as its message", async () => {
    const sent = { id: "wamid.out.9", to: message("wamid.out.9"), text: "on it", at: 1793080400000 };
    const [happening] = await channel.translate({ sent, sendId: "send-1" });
    expect(happening).toMatchObject({ kind: "message", fromMe: true, text: "on it", sendId: "send-1", place: { address: place, kind: "dm" } });
  });
});

describe("sending", () => {
  let store: ReturnType<typeof sink>;
  beforeEach(async () => {
    ({ store } = await started());
  });

  it("posts a text to the person's number, and the outbox stores the bot's own message", async () => {
    const sent = await channel.send(place, "on it", "send-1");
    expect(sent.message).toBe(message("wamid.out.1"));
    expect(sent.place).toBe(place);
    expect(graph.calls.at(-1)!.body).toMatchObject({ messaging_product: "whatsapp", recipient_type: "individual", to: WA, type: "text", text: { preview_url: false, body: "on it" } });
    expect(sent.raw).toMatchObject({ sent: { id: "wamid.out.1", to: message("wamid.out.1"), text: "on it" }, sendId: "send-1" });
    expect(graph.calls.at(-1)!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("writes to a person's DM when given the person", async () => {
    const sent = await channel.send(person, "hi", "send-4");
    expect(sent.place).toBe(place);
    expect(sent.message).toBe(message("wamid.out.1"));
    expect(graph.calls.at(-1)!.body.to).toBe(WA);
  });

  it("writes Markdown as WhatsApp's, and leaves a fenced block alone", async () => {
    await channel.send(place, "**bold** and [the page](https://example.com)\n```\n**not bold** [not a link](x)\n```", "send-f");
    expect(graph.calls.at(-1)!.body.text.body).toBe("*bold* and the page (https://example.com)\n```\n**not bold** [not a link](x)\n```");
  });

  it("quotes the message it answers", async () => {
    await channel.send(message("wamid.in.1"), "yes", "send-2");
    expect(graph.calls.at(-1)!.body.context).toEqual({ message_id: "wamid.in.1" });
  });

  it("refuses a text over WhatsApp's 4096 characters before it goes out", () => {
    expect(channel.checkText!(place, "x".repeat(4096))).toBeUndefined();
    expect(channel.checkText!(place, "x".repeat(4097))).toContain("4096");
  });

  it("sets and removes a reaction", async () => {
    await channel.react(message("wamid.in.1"), "👍", false);
    expect(graph.calls.at(-1)!.body).toMatchObject({ type: "reaction", reaction: { message_id: "wamid.in.1", emoji: "👍" } });
    await channel.react(message("wamid.in.1"), "👍", true);
    expect(graph.calls.at(-1)!.body.reaction.emoji).toBe("");
  });

  it("marks the message read and shows the typing sign", async () => {
    await channel.working!.show(message("wamid.in.1"));
    expect(graph.calls.at(-1)!.body).toMatchObject({ status: "read", message_id: "wamid.in.1", typing_indicator: { type: "text" } });
  });

  it("stores a message sent with call as the bot's own, after the typing there stops, and a reaction not", async () => {
    await channel.call("messages", { messaging_product: "whatsapp", to: WA, type: "text", text: { body: "from a script" } });
    expect(store.sendingTo).toEqual([place]);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["call:wamid.out.1"]);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    expect(happening).toMatchObject({ kind: "message", fromMe: true, text: "from a script", message: message("wamid.out.1") });
    await channel.call("messages", { messaging_product: "whatsapp", to: WA, type: "reaction", reaction: { message_id: "wamid.in.1", emoji: "👍" } });
    expect(store.stored).toHaveLength(1);
    await channel.call("GET /MEDIA1", { fields: "url" });
    expect(graph.calls.at(-1)).toMatchObject({ method: "GET", path: "/v25.0/MEDIA1?fields=url" });
  });

  it("never sends the token to a media URL on another host, or over plain HTTP", async () => {
    for (const url of ["https://lookaside.fbsbx.com.evil.example/x", "http://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1", "https://example.com/fbcdn.net"]) {
      graph.script({ json: { url } });
      await expect(channel.fetchFile!({ url: "whatsapp-file:MEDIA1" }, AbortSignal.timeout(5_000))).rejects.toThrow("not one of its hosts");
    }
    await expect(channel.fetchFile!({ url: "whatsapp-file:../me" }, AbortSignal.timeout(5_000))).rejects.toThrow("not a WhatsApp file URL");
  });

  it("downloads a file from WhatsApp's hosts with the token, and nowhere else", async () => {
    graph.file("MEDIA1", new Uint8Array([1, 2, 3]));
    const stream = await channel.fetchFile!({ url: "whatsapp-file:MEDIA1", type: "image/jpeg" }, AbortSignal.timeout(5_000));
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk as Uint8Array);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
    expect(graph.calls.filter((call) => call.path === "/v25.0/MEDIA1")[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(graph.calls.find((call) => call.path === "/media/MEDIA1")!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("says what to do when the 24-hour window is closed", async () => {
    graph.script({ status: 400, json: { error: { message: "Re-engagement message", code: 131047, error_data: { details: "Message failed to send because more than 24 hours have passed" } } } });
    await expect(channel.send(place, "hello", "send-3")).rejects.toThrow(/24 hours/);
  });
});

describe("starting", () => {
  it("needs the page server, because WhatsApp pushes its events", async () => {
    channel = createChannel({ id: "whatsapp", type: "whatsapp", secrets: join(dir, "whatsapp.env") }, { botDir: dir, botName: "Pots", log: () => {} }, graph.url);
    await expect(channel.start(sink())).rejects.toThrow("needs Pots' page server");
  });

  it("says the token is wrong when Meta does not accept it, and never prints it", async () => {
    graph.script({ status: 401, json: { error: { message: "Invalid OAuth access token", code: 190 } } });
    const page = fakeHttp();
    channel = make(page.http);
    const failed = await channel.start(sink()).then(() => undefined, (error: Error) => error.message);
    expect(failed).toContain("WhatsApp does not accept the access token");
    expect(failed).not.toContain(TOKEN);
  });

  it("is the number itself, with the name Meta verified", async () => {
    const { page } = await started();
    expect(channel.me).toEqual({ address: person, name: "Pots", realName: "Pots", bot: true });
    expect(page.served()).toBe(true);
  });
});
