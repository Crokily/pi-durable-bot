import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { createChannel } from "../src/channels/whatsapp/index.ts";
import type { ChannelAdapter, ChannelHttp, ChannelRequest, ChannelResponse, ChannelSink, Happening } from "../src/core/channel.ts";
import type { PlaceWake } from "../src/core/wake.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { MessageLog } from "../src/gateway/log.ts";
import { PageHost } from "../src/pages/host.ts";
import { FILES_DIR, SETTINGS } from "./support/core.ts";
import { WAIT_MS } from "./support/limits.ts";
import { APP_SECRET, BSUID, PHONE_ID, TOKEN, VERIFY_TOKEN, WA, changes, fakeWhatsApp, imageMessage, reactionMessage, signature, statusUpdate, textMessage, webhook } from "./support/whatsapp.ts";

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

function sink(receive: ChannelSink["receive"] = async () => {}): ChannelSink & { stored: { eventId: string; raw: unknown }[]; logs: string[]; sendingTo: string[] } {
  const stored: { eventId: string; raw: unknown }[] = [];
  const logs: string[] = [];
  const sendingTo: string[] = [];
  const store = async (eventId: string, raw: unknown) => {
    await receive(eventId, raw);
    stored.push({ eventId, raw });
  };
  return {
    stored,
    logs,
    sendingTo,
    receive: store,
    store,
    connection: () => {},
    firstStart: true,
    logged: async () => [],
    threads: async () => [],
    places: async () => [],
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    sending: async (place) => {
      sendingTo.push(place);
    },
    log: (message) => logs.push(message),
  };
}

function make(http: ChannelHttp = fakeHttp().http, requestMs?: number): ChannelAdapter {
  return createChannel({ id: "whatsapp", type: "whatsapp", secrets: join(dir, "whatsapp.env") }, { botDir: dir, botName: "Pots", http, log: () => {} }, graph.url, undefined, requestMs);
}

async function started(store: ReturnType<typeof sink> = sink(), requestMs?: number) {
  const page = fakeHttp();
  channel = make(page.http, requestMs);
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

  it("stores each receipt of a message of the bot apart, with who, where and when, and Meta's delivery again under the same ID", async () => {
    const { page, store } = await started();
    const payload = statusUpdate(
      { status: "sent", conversation: { id: "c1", expiration_timestamp: "1793166800", origin: { type: "service" } }, pricing: { billable: false, pricing_model: "PMP", type: "free_customer_service", category: "service" } },
      { status: "delivered", timestamp: "1793080401" },
      { status: "read", timestamp: "1793080700" },
      { status: "played", timestamp: "1793080800" },
    );
    expect((await page.post(payload)).status).toBe(200);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["wa-sent:wamid.out.1", "wa-delivered:wamid.out.1", "wa-read:wamid.out.1", "wa-played:wamid.out.1"]);
    await page.post(payload);
    expect(new Set(store.stored.map((entry) => entry.eventId)).size).toBe(4);
    const happenings = (await Promise.all(store.stored.slice(0, 4).map((entry) => channel.translate(entry.raw)))).flat();
    expect(happenings.map((h) => [h.text, h.at])).toEqual([["sent", 1793080400000], ["delivered", 1793080401000], ["read", 1793080700000], ["played", 1793080800000]]);
    for (const h of happenings) {
      expect(h).toMatchObject({ kind: "receipt", place: { address: place, kind: "dm" }, message: message("wamid.out.1"), person: { address: person, name: "Alice" }, fromMe: false });
    }
  });

  it("stores each reader's receipt of one message in a group", async () => {
    const { page, store } = await started();
    const read = (participant: string) => ({ status: "read", recipient_id: "120363012345678901", recipient_type: "group", recipient_participant_id: participant });
    await page.post(statusUpdate(read(WA), read("5511777777777")));
    expect(store.stored).toHaveLength(2);
    expect(store.stored[0]!.eventId).not.toBe(store.stored[1]!.eventId);
    const readers = (await Promise.all(store.stored.map((entry) => channel.translate(entry.raw)))).flat().map((h) => h.person);
    expect(readers).toEqual([{ address: person, name: "Alice" }, { address: "whatsapp:@5511777777777" }]);
  });

  it("stores the fields and statuses it has no word for, by Meta's name, with their data", async () => {
    const { page, store } = await started();
    const metadata = { display_phone_number: "5511999999999", phone_number_id: PHONE_ID };
    const preferences = { messaging_product: "whatsapp", metadata, contacts: [{ wa_id: WA, profile: { name: "Alice" } }], user_preferences: [{ wa_id: WA, detail: "User requested to stop marketing messages", category: "marketing_messages", value: "stop", timestamp: 1793080500 }] };
    const restricted = { event: "ACCOUNT_RESTRICTION", restriction_info: [{ restriction_type: "RESTRICTED_BIZ_INITIATED_MESSAGING", expiration: 1793180400 }] };
    const errors = [{ code: 130429, title: "Rate limit hit", message: "Rate limit hit", error_data: { details: "Message failed to send because there were too many messages sent from this phone number in a short period of time" } }];
    const account = { ...changes({ field: "account_update", value: restricted }) };
    Object.assign(account.entry[0]!, { time: 1793080600 });
    for (const payload of [changes({ field: "user_preferences", value: preferences }), account, account, changes({ field: "messages", value: { messaging_product: "whatsapp", metadata, errors } })]) {
      expect((await page.post(payload)).status).toBe(200);
    }
    await page.post(statusUpdate({ type: "payment", status: "captured", payment: { reference_id: "r1", amount: { value: 100, offset: 100 }, currency: "INR" } }));
    const [preference, first, again, error, payment] = store.stored;
    expect(first!.eventId).toBe(again!.eventId);
    const receivedAt = 1793080999000;
    const translate = async (entry: typeof preference) => (await channel.translate(entry!.raw, receivedAt))[0];
    expect(await translate(preference)).toEqual({ kind: "other", at: receivedAt, place: { address: place, kind: "dm", name: "Alice" }, person: { address: person, name: "Alice" }, fromMe: false, text: "user_preferences", raw: { field: "user_preferences", value: preferences } });
    expect(await translate(first)).toEqual({ kind: "other", at: 1793080600000, fromMe: false, text: "account_update", raw: { field: "account_update", value: restricted } });
    expect(await translate(error)).toMatchObject({ kind: "other", at: receivedAt, text: "errors", raw: { value: { errors } } });
    expect(await translate(payment)).toMatchObject({ kind: "other", text: "payment captured", message: message("wamid.out.1"), person: { address: person }, raw: { payment: { reference_id: "r1" } } });
  });

  it("stores a send WhatsApp could not deliver, and says why", async () => {
    const { page, store } = await started();
    expect((await page.post(statusUpdate({ id: "wamid.out.2", status: "failed", errors: [{ code: 131047, title: "Re-engagement message", message: "Re-engagement message" }] }))).status).toBe(200);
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

  it("keeps a message for another number of the same Meta app, and answers it from that number, as Meta sends it nowhere else", async () => {
    const { page, store } = await started();
    const other = "999999999999999";
    expect((await page.post(webhook([textMessage("hello")], other))).status).toBe(200);
    expect((await page.post(webhook([textMessage("again", { id: "wamid.in.2" })], other))).status).toBe(200);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["wa:wamid.in.1", "wa:wamid.in.2"]);
    expect(store.logs.filter((line) => line.includes("another number"))).toHaveLength(1);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    expect(happening).toMatchObject({ place: { address: `whatsapp:#${other}/${WA}` }, message: `whatsapp:#${other}/${WA}/wamid.in.1` });
    await channel.send(happening!.message!, "hi", "send-o");
    expect(graph.calls.at(-1)).toMatchObject({ method: "POST", path: `/v25.0/${other}/messages`, body: { to: WA, context: { message_id: "wamid.in.1" } } });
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
    const stored = { ...textMessage("when do we launch?"), phoneNumberId: PHONE_ID };
    const [raw] = await channel.translate(stored);
    expect(raw).toEqual({
      kind: "message",
      at: 1793080400000,
      place: { address: place, kind: "dm", name: "Alice" },
      person: { address: person, name: "Alice" },
      message: message("wamid.in.1"),
      fromMe: false,
      text: "when do we launch?",
      raw: stored,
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
    expect(removed).toMatchObject({ kind: "reaction_removed", text: "👍" });
    const [unknown] = await channel.translate({ ...reactionMessage("wamid.in.0", ""), phoneNumberId: PHONE_ID });
    expect(unknown).toMatchObject({ kind: "reaction_removed", message: message("wamid.in.0"), text: "" });
  });

  it("takes the old reaction away when a person replaces it or clears it, also after a restart", async () => {
    const kinds = (happenings: Happening[]) => happenings.map((h) => [h.kind, h.text]);
    expect(kinds(await channel.translate({ ...reactionMessage("wamid.in.1", "👍"), phoneNumberId: PHONE_ID }))).toEqual([["reaction_added", "👍"]]);
    expect(kinds(await channel.translate({ ...reactionMessage("wamid.in.1", "👎"), phoneNumberId: PHONE_ID }))).toEqual([["reaction_removed", "👍"], ["reaction_added", "👎"]]);
    expect(kinds(await channel.translate({ ...reactionMessage("wamid.in.1", "👎"), phoneNumberId: PHONE_ID }))).toEqual([["reaction_removed", "👍"], ["reaction_added", "👎"]]);
    await channel.stop();
    await started();
    expect(kinds(await channel.translate({ ...reactionMessage("wamid.in.1", ""), phoneNumberId: PHONE_ID }))).toEqual([["reaction_removed", "👎"]]);
    const state = join(dir, "channels", "whatsapp.json");
    expect(JSON.parse(readFileSync(state, "utf8")).reactions[message("wamid.in.1")]).toMatchObject({ emoji: "", replaced: "👎" });
    if (process.platform !== "win32") expect(statSync(state).mode & 0o777).toBe(0o600);
  });

  it("gives a reaction older than the one it knows, which Meta delivered late, as given then and replaced since", async () => {
    const at = (emoji: string, id: string, timestamp: string) => ({
      message: { id, from: WA, timestamp, type: "reaction", reaction: { message_id: "wamid.in.1", emoji } },
      contact: { wa_id: WA },
      phoneNumberId: PHONE_ID,
    });
    expect((await channel.translate(at("👎", "wamid.r.2", "1793080500"))).map((h) => h.text)).toEqual(["👎"]);
    expect((await channel.translate(at("👍", "wamid.r.1", "1793080400"))).map((h) => [h.kind, h.text, h.at])).toEqual([
      ["reaction_added", "👍", 1793080400000],
      ["reaction_removed", "👍", 1793080500000],
    ]);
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
    const [unknown] = await channel.translate({ message: { id: "wamid.i", ...at, type: "interactive", interactive: { type: "call_permission_reply" } }, phoneNumberId: PHONE_ID });
    expect(unknown).toMatchObject({ kind: "message", text: "[interactive message]" });
    const answers = '{"flow_token":"t1","size":"M"}';
    const [flow] = await channel.translate({
      message: { id: "wamid.f", ...at, context: { from: "15550783881", id: "wamid.out.flow" }, type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { name: "flow", body: "Sent", response_json: answers } } },
      phoneNumberId: PHONE_ID,
    });
    expect(flow).toMatchObject({ kind: "form", message: message("wamid.out.flow"), text: `submitted flow: ${answers}` });
    const [button] = await channel.translate({
      message: { id: "wamid.b", ...at, context: { from: "15550783881", id: "wamid.out.ask" }, type: "interactive", interactive: { type: "button_reply", button_reply: { id: "deploy:prod", title: "Production" } } },
      phoneNumberId: PHONE_ID,
    });
    expect(button).toMatchObject({ kind: "interaction", message: message("wamid.out.ask"), text: 'clicked button "Production" (id deploy:prod)' });
    const [item] = await channel.translate({ message: { id: "wamid.l", ...at, type: "interactive", interactive: { type: "list_reply", list_reply: { id: "size:m", title: "Medium" } } }, phoneNumberId: PHONE_ID });
    expect(item).toMatchObject({ kind: "interaction", message: message("wamid.l"), text: 'clicked list item "Medium" (id size:m)' });
    const [quick] = await channel.translate({ message: { id: "wamid.q", ...at, context: { id: "wamid.out.t" }, type: "button", button: { text: "Stop promotions", payload: "stop" } }, phoneNumberId: PHONE_ID });
    expect(quick).toMatchObject({ kind: "interaction", message: message("wamid.out.t"), text: 'clicked button "Stop promotions" (payload stop)' });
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

describe("people with a username, by their business-scoped user ID (Meta's payloads)", () => {
  const hidden = {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "102290129340398",
        changes: [
          {
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550783881", phone_number_id: PHONE_ID },
              contacts: [{ profile: { name: "Sheena Nelson", username: "realsheenanelson" }, user_id: "US.13491208655302741918", parent_user_id: "US.ENT.11815799212886844830" }],
              messages: [
                {
                  from_user_id: "US.13491208655302741918",
                  from_parent_user_id: "US.ENT.11815799212886844830",
                  id: "wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=",
                  timestamp: "1749416383",
                  type: "text",
                  text: { body: "Does it come in another color?" },
                },
              ],
            },
            field: "messages",
          },
        ],
      },
    ],
  };
  const sheena = "US.13491208655302741918";
  const dm = `whatsapp:#${PHONE_ID}/${sheena}`;

  it("puts a person without a phone number in their own DM, by the BSUID, and answers with recipient", async () => {
    const { page, store } = await started();
    expect((await page.post(hidden)).status).toBe(200);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    const { raw, ...common } = happening!;
    expect(raw).toEqual(store.stored[0]!.raw);
    expect(common).toEqual({
      kind: "message",
      at: 1749416383000,
      place: { address: dm, kind: "dm", name: "Sheena Nelson" },
      person: { address: `whatsapp:@${sheena}`, name: "realsheenanelson", realName: "Sheena Nelson" },
      message: `${dm}/wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=`,
      fromMe: false,
      text: "Does it come in another color?",
    });
    const sent = await channel.send(happening!.message!, "Yes, in blue.", "send-b");
    expect(sent.place).toBe(dm);
    const body = graph.calls.at(-1)!.body;
    expect(body).toMatchObject({ recipient: sheena, type: "text", context: { message_id: "wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=" } });
    expect(body).not.toHaveProperty("to");
    await channel.send(`whatsapp:@${sheena}`, "And in red.", "send-c");
    expect(graph.calls.at(-1)!.body).toMatchObject({ recipient: sheena });
    await channel.react(happening!.message!, "👍", false);
    expect(graph.calls.at(-1)!.body).toMatchObject({ recipient: sheena, type: "reaction" });
    expect(graph.calls.at(-1)!.body).not.toHaveProperty("to");
  });

  it("keys a person by the BSUID also when WhatsApp gives the phone number, so a hidden number later keeps the same DM", async () => {
    const { page, store } = await started();
    const shown = textMessage("hi", { id: "wamid.in.p" });
    const payload = webhook([{ message: { ...shown.message, from_user_id: BSUID }, contact: { wa_id: WA, user_id: BSUID, profile: { name: "Alice" } } }]);
    expect((await page.post(payload)).status).toBe(200);
    const later = webhook([{ message: { id: "wamid.in.h", from_user_id: BSUID, timestamp: "1793080500", type: "text", text: { body: "me again" } }, contact: { user_id: BSUID, profile: { name: "Alice", username: "alice" } } }]);
    expect((await page.post(later)).status).toBe(200);
    const places = await Promise.all(store.stored.map(async (entry) => (await channel.translate(entry.raw))[0]!.place!.address));
    expect(places).toEqual([`whatsapp:#${PHONE_ID}/${BSUID}`, `whatsapp:#${PHONE_ID}/${BSUID}`]);
  });

  it("writes to a person's phone number and BSUID once a webhook showed both, and finds them from either after a restart", async () => {
    const { page, store } = await started();
    const real = webhook([{ message: { from: WA, from_user_id: BSUID, id: "wamid.live.1", timestamp: "1796348666", type: "text", text: { body: "can you read me now?" } }, contact: { profile: { name: "Colin" }, wa_id: WA, user_id: BSUID } }]);
    expect((await page.post(real)).status).toBe(200);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    const dm = `whatsapp:#${PHONE_ID}/${BSUID}`;
    expect(happening).toMatchObject({ place: { address: dm }, person: { address: `whatsapp:@${BSUID}`, name: "Colin" } });
    await channel.send(happening!.message!, "yes", "send-l1");
    expect(graph.calls.at(-1)!.body).toMatchObject({ to: WA, recipient: BSUID, context: { message_id: "wamid.live.1" } });
    await channel.react(happening!.message!, "👍", false);
    expect(graph.calls.at(-1)!.body).toMatchObject({ to: WA, recipient: BSUID, type: "reaction" });
    await channel.stop();
    const again = await started();
    const failed = webhook([]);
    failed.entry[0]!.changes[0]!.value = {
      ...failed.entry[0]!.changes[0]!.value,
      contacts: undefined,
      messages: undefined,
      statuses: [{ id: "wamid.out.9", status: "failed", timestamp: "1796348700", recipient_id: WA, errors: [{ code: 131047, title: "Re-engagement message" }] }],
    } as unknown as typeof failed.entry[0]["changes"][0]["value"];
    expect((await again.page.post(failed)).status).toBe(200);
    expect((await channel.translate(again.store.stored[0]!.raw))[0]).toMatchObject({ kind: "system", place: { address: dm }, message: `${dm}/wamid.out.9` });
    await channel.call("messages", { messaging_product: "whatsapp", to: `+${WA}`, type: "text", text: { body: "by number" } });
    expect(again.store.sendingTo.at(-1)).toBe(dm);
    expect((await channel.translate(again.store.stored.at(-1)!.raw))[0]).toMatchObject({ place: { address: dm }, text: "by number" });
  });

  it("gives a lone contact to a lone message, and not to a message of another person beside it", async () => {
    const { page, store } = await started();
    const payload = webhook([]);
    payload.entry[0]!.changes[0]!.value = {
      ...payload.entry[0]!.changes[0]!.value,
      contacts: [{ profile: { name: "Ana" }, user_id: "BR.111" }],
      messages: [
        { id: "wamid.a", from_user_id: "BR.111", timestamp: "1793080400", type: "text", text: { body: "from Ana" } },
        { id: "wamid.b", from_user_id: "BR.222", timestamp: "1793080400", type: "text", text: { body: "from Bo" } },
      ],
    } as unknown as typeof payload.entry[0]["changes"][0]["value"];
    expect((await page.post(payload)).status).toBe(200);
    expect((await channel.translate(store.stored[0]!.raw))[0]!.person).toEqual({ address: "whatsapp:@BR.111", name: "Ana" });
    expect((await channel.translate(store.stored[1]!.raw))[0]!.person).toEqual({ address: "whatsapp:@BR.222" });
  });

  it("gives each message of a delivery its own person's name, and none that is not theirs", async () => {
    const { page, store } = await started();
    const payload = webhook([]);
    payload.entry[0]!.changes[0]!.value = {
      ...payload.entry[0]!.changes[0]!.value,
      contacts: [
        { profile: { name: "Ana" }, user_id: "BR.111" },
        { profile: { name: "Bo" }, user_id: "BR.222" },
      ],
      messages: [
        { id: "wamid.a", from_user_id: "BR.222", timestamp: "1793080400", type: "text", text: { body: "from Bo" } },
        { id: "wamid.b", from_user_id: "BR.333", timestamp: "1793080400", type: "text", text: { body: "from someone else" } },
      ],
    } as unknown as typeof payload.entry[0]["changes"][0]["value"];
    expect((await page.post(payload)).status).toBe(200);
    const [bo] = await channel.translate(store.stored[0]!.raw);
    expect(bo).toMatchObject({ person: { address: "whatsapp:@BR.222", name: "Bo" } });
    const [other] = await channel.translate(store.stored[1]!.raw);
    expect(other!.person).toEqual({ address: "whatsapp:@BR.333" });
  });

  it("gives a message that names nobody without a place, never as a DM of everyone so", async () => {
    await started();
    const stored = { message: { id: "wamid.n", timestamp: "1793080400", type: "text", text: { body: "?" } }, phoneNumberId: PHONE_ID };
    expect(await channel.translate(stored)).toEqual([{ kind: "other", at: 1793080400000, fromMe: false, text: "message text", raw: stored }]);
  });

  it("puts a send WhatsApp could not deliver to a BSUID in that person's DM", async () => {
    const { page, store } = await started();
    const payload = webhook([]);
    payload.entry[0]!.changes[0]!.value = {
      ...payload.entry[0]!.changes[0]!.value,
      contacts: undefined,
      messages: undefined,
      statuses: [{ id: "wamid.out.7", status: "failed", timestamp: "1750030073", recipient_user_id: sheena, errors: [{ code: 131047, title: "Re-engagement message" }] }],
    } as unknown as typeof payload.entry[0]["changes"][0]["value"];
    expect((await page.post(payload)).status).toBe(200);
    const [happening] = await channel.translate(store.stored[0]!.raw);
    expect(happening).toMatchObject({ kind: "system", place: { address: dm }, message: `${dm}/wamid.out.7` });
  });

  it("stores a message sent with call to a BSUID in that person's DM, and one to a written-out phone number in theirs", async () => {
    const { store } = await started();
    await channel.call("messages", { messaging_product: "whatsapp", recipient: sheena, type: "text", text: { body: "from a script" } });
    expect(store.sendingTo).toEqual([dm]);
    expect(store.stored.map((entry) => entry.eventId)).toEqual(["call:wamid.out.1"]);
    expect((await channel.translate(store.stored[0]!.raw))[0]).toMatchObject({ place: { address: dm }, fromMe: true, text: "from a script" });
    await channel.call("messages", { messaging_product: "whatsapp", to: "+55 11 99999-9999", type: "text", text: { body: "by number" } });
    expect(store.sendingTo.at(-1)).toBe(`whatsapp:#${PHONE_ID}/5511999999999`);
    await channel.call(`/${PHONE_ID}/messages?fields=id`, { messaging_product: "whatsapp", to: WA, recipient: sheena, type: "text", text: { body: "both" } });
    expect(store.sendingTo.at(-1)).toBe(`whatsapp:#${PHONE_ID}/${WA}`);
    expect((await channel.translate(store.stored.at(-1)!.raw))[0]).toMatchObject({ place: { address: `whatsapp:#${PHONE_ID}/${WA}` }, text: "both" });
  });

  it("writes to a person from the number they wrote to, when it is another number of the app", async () => {
    const other = "999999999999999";
    const known: string[] = [];
    const store = sink();
    store.places = async () => known;
    await started(store);
    await channel.send(`whatsapp:@${sheena}`, "hi", "send-p1");
    expect(graph.calls.at(-1)!.path).toBe(`/v25.0/${PHONE_ID}/messages`);
    known.push(`whatsapp:#${other}/${sheena}`, `whatsapp:#${PHONE_ID}/${WA}`);
    const sent = await channel.send(`whatsapp:@${sheena}`, "hi", "send-p2");
    expect(graph.calls.at(-1)!.path).toBe(`/v25.0/${other}/messages`);
    expect(sent.place).toBe(`whatsapp:#${other}/${sheena}`);
    known.push(dm);
    await channel.send(`whatsapp:@${sheena}`, "hi", "send-p3");
    expect(graph.calls.at(-1)!.path).toBe(`/v25.0/${PHONE_ID}/messages`);
  });

  it("puts a changed number's notice in the DM the person had, and says where they write now", async () => {
    await started();
    const change = (type: string, system: Record<string, string>, from?: string) => ({
      message: { ...(from ? { from } : {}), id: `wamid.sys.${type}`, timestamp: "1793080400", type: "system", system: { type, ...system } },
      phoneNumberId: PHONE_ID,
    });
    const [number] = await channel.translate(
      change("user_changed_number", { body: "User A changed from 5511999999999 to 5511888888888", wa_id: "5511888888888", user_id: "BR.999", previous_user_id: BSUID }, WA),
    );
    expect(number).toMatchObject({ kind: "system", place: { address: `whatsapp:#${PHONE_ID}/${BSUID}` } });
    expect(number!.text).toBe(`User A changed from 5511999999999 to 5511888888888; their messages come in whatsapp:#${PHONE_ID}/BR.999 from now on`);
    const [id] = await channel.translate(change("user_changed_user_id", { body: `User changed from ${BSUID} to BR.999`, user_id: "BR.999", previous_user_id: BSUID }));
    expect(id).toMatchObject({ place: { address: `whatsapp:#${PHONE_ID}/${BSUID}` }, text: `User changed from ${BSUID} to BR.999; their messages come in whatsapp:#${PHONE_ID}/BR.999 from now on` });
  });
});

async function withGateway(body: (gateway: Gateway, page: ReturnType<typeof fakeHttp>, wakes: PlaceWake[]) => Promise<void>) {
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const gateway = await Gateway.open(sql, { bot: "ada", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "timer" }), filesDir: FILES_DIR, print: () => {} });
  const wakes: PlaceWake[] = [];
  const page = fakeHttp();
  channel = make(page.http);
  try {
    await gateway.start({ name: "Ada", isWorkingOn: () => false, responsibilities: async () => "", deliver: async (wake) => ({ submission: String(wakes.push(wake)) }) }, [channel]);
    await body(gateway, page, wakes);
  } finally {
    await gateway.stop();
    await sql.close();
  }
}

describe("a message whose address has a phone number, once WhatsApp gives the person's BSUID", () => {
  const dm = `whatsapp:#${PHONE_ID}/${BSUID}`;
  const contacts = [{ wa_id: WA, user_id: BSUID, profile: { name: "Alice" } }];
  const status = (id: string, value: string) => {
    const payload = statusUpdate({ id, status: value, recipient_user_id: BSUID });
    Object.assign(payload.entry[0]!.changes[0]!.value, { contacts });
    return payload;
  };

  it("shows its receipts beside it in the next wake, also after a restart, and when WhatsApp's ID for the person is not that number", async () => {
    const sent: string[] = [];
    await withGateway(async (gateway, page) => {
      sent.push((await gateway.send("send-1", "whatsapp:@551199999999", "Can you ship today?")).message);
      expect((await page.post(status("wamid.out.1", "delivered"))).status).toBe(200);
    });
    await withGateway(async (_, page, wakes) => {
      await page.post(status("wamid.out.1", "read"));
      await page.post(webhook([{ message: { ...textMessage("yes").message, from_user_id: BSUID }, contact: contacts[0]! }]));
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
      expect(wakes[0]!.place.address).toBe(dm);
      expect(wakes[0]!.receipts).toMatchObject([{ message: sent[0], text: "Can you ship today?", receipts: [{ status: "delivered" }, { status: "read" }] }]);
    });
  });

  it("names it in the answer that quotes it, the click under it and the reactions to it, also after a restart", async () => {
    const from = { from: WA, from_user_id: BSUID, timestamp: "1793080400" };
    const asked = { context: { from: "5511999999999", id: "wamid.out.1" } };
    const react = (id: string, timestamp: string, emoji?: string) => ({ message: { id, ...from, timestamp, type: "reaction", reaction: { message_id: "wamid.out.1", ...(emoji ? { emoji } : {}) } }, contact: contacts[0]! });
    const sent: string[] = [];
    await withGateway(async (gateway) => {
      sent.push((await gateway.send("send-1", "whatsapp:@551199999999", "Can you ship today?")).message);
    });
    await withGateway(async (_, page, wakes) => {
      await page.post(webhook([{ message: { ...textMessage("yes", { id: "wamid.in.2" }).message, ...from, ...asked }, contact: contacts[0]! }]));
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
      expect(wakes[0]!.place.address).toBe(dm);
      expect(wakes[0]!.events[0]!.replyTo).toMatchObject({ message: sent[0], fromMe: true, text: "Can you ship today?" });
      await page.post(webhook([{ message: { id: "wamid.in.3", ...from, ...asked, type: "button", button: { text: "Yes", payload: "yes" } }, contact: contacts[0]! }]));
      await page.post(webhook([react("wamid.r.1", "1793080500", "👍")]));
      await page.post(webhook([react("wamid.r.2", "1793080600", "🎉")]));
      await page.post(webhook([react("wamid.r.3", "1793080700")]));
      await vi.waitFor(() => expect(wakes.flatMap((wake) => wake.events)).toHaveLength(6));
    });
    const sql = await openDatabase(join(dir, "bot.sqlite"));
    try {
      const events = await sql.all<{ kind: string; text: string; message: string }>("SELECT kind, text, message FROM gw_events WHERE kind = 'interaction' OR kind LIKE 'reaction_%' ORDER BY id");
      expect(events).toEqual([
        { kind: "interaction", text: 'clicked button "Yes" (payload yes)', message: sent[0] },
        { kind: "reaction_added", text: "👍", message: sent[0] },
        { kind: "reaction_removed", text: "👍", message: sent[0] },
        { kind: "reaction_added", text: "🎉", message: sent[0] },
        { kind: "reaction_removed", text: "🎉", message: sent[0] },
      ]);
    } finally {
      await sql.close();
    }
  });

  it("leaves the number the bot answers from as the one the person wrote to, when a receipt comes for another number's message", async () => {
    const other = "999999999999999";
    await withGateway(async (gateway, page, wakes) => {
      await gateway.call("whatsapp", "messages", { messaging_product: "whatsapp", to: WA, type: "template", template: { name: "hello_world", language: { code: "en_US" } } });
      await page.post(webhook([{ message: { ...textMessage("where is my order?").message, from_user_id: BSUID }, contact: contacts[0]! }], other));
      await page.post(status("wamid.out.1", "read"));
      await page.post(webhook([{ message: { ...textMessage("hello?", { id: "wamid.in.2" }).message, from_user_id: BSUID }, contact: contacts[0]! }], other));
      await vi.waitFor(() => expect(wakes).toHaveLength(2));
      await gateway.send("send-1", `whatsapp:@${BSUID}`, "It is on its way.");
      expect(graph.calls.at(-1)!.path).toBe(`/v25.0/${other}/messages`);
    });
  });

  it("names the person's own message from before, when they quote it", async () => {
    await withGateway(async (_, page, wakes) => {
      await page.post(webhook([textMessage("Is it ready?")]));
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
      await page.post(webhook([{ message: { ...textMessage("Any news?", { id: "wamid.in.2", replyTo: "wamid.in.1" }).message, from_user_id: BSUID }, contact: contacts[0]! }]));
      await vi.waitFor(() => expect(wakes).toHaveLength(2));
      expect(wakes[1]!.place.address).toBe(dm);
      expect(wakes[1]!.events[0]!.replyTo).toMatchObject({ message: message("wamid.in.1"), fromMe: false, text: "Is it ready?" });
    });
  });

  it.each([
    ["send", () => channel.send(person, "Can you ship today?", "send-1")],
    ["call", () => channel.call("messages", { messaging_product: "whatsapp", to: WA, type: "template", template: { name: "hello_world", language: { code: "en_US" } } })],
  ])("names it in the receipt of a %s that WhatsApp has not answered yet", async (_, post) => {
    const { page, store } = await started();
    const answered = Promise.withResolvers<void>();
    graph.script({ json: { messaging_product: "whatsapp", messages: [{ id: "wamid.out.1" }] }, after: answered.promise });
    const sending = post();
    await vi.waitFor(() => expect(graph.calls.at(-1)!.method).toBe("POST"));
    const posted = page.post(status("wamid.out.1", "sent"));
    await new Promise((resolve) => setImmediate(resolve));
    answered.resolve();
    await sending;
    expect((await posted).status).toBe(200);
    const raw = store.stored.find((entry) => entry.eventId === "wa-sent:wamid.out.1")!.raw;
    expect(await channel.translate(raw)).toMatchObject([{ kind: "receipt", text: "sent", message: message("wamid.out.1"), person: { address: `whatsapp:@${BSUID}` } }]);
  });
});

describe("reactions in the log", () => {
  const target = message("wamid.in.1");
  let sql: Awaited<ReturnType<typeof openDatabase>>;
  let apply: (id: string, raw: unknown) => Promise<unknown>;

  beforeEach(async () => {
    await started();
    sql = await openDatabase(":memory:");
    const log = await Effect.runPromise(MessageLog.pipe(Effect.provide(MessageLog.layer(sql))));
    apply = async (id, raw) => {
      await Effect.runPromise(log.apply("whatsapp", id, await channel.translate(raw)));
      return (await Effect.runPromise(log.reactions([target]))).map((reaction) => [reaction.emoji, reaction.person]);
    };
  });

  afterEach(() => sql.close());

  it("leaves the log with the emoji the person has now, after a replace and a removal", async () => {
    expect(await apply("e0", { ...textMessage("plan"), phoneNumberId: PHONE_ID })).toEqual([]);
    expect(await apply("e1", { ...reactionMessage("wamid.in.1", "👍"), phoneNumberId: PHONE_ID })).toEqual([["👍", person]]);
    expect(await apply("e2", { ...reactionMessage("wamid.in.1", "🎉"), phoneNumberId: PHONE_ID })).toEqual([["🎉", person]]);
    expect(await apply("e3", { ...reactionMessage("wamid.in.1", ""), phoneNumberId: PHONE_ID })).toEqual([]);
  });

  it("does not wake the bot for a reaction or a removal that Meta delivers after the person's newer one", async () => {
    await channel.stop();
    const reaction = (id: string, timestamp: string, emoji?: string) =>
      webhook([{ message: { id, from: WA, timestamp, type: "reaction", reaction: { message_id: "wamid.out.1", ...(emoji ? { emoji } : {}) } } }]);
    await withGateway(async (_, page, wakes) => {
      await page.post(reaction("wamid.r.3", "1793080420", "👎"));
      await page.post(reaction("wamid.r.2", "1793080410"));
      await page.post(reaction("wamid.r.1", "1793080400", "👍"));
      await page.post(webhook([textMessage("so, no")]));
      await vi.waitFor(() => expect(wakes.at(-1)?.events.at(-1)?.text).toBe("so, no"));
      expect(wakes.flatMap((wake) => wake.events).map((event) => [event.kind, event.text])).toEqual([["reaction_added", "👎"], ["message", "so, no"]]);
    });
  });

  it("keeps the emoji the person has now when Meta delivers their older reactions late, and has those too", async () => {
    const reaction = (id: string, timestamp: string, emoji?: string) => ({
      message: { id, from: WA, timestamp, type: "reaction", reaction: { message_id: "wamid.in.1", ...(emoji ? { emoji } : {}) } },
      phoneNumberId: PHONE_ID,
    });
    expect(await apply("e4", reaction("wamid.r.4", "1793080430", "👍"))).toEqual([["👍", person]]);
    expect(await apply("e3", reaction("wamid.r.3", "1793080420"))).toEqual([["👍", person]]);
    expect(await apply("e2", reaction("wamid.r.2", "1793080410", "🎉"))).toEqual([["👍", person]]);
    expect(await apply("e1", reaction("wamid.r.1", "1793080400", "👍"))).toEqual([["👍", person]]);
    const logged = await sql.all("SELECT inbox_event, kind, text FROM gw_events WHERE message = ? AND (kind = 'reaction_added' OR text = '') ORDER BY at", target);
    expect(logged).toEqual([
      { inbox_event: "e1", kind: "reaction_added", text: "👍" },
      { inbox_event: "e2", kind: "reaction_added", text: "🎉" },
      { inbox_event: "e3", kind: "reaction_removed", text: "" },
      { inbox_event: "e4", kind: "reaction_added", text: "👍" },
    ]);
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
    await channel.send(place, "# Plan\n*soon*, **now** and _later_\n* one\n* two\n2 * 3 * 4", "send-g");
    expect(graph.calls.at(-1)!.body.text.body).toBe("*Plan*\n_soon_, *now* and _later_\n* one\n* two\n2 * 3 * 4");
  });

  it("quotes the message it answers, and the log has which", async () => {
    const sent = await channel.send(message("wamid.in.1"), "yes", "send-2");
    expect(graph.calls.at(-1)!.body.context).toEqual({ message_id: "wamid.in.1" });
    expect((await channel.translate(sent.raw))[0]).toMatchObject({ message: sent.message, replyTo: message("wamid.in.1"), fromMe: true });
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

  it("gives up on a request Meta does not answer, and does not send a message again that may have gone through", async () => {
    await channel.stop();
    await started(sink(), 300);
    const before = graph.calls.length;
    graph.script({ hang: true });
    await expect(channel.send(place, "on it", "send-h")).rejects.toThrow(/did not answer within 1 s; it may have gone through \(a message may have been sent\), so it was not sent again/);
    expect(graph.calls.length).toBe(before + 1);
    graph.script({ hang: true });
    await expect(channel.call("GET /MEDIA1", {})).rejects.toThrow(/did not answer within 1 s$/);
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
      await expect(channel.fetchFile!({ url: "whatsapp-file:MEDIA1" }, AbortSignal.timeout(WAIT_MS))).rejects.toThrow("not one of its hosts");
    }
    await expect(channel.fetchFile!({ url: "whatsapp-file:../me" }, AbortSignal.timeout(WAIT_MS))).rejects.toThrow("not a WhatsApp file URL");
  });

  it("downloads a file from WhatsApp's CDN over HTTPS with the token", async () => {
    const real = globalThis.fetch;
    const cdn: { url: string; authorization: string | null; redirect: RequestRedirect | undefined }[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "lookaside.fbsbx.com") return real(input, init);
      cdn.push({ url: url.href, authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      return new Response(new Uint8Array([7, 8, 9]));
    });
    try {
      graph.script({ json: { url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1&ext=2", mime_type: "image/jpeg", id: "MEDIA1" } });
      const stream = await channel.fetchFile!({ url: "whatsapp-file:MEDIA1" }, AbortSignal.timeout(WAIT_MS));
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk as Uint8Array);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([7, 8, 9]));
      expect(cdn).toEqual([{ url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1&ext=2", authorization: `Bearer ${TOKEN}`, redirect: "error" }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("downloads a file from WhatsApp's hosts with the token, and nowhere else", async () => {
    graph.file("MEDIA1", new Uint8Array([1, 2, 3]));
    const stream = await channel.fetchFile!({ url: "whatsapp-file:MEDIA1", type: "image/jpeg" }, AbortSignal.timeout(WAIT_MS));
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk as Uint8Array);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
    expect(graph.calls.filter((call) => call.path === "/v25.0/MEDIA1")[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(graph.calls.find((call) => call.path === "/media/MEDIA1")!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("gives up on a file host that does not answer, and on a download under way when the channel stops", async () => {
    await channel.stop();
    await started(sink(), 300);
    const forever = new AbortController().signal;
    graph.script({ json: { url: `${graph.url}/media/MEDIA1`, id: "MEDIA1" } });
    graph.script({ hang: true });
    await expect(channel.fetchFile!({ url: "whatsapp-file:MEDIA1" }, forever)).rejects.toThrow(/file host did not answer within 1 s/);
    await channel.stop();
    await started(sink(), 60_000);
    graph.script({ json: { url: `${graph.url}/media/MEDIA1`, id: "MEDIA1" } });
    graph.script({ hang: true });
    const download = channel.fetchFile!({ url: "whatsapp-file:MEDIA1" }, forever);
    await vi.waitFor(() => expect(graph.calls.some((call) => call.path === "/media/MEDIA1")).toBe(true));
    await channel.stop();
    await expect(download).rejects.toThrow();
  });

  it("says what to do when the 24-hour window is closed", async () => {
    graph.script({ status: 400, json: { error: { message: "Re-engagement message", code: 131047, error_data: { details: "Message failed to send because more than 24 hours have passed" } } } });
    await expect(channel.send(place, "hello", "send-3")).rejects.toThrow(/24 hours/);
  });
});

describe("through the page server", () => {
  it("answers Meta's challenge as plain text, takes a signed delivery of 2 MB, and refuses one over 4 MB", async () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ publicUrl: "https://pots.example.ts.net" }));
    const host = new PageHost({ home: dir, settingsFile: join(dir, "settings.json"), binDir: join(dir, "bin"), print: () => {} });
    await host.start();
    try {
      const store = sink();
      channel = make(host.channelHttp("ada", "whatsapp"));
      await channel.start(store);
      const at = `http://127.0.0.1:${host.port}/channel/ada/whatsapp`;
      const challenge = await fetch(`${at}?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${VERIFY_TOKEN}`);
      expect(challenge.status).toBe(200);
      expect(challenge.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await challenge.text()).toBe("1158201444");
      expect((await fetch(`${at}?hub.mode=subscribe&hub.challenge=1&hub.verify_token=wrong`)).status).toBe(403);
      const big = JSON.stringify(webhook([textMessage("x".repeat(2 * 1024 * 1024))]));
      const posted = await fetch(at, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature(big) }, body: big });
      expect(posted.status).toBe(200);
      expect(store.stored.map((entry) => entry.eventId)).toEqual(["wa:wamid.in.1"]);
      const huge = JSON.stringify(webhook([textMessage("x".repeat(5 * 1024 * 1024))]));
      expect((await fetch(at, { method: "POST", headers: { "x-hub-signature-256": signature(huge) }, body: huge })).status).toBe(413);
      expect((await fetch(at, { method: "POST", headers: { "x-hub-signature-256": signature(big, "not-the-app-secret") }, body: big })).status).toBe(401);
      expect(store.stored).toHaveLength(1);
    } finally {
      await channel.stop();
      await host.stop();
    }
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

  it("says the token is wrong when Meta stops accepting it after the start", async () => {
    await started();
    graph.script({ status: 401, json: { error: { message: "Invalid OAuth access token", code: 190 } } });
    await expect(channel.send(place, "hello", "s-token")).rejects.toThrow(/\(code 190\); WhatsApp does not accept the access token/);
  });

  it("is the number itself, with the name Meta verified", async () => {
    const { page } = await started();
    expect(channel.me).toEqual({ address: person, name: "Pots", realName: "Pots", bot: true });
    expect(page.served()).toBe(true);
  });
});
