import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannel, type SlackRequests } from "../src/channels/slack/index.ts";
import { GatewaySlackAdapter, SEND_EVENT_TYPE } from "../src/channels/slack/sdk.ts";
import type { ChannelAdapter, ChannelSink, FormOpening, Happening } from "../src/core/channel.ts";
import { APP_TOKEN, BOT, BOT_TOKEN, FakeSlack, type SlackMessage, VERIFICATION_TOKEN } from "./support/slack.ts";
import { trackPresses } from "./support/buttons.ts";

// The Slack channel against a fake Slack on this computer (test/support/slack.ts): its Web API, Socket Mode and file
// host, so the Chat SDK's Slack client connects for real. Events are shaped as Slack's docs show them.

const ALICE = { id: "U0ALICE", team_id: "T0LAB", name: "alice", real_name: "Alice Smith", is_bot: false, profile: { display_name: "Alice", real_name: "Alice Smith" } };
const BOB = { id: "U0BOB", team_id: "T0LAB", name: "bob", real_name: "Bob Jones", is_bot: false, profile: { display_name: "", real_name: "Bob Jones" } };
const POTS = { id: "UBOT", team_id: "T0LAB", name: "pots", real_name: "Pots", is_bot: true, profile: { display_name: "", real_name: "Pots", bot_id: "BBOT" } };
const GENERAL = { id: "C0GENERAL", name: "general", is_channel: true, is_private: false, is_member: true, created: 1793000000 };
const DM = { id: "D0ALICE", is_im: true, user: ALICE.id, created: 1793000000 };
const GROUP = { id: "G0GROUP", name: "mpdm-alice--bob--pots-1", is_mpim: true, is_private: true, is_member: true, created: 1793000000 };
const TS = "1793080260.000100";

/** A message event as Slack sends it for message.channels. */
function message(fields: Record<string, unknown> = {}) {
  return { type: "message", channel: GENERAL.id, user: ALICE.id, text: "hello", ts: TS, event_ts: TS, channel_type: "channel", team: "T0LAB", ...fields };
}

/**
 * What the gateway keeps for forms: the stored forms by name, and the openings by ID. A test gives the same one to a
 * channel made after a restart.
 */
interface FormStore {
  forms: Map<string, Record<string, unknown>>;
  openings: Map<string, FormOpening>;
}

const formStore = (): FormStore => ({ forms: new Map(), openings: new Map() });

/** A sink like the gateway's: it drops a known event ID, and keeps raws as JSON, as the inbox does. */
/** fail: the receive of this event ID fails while it returns true. newest: the newest logged message of each place. */
function memorySink(
  options: { lastAlive?: number; newest?: Record<string, string>; threads?: Record<string, string[]>; fail?: (id: string) => boolean; store?: FormStore; sending?: (place: string) => void } = {},
) {
  const events: { id: string; raw: any }[] = [];
  const logs: string[] = [];
  const store = options.store ?? formStore();
  const sink: ChannelSink = {
    receive: async (id, raw) => {
      if (options.fail?.(id)) throw new Error("database is locked");
      if (!events.some((event) => event.id === id)) events.push({ id, raw: JSON.parse(JSON.stringify(raw)) });
    },
    newestMessage: async (place) => options.newest?.[place],
    logged: async () => [],
    sending: async (place) => options.sending?.(place),
    threads: async (place) => options.threads?.[place] ?? [],
    places: async () => Object.keys(options.newest ?? {}),
    lastAlive: () => options.lastAlive,
    form: async (name) => structuredClone(store.forms.get(name)),
    formOpened: async (id, opening) => void store.openings.set(id, structuredClone(opening)),
    formOpening: async (id) => structuredClone(store.openings.get(id)),
    log: (text, data) => logs.push(`${text} ${JSON.stringify(data ?? {})}`),
  };
  return { sink, events, logs, store };
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(10)) {
    if (Date.now() > end) throw new Error("timed out");
  }
}

let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

/** A fake Slack with the workspace Lab: #general, a DM with Alice and a group DM; and a channel for it, not started. */
/** requests: the channel's retries and request timeout, by default its own. */
async function setUp(requests?: SlackRequests) {
  const fake = await FakeSlack.start();
  for (const conversation of [GENERAL, DM, GROUP]) fake.conversations.set(conversation.id, conversation);
  for (const user of [ALICE, BOB, POTS]) fake.users.set(user.id, user);
  const dir = mkdtempSync(join(tmpdir(), "pots-slack-"));
  writeFileSync(join(dir, "slack.env"), `SLACK_APP_TOKEN=${APP_TOKEN}\nSLACK_BOT_TOKEN=${BOT_TOKEN}\n`);
  const channel: ChannelAdapter = createChannel({ id: "slack", type: "slack", secrets: join(dir, "slack.env") }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api, requests);
  cleanup.push(async () => {
    await channel.stop();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { fake, channel, dir };
}

/** A started channel on the fake Slack, and the sink it stores into. */
async function connect(options: Parameters<typeof memorySink>[0] = {}, requests?: SlackRequests) {
  const { fake, channel, dir } = await setUp(requests);
  const { sink, events, logs, store } = memorySink(options);
  await channel.start(sink);
  /** Send events over the socket and wait until the channel stored `stored` more of them. */
  const deliver = async (sent: Record<string, unknown>[], stored = sent.length) => {
    const before = events.length;
    for (const event of sent) fake.event(event);
    await until(() => events.length >= before + stored);
    return events.slice(before);
  };
  /** One event over the socket, translated. */
  const receive = async (event: Record<string, unknown>): Promise<Happening[]> => channel.translate((await deliver([event]))[0]!.raw);
  return { fake, channel, sink, events, logs, deliver, receive, dir, store };
}

describe("receiving", () => {
  it("connects over Socket Mode with the app token, and knows itself from the bot token", async () => {
    const { fake, channel } = await connect();
    expect(channel.me).toEqual({ address: "slack:@UBOT", name: "Pots", bot: true });
    expect(fake.connections).toBe(1);
    expect(fake.called("apps.connections.open").map((call) => call.auth)).toEqual([`Bearer ${APP_TOKEN}`]);
    expect(fake.called("auth.test").map((call) => call.auth)).toEqual([`Bearer ${BOT_TOKEN}`]);
  });

  it("stores an event before it acks it, without Slack's verification token", async () => {
    const { fake, sink, events } = await connect();
    const receive = sink.receive;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    sink.receive = async (id, raw) => {
      await held;
      return receive(id, raw);
    };
    const { envelope_id, event_id } = fake.event(message());
    await sleep(200);
    expect(fake.acks).toEqual([]);
    release();
    await until(() => fake.acked(envelope_id));
    expect(events).toEqual([{ id: event_id, raw: { source: "socket", envelope: expect.objectContaining({ event_id, team_id: "T0LAB", event: message() }) } }]);
    expect(JSON.stringify(events)).not.toContain(VERIFICATION_TOKEN);
  });

  it("does not ack an event it could not store, so Slack sends it again, and stores it then", async () => {
    let failures = 1;
    const { fake, events, logs } = await connect({ fail: (id) => id === "Ev0TEST0002" && failures-- > 0 });
    const first = fake.event(message());
    const second = fake.event(message({ ts: "1793080261.000100", text: "second" }));
    const third = fake.event(message({ ts: "1793080262.000100", text: "third" }));
    await until(() => fake.acked(first.envelope_id) && fake.acked(third.envelope_id));
    await sleep(100);
    expect(fake.acked(second.envelope_id)).toBe(false);
    expect(logs).toEqual([expect.stringMatching(/^event not stored, Slack will deliver it again .*database is locked/)]);
    // Slack sends it again in a new envelope, with the same event ID.
    const again = fake.event(message({ ts: "1793080261.000100", text: "second" }), { event_id: second.event_id, retry_attempt: 1 });
    await until(() => fake.acked(again.envelope_id));
    expect(events.map((event) => event.id)).toEqual([first.event_id, third.event_id, second.event_id]);
  });

  it("stores a slash command and an interaction before the ack, and translates them", async () => {
    const { fake, channel, events } = await connect();
    const command = fake.send("slash_commands", {
      command: "/pots",
      text: "status",
      user_id: ALICE.id,
      user_name: "alice",
      channel_id: GENERAL.id,
      channel_name: "general",
      team_id: "T0LAB",
      api_app_id: "A0TEST",
      trigger_id: "13345224609.738474920.8088930838d88f008e0",
      response_url: "https://hooks.slack.com/commands/T0LAB/1/2",
    });
    const button = fake.send("interactive", {
      type: "block_actions",
      user: { id: ALICE.id, username: "alice", team_id: "T0LAB" },
      channel: { id: GENERAL.id, name: "general" },
      container: { type: "message", message_ts: TS, channel_id: GENERAL.id },
      trigger_id: "13345224609.738474920.1",
      actions: [{ action_id: "approve", block_id: "b1", type: "button", text: { type: "plain_text", text: "Approve", emoji: true }, value: "yes", action_ts: "1793080270.000200" }],
    });
    await until(() => fake.acked(command) && fake.acked(button));
    expect(events.map((event) => event.id)).toEqual(["slash_commands:13345224609.738474920.8088930838d88f008e0", "interactive:13345224609.738474920.1"]);
    expect(JSON.stringify(events)).not.toContain(VERIFICATION_TOKEN);
    expect(await channel.translate(events[0]!.raw)).toMatchObject([
      { kind: "command", place: { address: "slack:#C0GENERAL", name: "general" }, person: { address: "slack:@U0ALICE", name: "Alice" }, fromMe: false, text: "/pots status" },
    ]);
    expect(await channel.translate(events[1]!.raw)).toMatchObject([
      {
        kind: "interaction",
        place: { address: "slack:#C0GENERAL" },
        message: `slack:#C0GENERAL/${TS}`,
        person: { address: "slack:@U0ALICE" },
        text: 'clicked button "Approve" (action_id approve, value yes)',
      },
    ]);
  });
});

/** A Slack modal as the bot stores it with pots form add, with its own private_metadata. */
const VIEW = {
  type: "modal",
  callback_id: "deploy",
  title: { type: "plain_text", text: "Deploy" },
  submit: { type: "plain_text", text: "Deploy" },
  private_metadata: "release 2.1",
  blocks: [
    {
      type: "input",
      block_id: "env_block",
      label: { type: "plain_text", text: "Environment" },
      element: {
        type: "static_select",
        action_id: "env",
        options: [
          { text: { type: "plain_text", text: "Test" }, value: "test" },
          { text: { type: "plain_text", text: "Production" }, value: "prod" },
        ],
      },
    },
    { type: "input", block_id: "why_block", label: { type: "plain_text", text: "Why" }, element: { type: "plain_text_input", action_id: "why", multiline: true } },
    { type: "input", block_id: "who_block", label: { type: "plain_text", text: "Reviewer" }, element: { type: "users_select", action_id: "who" } },
  ],
};

let triggers = 0;

/** A block_actions payload as Slack sends it for a button on the bot's message in #general. */
function click(actions: Record<string, unknown>[]) {
  return {
    type: "block_actions",
    user: { id: ALICE.id, username: "alice", name: "alice", team_id: "T0LAB" },
    api_app_id: "A0TEST",
    token: VERIFICATION_TOKEN,
    container: { type: "message", message_ts: TS, channel_id: GENERAL.id, is_ephemeral: false },
    trigger_id: `13345224609.738474920.${++triggers}`,
    team: { id: "T0LAB", domain: "lab" },
    enterprise: null,
    is_enterprise_install: false,
    channel: { id: GENERAL.id, name: "general" },
    message: { type: "message", user: "UBOT", bot_id: "BBOT", app_id: "A0TEST", text: "Where to?", ts: TS, team: "T0LAB", blocks: [] },
    state: { values: {} },
    response_url: "https://hooks.slack.com/actions/T0LAB/1/2",
    actions,
  };
}

const button = (action_id: string, label: string, value?: string) => ({
  action_id,
  block_id: "choices",
  text: { type: "plain_text", text: label, emoji: true },
  ...(value !== undefined ? { value } : {}),
  type: "button",
  action_ts: "1793080270.000200",
});

describe("buttons and forms", () => {
  it("acks both single-use clicks and changes only the first answer, leaving the question and other controls", async () => {
    const { fake, channel, events, sink } = await connect();
    const presses = trackPresses(sink);
    const test = button("once:deploy:test", "Test", "test");
    const prod = button("once:deploy:prod", "Prod");
    const more = button("details", "Details");
    const question = { type: "section", text: { type: "plain_text", text: "Where to?" } };
    const blocks = [{ ...question, accessory: prod }, { type: "actions", elements: [test, more] }];
    const original = fake.post(GENERAL.id, { ts: TS, text: "Where to?", blocks });
    const send = (choice: typeof test) => fake.send("interactive", { ...click([choice]), message: original });
    const first = send(test);
    const second = send(prod);
    await until(() => fake.acked(first) && fake.acked(second) && fake.called("chat.update").length === 1);
    expect(presses).toEqual([`slack:#C0GENERAL/${TS}`, `slack:#C0GENERAL/${TS}`]);
    expect(events).toHaveLength(2);
    const update = fake.called("chat.update")[0]!.params;
    expect(update).toMatchObject({ channel: GENERAL.id, ts: TS, text: "Where to?" });
    expect(JSON.parse(update.blocks!)).toEqual([question, { type: "actions", elements: [more] },
      { type: "context", elements: [{ type: "plain_text", text: "✓ Test —" }, { type: "mrkdwn", text: "<@U0ALICE>" }] },
    ]);
    expect(await channel.translate(events[0]!.raw)).toMatchObject([{ text: 'clicked button "Test" (action_id deploy:test, value test)', raw: { actions: [test] } }]);
  });

  it("says which button was clicked or what was chosen in a menu, and opens no form", async () => {
    const { fake, channel, events } = await connect();
    const sent = fake.send("interactive", click([button("deploy:test", "Test environment", "test")]));
    const chosen = fake.send(
      "interactive",
      click([
        {
          action_id: "deploy:where",
          block_id: "choices",
          type: "static_select",
          selected_option: { text: { type: "plain_text", text: "Production" }, value: "prod" },
          action_ts: "1793080271.000200",
        },
      ]),
    );
    await until(() => fake.acked(sent) && fake.acked(chosen));
    expect(await channel.translate(events[0]!.raw)).toMatchObject([
      { kind: "interaction", message: `slack:#C0GENERAL/${TS}`, person: { address: "slack:@U0ALICE" }, text: 'clicked button "Test environment" (action_id deploy:test, value test)' },
    ]);
    expect(await channel.translate(events[1]!.raw)).toMatchObject([{ kind: "interaction", text: 'chose in static_select deploy:where: "Production" (value prod)' }]);
    expect(fake.called("views.open")).toEqual([]);
  });

  it("gives a click on an ephemeral message its message from the container, and makes no event of an external select's options request", async () => {
    const { fake, channel, events } = await connect();
    // Slack sends no message with a click on an ephemeral message, and keeps no such message in the history.
    const { message: _message, ...ephemeral } = click([button("deploy:test", "Test environment", "test")]);
    const clicked = fake.send("interactive", { ...ephemeral, container: { type: "message", message_ts: "1793080299.000300", channel_id: GENERAL.id, is_ephemeral: true } });
    // Slack asks for the options of an external select as the person types, and wants them in the ack.
    const typed = fake.send("interactive", {
      type: "block_suggestion",
      user: { id: ALICE.id, username: "alice", team_id: "T0LAB" },
      container: { type: "message", message_ts: TS, channel_id: GENERAL.id, is_ephemeral: false },
      api_app_id: "A0TEST",
      action_id: "repo",
      block_id: "choices",
      value: "pots",
      team: { id: "T0LAB", domain: "lab" },
      channel: { id: GENERAL.id, name: "general" },
    });
    await until(() => fake.acked(clicked) && fake.acked(typed));
    expect(await channel.translate(events[0]!.raw)).toMatchObject([
      { kind: "interaction", place: { address: "slack:#C0GENERAL" }, message: "slack:#C0GENERAL/1793080299.000300", text: 'clicked button "Test environment" (action_id deploy:test, value test)' },
    ]);
    expect(await channel.translate(events[1]!.raw)).toEqual([]);
  });

  it("opens a stored form at once with the click's trigger, and its submission gets its place and message back after a restart", async () => {
    const { fake, channel, events, store, dir } = await connect();
    store.forms.set("deploy", VIEW);
    let views = 0;
    fake.route("views.open", (params) => ({ view: { id: `V0VIEW${++views}`, team_id: "T0LAB", ...JSON.parse(params.view!) } }));
    const payload = click([button("form:deploy:prod", "Fill in")]);
    const envelope = fake.send("interactive", payload);
    await until(() => fake.acked(envelope) && fake.called("views.open").length === 1);

    const open = fake.called("views.open")[0]!;
    expect(open.auth).toBe(`Bearer ${BOT_TOKEN}`);
    expect(open.params.trigger_id).toBe(payload.trigger_id);
    const { private_metadata: own, ...rest } = VIEW;
    const view = JSON.parse(open.params.view!);
    expect(view).toEqual({ ...rest, private_metadata: expect.stringMatching(/^pots-form:/) });
    // The opening is kept before the form opens, under the ID in private_metadata, with the view's own value.
    const id = view.private_metadata.slice("pots-form:".length);
    expect(store.openings.get(id)).toEqual({
      form: "deploy",
      extra: "prod",
      place: "slack:#C0GENERAL",
      message: `slack:#C0GENERAL/${TS}`,
      person: "slack:@U0ALICE",
      data: { action_id: "form:deploy:prod", label: "Fill in", private_metadata: own },
    });
    expect(events[0]!.raw.form).toEqual({ name: "deploy", extra: "prod", action_id: "form:deploy:prod", opened: id });
    // The click itself is only logged; the submission is what wakes the bot.
    expect(await channel.translate(events[0]!.raw)).toMatchObject([
      { kind: "form_opened", message: `slack:#C0GENERAL/${TS}`, text: 'opened form deploy for them: clicked button "Fill in" (action_id form:deploy:prod)' },
    ]);

    // The gateway restarts while the form is open: a new channel, with what the gateway keeps.
    await channel.stop();
    const again = createChannel({ id: "slack", type: "slack", secrets: join(dir, "slack.env") }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
    cleanup.push(() => again.stop());
    const after = memorySink({ store });
    await again.start(after.sink);
    const submitted = fake.send("interactive", {
      type: "view_submission",
      team: { id: "T0LAB", domain: "lab" },
      user: { id: ALICE.id, username: "alice", name: "alice", team_id: "T0LAB" },
      api_app_id: "A0TEST",
      trigger_id: "13345224609.738474920.900",
      view: {
        ...view,
        id: "V0VIEW1",
        team_id: "T0LAB",
        state: {
          values: {
            env_block: { env: { type: "static_select", selected_option: { text: { type: "plain_text", text: "Production", emoji: true }, value: "prod" } } },
            why_block: { why: { type: "plain_text_input", value: "the fix for login\nand the new logo" } },
            who_block: { who: { type: "users_select", selected_user: BOB.id } },
          },
        },
        hash: "1793080280.abcd",
        root_view_id: "V0VIEW1",
        app_id: "A0TEST",
        bot_id: "BBOT",
      },
      response_urls: [],
      is_enterprise_install: false,
    });
    await until(() => fake.acked(submitted));
    // The ack has no response_action, so Slack closes the form.
    expect(fake.acks.find((ack) => ack.envelope_id === submitted)!.payload ?? {}).toEqual({});
    expect(after.events[0]!.raw.opening).toEqual(store.openings.get(id));
    expect(await again.translate(after.events[0]!.raw)).toEqual([
      expect.objectContaining({
        kind: "form",
        place: { address: "slack:#C0GENERAL", kind: "channel", name: "general", description: "" },
        message: `slack:#C0GENERAL/${TS}`,
        person: { address: "slack:@U0ALICE", name: "Alice", realName: "Alice Smith", bot: false },
        fromMe: false,
        text: [
          'submitted form deploy (button "Fill in", action_id form:deploy:prod, extra: prod)',
          'env ("Environment"): "Production" (value prod)',
          'why ("Why"): the fix for login',
          "  and the new logo",
          'who ("Reviewer"): slack:@U0BOB',
          `private_metadata: ${own}`,
        ].join("\n"),
      }),
    ]);
  });

  it("acts as any other click when the form is not stored, or is not a Slack form, and says so", async () => {
    const { fake, channel, events, store } = await connect();
    store.forms.set("ask", { title: "Ask", custom_id: "ask", components: [] });
    const missing = fake.send("interactive", click([button("form:nope:1", "Fill in")]));
    const other = fake.send("interactive", click([button("form:ask", "Ask")]));
    await until(() => fake.acked(missing) && fake.acked(other));
    expect(fake.called("views.open")).toEqual([]);
    expect(store.openings.size).toBe(0);
    expect(await channel.translate(events[0]!.raw)).toMatchObject([
      { kind: "interaction", text: 'clicked button "Fill in" (action_id form:nope:1), and no form opened: no form nope is stored (pots form list shows the forms)' },
    ]);
    expect(await channel.translate(events[1]!.raw)).toMatchObject([
      { kind: "interaction", text: 'clicked button "Ask" (action_id form:ask), and no form opened: the form ask is not a Slack view of type modal' },
    ]);
  });

  it("tells the bot at once, with Slack's answer and no token, when Slack does not open a form", async () => {
    const { fake, channel, events, store, logs } = await connect();
    store.forms.set("deploy", { ...VIEW, title: { type: "plain_text", text: "A title much longer than Slack takes" } });
    fake.route("views.open", () => ({
      ok: false,
      error: "invalid_arguments",
      response_metadata: { messages: ["[ERROR] must be less than 25 characters [json-pointer:/view/title/text]"] },
    }));
    const envelope = fake.send("interactive", click([button("form:deploy", "Fill in")]));
    await until(() => fake.acked(envelope) && events.length === 2);
    const [clicked, failed] = events;
    expect(failed!.id).toBe(`form-failed:${clicked!.raw.form.opened}`);
    const [happening] = await channel.translate(failed!.raw);
    expect(happening).toMatchObject({ kind: "form", message: `slack:#C0GENERAL/${TS}`, person: { address: "slack:@U0ALICE" } });
    expect(happening!.text).toBe(
      'the form deploy did not open after they clicked button "Fill in" (action_id form:deploy). Slack said: An API error occurred: invalid_arguments. ' +
        `Slack's answer: {"error":"invalid_arguments","response_metadata":{"messages":["[ERROR] must be less than 25 characters [json-pointer:/view/title/text]"]}}`,
    );
    const everything = JSON.stringify([events, logs, happening]);
    for (const secret of [BOT_TOKEN, APP_TOKEN, VERIFICATION_TOKEN]) expect(everything).not.toContain(secret);
  });
});

describe("translate", () => {
  it("translates a channel message: names for mentions, who it mentions, and whether it mentions the bot", async () => {
    const { receive } = await connect();
    const [happening] = await receive(message({ text: "hi <@UBOT> and <@U0BOB|bob>, *today*" }));
    expect(happening).toEqual({
      kind: "message",
      at: 1793080260_000,
      // Slack's channel has no description: an empty one, so the log drops one it had.
      place: { address: "slack:#C0GENERAL", kind: "channel", name: "general", description: "" },
      message: `slack:#C0GENERAL/${TS}`,
      person: { address: "slack:@U0ALICE", name: "Alice", realName: "Alice Smith", bot: false },
      fromMe: false,
      mentionsMe: true,
      text: "hi @Pots and @Bob Jones, **today**",
      mentions: ["slack:@UBOT", "slack:@U0BOB"],
      raw: message({ text: "hi <@UBOT> and <@U0BOB|bob>, *today*" }),
    });
    // The text is Markdown, as on the other channels: a link keeps its URL, and a numbered list and code stay.
    const [formatted] = await receive(message({ ts: "1793080261.000100", text: "See <https://example.com/plan|the plan>\n1. first\n2. second\n```\nnpm test\n```" }));
    expect(formatted!.text).toBe("See [the plan](https://example.com/plan)\n\n1. first\n2. second\n\n```\nnpm test\n```");
    // A mention in the message's blocks counts too, and a person Slack does not know keeps their ID as the name.
    const [blocks] = await receive(
      message({
        ts: "1793080261.000100",
        user: "U0GONE",
        text: "ping <@U0BOB>",
        blocks: [{ type: "rich_text", block_id: "b", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "ping " }, { type: "user", user_id: "U0BOB" }] }] }],
      }),
    );
    expect(blocks).toMatchObject({ person: { address: "slack:@U0GONE" }, mentionsMe: false, mentions: ["slack:@U0BOB"] });
    // Slack also sends app_mention for a message that mentions the bot. It is the same message.
    expect(await receive({ type: "app_mention", user: ALICE.id, text: "<@UBOT> look", ts: "1793080262.000100", channel: GENERAL.id, event_ts: "1793080262.000100" })).toMatchObject([
      { kind: "message", message: "slack:#C0GENERAL/1793080262.000100", mentionsMe: true, text: "@Pots look" },
    ]);
  });

  it("puts a reply in its thread, under the thread's first message", async () => {
    const { receive } = await connect();
    const [reply] = await receive(message({ ts: "1793080261.000100", event_ts: "1793080261.000100", thread_ts: TS, parent_user_id: ALICE.id, user: BOB.id, text: "in the thread" }));
    expect(reply).toMatchObject({
      kind: "message",
      place: { address: "slack:#C0GENERAL" },
      message: "slack:#C0GENERAL/1793080261.000100",
      thread: `slack:#C0GENERAL/${TS}`,
      threadRoot: `slack:#C0GENERAL/${TS}`,
      person: { address: "slack:@U0BOB", name: "Bob Jones", realName: "Bob Jones" },
      text: "in the thread",
    });
    // Once a thread has replies, Slack gives its first message the thread's ts: the thread is the message itself.
    expect(await receive(message({ ts: TS, thread_ts: TS, reply_count: 1, latest_reply: "1793080261.000100" }))).toMatchObject([
      { message: `slack:#C0GENERAL/${TS}`, thread: `slack:#C0GENERAL/${TS}` },
    ]);
    // A message with no replies has no thread.
    const [alone] = await receive(message({ ts: "1793080262.000100" }));
    expect(alone!.thread).toBeUndefined();
  });

  it("marks a reply sent with Also send to channel, as the place shows it too", async () => {
    const { receive } = await connect();
    // Slack gives such a reply the thread's first message, whole: cut to its author, time and thread for a log that keeps
    // no copy of its author's words, and not at all when it is the bot's own.
    const root = { type: "message", user: ALICE.id, text: "the plan", ts: TS, thread_ts: TS, reply_count: 1, team: "T0LAB" };
    const broadcast = message({ ts: "1793080261.000100", event_ts: "1793080261.000100", subtype: "thread_broadcast", thread_ts: TS, user: BOB.id, text: "for everyone", root });
    const [shown] = await receive(broadcast);
    expect(shown).toMatchObject({ kind: "message", thread: `slack:#C0GENERAL/${TS}`, alsoInPlace: true, text: "for everyone", raw: { root } });
    expect(shown!.nested).toEqual({ person: "slack:@U0ALICE", raw: { ...(shown!.raw as object), root: { user: ALICE.id, ts: TS, thread_ts: TS } } });
    const [reply] = await receive(message({ ts: "1793080262.000100", event_ts: "1793080262.000100", thread_ts: TS, user: BOB.id, text: "only here" }));
    expect(reply!.alsoInPlace).toBeUndefined();
    expect(reply!.nested).toBeUndefined();
    // Its delete gives the reply as it was, with the thread's first message: cut the same way.
    const [deleted] = await receive({ type: "message", subtype: "message_deleted", channel: GENERAL.id, ts: "1793080264.000100", event_ts: "1793080264.000100", deleted_ts: "1793080261.000100", previous_message: broadcast });
    expect(deleted).toMatchObject({ kind: "delete", person: { address: "slack:@U0BOB" } });
    expect(deleted!.nested).toEqual({ person: "slack:@U0ALICE", raw: { ...(deleted!.raw as object), previous_message: { ...broadcast, root: { user: ALICE.id, ts: TS, thread_ts: TS } } } });
    const fromBot = { ...root, user: BOT.user_id, bot_id: BOT.bot_id };
    const [toBot] = await receive(message({ ts: "1793080263.000100", event_ts: "1793080263.000100", subtype: "thread_broadcast", thread_ts: TS, user: BOB.id, text: "yes", root: fromBot }));
    expect(toBot!.nested).toBeUndefined();
  });

  it("gives the channel's description, and says whether a person is a bot", async () => {
    const { fake, receive } = await connect();
    fake.conversations.set("C0PLAN", { ...GENERAL, id: "C0PLAN", name: "plan", purpose: { value: "Where we plan releases" }, topic: { value: "v2 on Friday" } });
    fake.conversations.set("C0TOPIC", { ...GENERAL, id: "C0TOPIC", name: "topic", purpose: { value: "" }, topic: { value: "v2 on Friday" } });
    expect(await receive(message({ channel: "C0PLAN", text: "hi" }))).toMatchObject([{ place: { name: "plan", description: "Where we plan releases" }, person: { bot: false } }]);
    // Without a description, its topic.
    expect(await receive(message({ channel: "C0TOPIC", ts: "1793080261.000100", text: "hi" }))).toMatchObject([{ place: { description: "v2 on Friday" } }]);
    // A DM has none.
    const [dm] = await receive(message({ channel: DM.id, channel_type: "im", ts: "1793080262.000100" }));
    expect(dm!.place).toEqual({ address: "slack:#D0ALICE", kind: "dm", name: "Alice" });
    fake.users.set("U0HELPER", { ...BOB, id: "U0HELPER", name: "helper", real_name: "Helper", is_bot: true, profile: { display_name: "Helper", real_name: "Helper" } });
    expect(await receive(message({ user: "U0HELPER", ts: "1793080263.000100", bot_id: "B0HELPER" }))).toMatchObject([{ person: { address: "slack:@U0HELPER", name: "Helper", bot: true } }]);
  });

  it("reads bold next to Chinese punctuation as Slack shows it, and writes it back without escapes", async () => {
    const { receive } = await connect();
    const [bold] = await receive(message({ text: "*Kit：日立列出的问题：*车队 dashboard 只显示历史数据。*today* and 2 * 3" }));
    expect(bold!.text).toBe("**Kit：日立列出的问题：**车队 dashboard 只显示历史数据。**today** and 2 \\* 3");
  });

  it("writes a huddle's card in words: who started it, who was in it, and how long it lasted", async () => {
    const { receive } = await connect();
    const room = { id: "R0H", created_by: ALICE.id, date_start: 1793080260, date_end: 0, has_ended: false, participants: [ALICE.id], participant_history: [] };
    const card = message({ user: "USLACKBOT", subtype: "huddle_thread", text: "", room, blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "A huddle started" }] }] }] });
    expect(await receive(card)).toMatchObject([{ kind: "message", text: "A huddle started by Alice. In it: Alice." }]);
    const ended = { ...room, date_end: 1793080260 + 69 * 60, has_ended: true, participants: [], participant_history: [ALICE.id, BOB.id] };
    const changed = {
      type: "message",
      subtype: "message_changed",
      hidden: true,
      channel: GENERAL.id,
      channel_type: "channel",
      ts: "1793084400.000100",
      event_ts: "1793084400.000100",
      message: { ...card, room: ended, edited: { user: "USLACKBOT", ts: "1793084400.000000" } },
      previous_message: card,
    };
    expect(await receive(changed)).toMatchObject([{ kind: "edit", message: `slack:#C0GENERAL/${TS}`, text: "A huddle started by Alice. In it: Alice, Bob Jones. It ended after 1 h 9 min." }]);
    // Slack also changes the card with its text and edit time as they were: someone joins, the huddle ends. Its words
    // change, at the time of the change.
    const joined = { ...room, participants: [ALICE.id, BOB.id], participant_history: [ALICE.id, BOB.id] };
    const edited = { user: "USLACKBOT", ts: "1793080300.000000" };
    const same = (ts: string, now: Record<string, unknown>, then: Record<string, unknown>) => ({
      ...changed,
      ts,
      event_ts: ts,
      message: { ...card, room: now, edited },
      previous_message: { ...card, room: then, edited },
    });
    expect(await receive(same("1793080400.000100", joined, room))).toMatchObject([{ kind: "edit", at: 1793080400_000, text: "A huddle started by Alice. In it: Alice, Bob Jones." }]);
    const over = { ...joined, has_ended: true, date_end: 1793080260 + 30 * 60, participants: [] };
    expect(await receive(same("1793082100.000100", over, joined))).toMatchObject([{ kind: "edit", at: 1793082100_000, text: "A huddle started by Alice. In it: Alice, Bob Jones. It ended after 30 min." }]);
    // A change that leaves its words as they were is an update.
    expect(await receive(same("1793082200.000100", { ...over, background_id: "B" }, over))).toMatchObject([{ kind: "update" }]);
  });

  it("translates a DM, with the person as the place's name, and a group DM", async () => {
    const { receive } = await connect();
    expect(await receive(message({ channel: DM.id, channel_type: "im", text: "psst" }))).toMatchObject([
      { kind: "message", place: { address: "slack:#D0ALICE", kind: "dm", name: "Alice" }, message: `slack:#D0ALICE/${TS}`, person: { name: "Alice" }, mentionsMe: false, text: "psst" },
    ]);
    expect(await receive(message({ channel: GROUP.id, channel_type: "mpim", user: BOB.id, text: "all three" }))).toMatchObject([
      { kind: "message", place: { address: "slack:#G0GROUP", kind: "group", name: "mpdm-alice--bob--pots-1" }, person: { address: "slack:@U0BOB" } },
    ]);
  });

  it("translates an edit, a change that is no edit, a delete, and a thread start deleted while it has replies", async () => {
    const { receive } = await connect();
    const changed = (ts: string, inner: Record<string, unknown>, before: Record<string, unknown>) => ({
      type: "message",
      subtype: "message_changed",
      hidden: true,
      channel: GENERAL.id,
      channel_type: "channel",
      ts,
      event_ts: ts,
      message: { type: "message", user: ALICE.id, ts: TS, ...inner },
      previous_message: { type: "message", user: ALICE.id, ts: TS, ...before },
    });
    expect(await receive(changed("1793080300.000200", { text: "hello <@U0BOB>", edited: { user: ALICE.id, ts: "1793080299.000000" } }, { text: "hello" }))).toEqual([
      expect.objectContaining({ kind: "edit", at: 1793080299_000, message: `slack:#C0GENERAL/${TS}`, person: expect.objectContaining({ name: "Alice" }), fromMe: false, text: "hello @Bob Jones", mentions: ["slack:@U0BOB"] }),
    ]);
    // A link preview: Slack changed the message, nobody edited it.
    const [preview] = await receive(
      changed(
        "1793080301.000200",
        { text: "see <https://example.com>", attachments: [{ from_url: "https://example.com", service_name: "Example site", title: "Example", text: "An example" }, { text: "a bot's card" }] },
        { text: "see <https://example.com>" },
      ),
    );
    // The preview as the app shows it under the message; a bot's card that previews no link is none.
    expect(preview).toMatchObject({
      kind: "update",
      message: `slack:#C0GENERAL/${TS}`,
      fromMe: false,
      previews: [{ url: "https://example.com", site: "Example site", title: "Example", text: "An example" }],
    });
    expect(preview!.person).toBeUndefined();
    expect(preview!.text).toBeUndefined();
    // An edit of a reply keeps its thread.
    expect(
      await receive(changed("1793080302.000200", { ts: "1793080261.000100", thread_ts: TS, text: "fixed", edited: { user: ALICE.id, ts: "1793080302.000000" } }, { ts: "1793080261.000100", thread_ts: TS, text: "fxed" })),
    ).toMatchObject([{ kind: "edit", message: "slack:#C0GENERAL/1793080261.000100", thread: `slack:#C0GENERAL/${TS}` }]);

    expect(
      await receive({
        type: "message",
        subtype: "message_deleted",
        hidden: true,
        channel: GENERAL.id,
        channel_type: "channel",
        ts: "1793080400.000300",
        event_ts: "1793080400.000300",
        deleted_ts: "1793080261.000100",
        previous_message: { type: "message", user: BOB.id, text: "fixed", ts: "1793080261.000100", thread_ts: TS },
      }),
    ).toEqual([
      expect.objectContaining({ kind: "delete", at: 1793080400_000, message: "slack:#C0GENERAL/1793080261.000100", thread: `slack:#C0GENERAL/${TS}`, person: expect.objectContaining({ address: "slack:@U0BOB" }), fromMe: false }),
    ]);
    // A thread's first message, deleted while it has replies, stays as a tombstone: for the log it is deleted.
    expect(
      await receive(
        changed(
          "1793080500.000400",
          { subtype: "tombstone", user: "USLACKBOT", text: "This message was deleted.", thread_ts: TS, reply_count: 1, hidden: true },
          { text: "hello", thread_ts: TS, reply_count: 1 },
        ),
      ),
    ).toMatchObject([{ kind: "delete", message: `slack:#C0GENERAL/${TS}`, fromMe: false }]);
  });

  it("translates reactions, with the emoji's name", async () => {
    const { receive } = await connect();
    const reaction = (type: string, user: string, name: string) => ({ type, user, reaction: name, item_user: ALICE.id, item: { type: "message", channel: GENERAL.id, ts: TS }, event_ts: "1793080500.000400" });
    expect(await receive(reaction("reaction_added", ALICE.id, "thumbsup"))).toEqual([
      expect.objectContaining({ kind: "reaction_added", at: 1793080500_000, place: expect.objectContaining({ address: "slack:#C0GENERAL" }), message: `slack:#C0GENERAL/${TS}`, person: expect.objectContaining({ address: "slack:@U0ALICE" }), fromMe: false, text: ":thumbsup:" }),
    ]);
    expect(await receive(reaction("reaction_removed", "UBOT", "white_check_mark"))).toMatchObject([{ kind: "reaction_removed", person: { address: "slack:@UBOT", name: "Pots" }, fromMe: true, text: ":white_check_mark:" }]);
  });

  it("translates a person joining, with who invited them, and the bot being invited", async () => {
    const { receive } = await connect();
    const joined = (user: string, inviter?: string) => ({ type: "member_joined_channel", user, channel: GENERAL.id, channel_type: "C", team: "T0LAB", ...(inviter ? { inviter } : {}) });
    expect(await receive(joined(BOB.id, ALICE.id))).toEqual([
      expect.objectContaining({ kind: "join", place: expect.objectContaining({ address: "slack:#C0GENERAL" }), person: expect.objectContaining({ address: "slack:@U0BOB" }), fromMe: false, text: "invited by Alice (slack:@U0ALICE)" }),
    ]);
    const [self] = await receive(joined(BOB.id));
    expect(self).toMatchObject({ kind: "join", person: { address: "slack:@U0BOB" }, fromMe: false });
    expect(self!.text).toBeUndefined();
    // The bot invited by Alice: the bot joined, and Alice did it.
    expect(await receive(joined("UBOT", ALICE.id))).toMatchObject([{ kind: "join", person: { address: "slack:@UBOT", name: "Pots" }, fromMe: false, text: "invited by Alice (slack:@U0ALICE)" }]);
    // The bot inviting Bob, with call.
    expect(await receive(joined(BOB.id, "UBOT"))).toMatchObject([{ kind: "join", person: { address: "slack:@U0BOB" }, fromMe: true, text: "invited by Pots (slack:@UBOT)" }]);
  });

  it("gives a join the time it happened, from the envelope, as the event has no time of its own", async () => {
    const { fake, channel, events } = await connect();
    fake.event({ type: "member_joined_channel", user: BOB.id, channel: GENERAL.id, channel_type: "C", team: "T0LAB" }, { event_time: 1793080700 });
    await until(() => events.length === 1);
    expect(await channel.translate(events[0]!.raw)).toMatchObject([{ kind: "join", at: 1793080700_000 }]);
  });

  it("leaves out the message Slack posts when someone joins, which member_joined_channel already logs", async () => {
    const { channel, receive } = await connect();
    const posted = message({ subtype: "channel_join", user: BOB.id, inviter: ALICE.id, text: "<@U0BOB> has joined the channel", ts: "1793080600.000500", event_ts: "1793080600.000500" });
    expect(await receive(posted)).toEqual([]);
    // Read by a backfill, it is the only trace of a join while the gateway was down, so it stays.
    expect(await channel.translate({ source: "history", channel: GENERAL.id, message: posted })).toMatchObject([
      { kind: "message", person: { address: "slack:@U0BOB" }, text: "@Bob Jones has joined the channel" },
    ]);
  });

  it("translates the bot's own messages as its own, with the send ID from the metadata, and another app's message", async () => {
    const { receive } = await connect();
    const own = { user: "UBOT", bot_id: "BBOT", app_id: "A0TEST", bot_profile: { id: "BBOT", app_id: "A0TEST", user_id: "UBOT", name: "pots" } };
    expect(await receive(message({ ...own, text: "done", metadata: { event_type: "pi_durable_bot_send", event_payload: { send_id: "tool:7" } } }))).toEqual([
      expect.objectContaining({ kind: "message", person: { address: "slack:@UBOT", name: "Pots", bot: true }, fromMe: true, mentionsMe: false, text: "done", sendId: "tool:7" }),
    ]);
    // Metadata of another type is not a send ID.
    const [other] = await receive(message({ ...own, ts: "1793080261.000100", metadata: { event_type: "task_created", event_payload: { send_id: "x" } } }));
    expect(other).toMatchObject({ fromMe: true });
    expect(other!.sendId).toBeUndefined();
    // A message of an integration has a bot ID and a name, but no person in Slack.
    expect(await receive(message({ ts: "1793080262.000100", subtype: "bot_message", user: undefined, bot_id: "B0CI", username: "CI", text: "build failed" }))).toMatchObject([
      { kind: "message", person: { address: "slack:@B0CI", name: "CI", bot: true }, fromMe: false, text: "build failed" },
    ]);
  });

  it("gives the files of a message, and downloads them with the token only from Slack's file host", async () => {
    const { fake, receive, channel } = await connect();
    const url = `${fake.origin}/files-pri/T0LAB-F0PLAN/plan.png`;
    const [shared] = await receive(
      message({ subtype: "file_share", text: "the plan", files: [{ id: "F0PLAN", name: "plan.png", title: "plan", mimetype: "image/png", filetype: "png", size: 10, url_private: url, url_private_download: `${url}?download=1` }] }),
    );
    expect(shared).toMatchObject({ kind: "message", text: "the plan", files: [{ name: "plan.png", type: "image/png", url, size: 10 }] });

    fake.files.set("/files-pri/T0LAB-F0PLAN/plan.png", { content: "png bytes!", type: "image/png" });
    const read = async (file: { url: string; type?: string }) => {
      const chunks: Buffer[] = [];
      for await (const chunk of (await channel.fetchFile!(file, AbortSignal.timeout(5_000))) as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString();
    };
    expect(await read(shared!.files![0]! as { url: string })).toBe("png bytes!");
    expect(fake.fileRequests).toEqual([{ path: "/files-pri/T0LAB-F0PLAN/plan.png", auth: `Bearer ${BOT_TOKEN}` }]);

    // Another host, plain HTTP, or a host that only looks like Slack's: nothing is sent.
    for (const other of ["https://example.com/plan.png", "http://files.slack.com/files-pri/T0LAB-F1/plan.png", "https://files.slack.com.example.com/plan.png", "https://notslack.com/plan.png"]) {
      await expect(channel.fetchFile!({ url: other }, AbortSignal.timeout(5_000))).rejects.toThrow("not a Slack file URL");
    }
    // A redirect to another host does not take the token along; that host gives the sign-in page, which is refused.
    const elsewhere = await FakeSlack.start();
    cleanup.push(() => elsewhere.close());
    fake.files.set("/files-pri/T0LAB-F0MOVED/moved.png", { redirect: `${elsewhere.origin}/files-pri/T0LAB-F0MOVED/moved.png` });
    await expect(read({ url: `${fake.origin}/files-pri/T0LAB-F0MOVED/moved.png`, type: "image/png" })).rejects.toThrow("Slack sent a web page instead of the file");
    expect(elsewhere.fileRequests).toEqual([{ path: "/files-pri/T0LAB-F0MOVED/moved.png", auth: undefined }]);
  });
});

describe("backfill", () => {
  it("backfills nothing on the first start", async () => {
    const { fake, channel, sink, logs } = await connect();
    await channel.backfill(sink);
    expect(fake.called("conversations.history")).toEqual([]);
    expect(logs.at(-1)).toBe('backfill done {"messages":0}');
  });

  it("backfills each place after its newest logged message, oldest first, with new replies in threads, and goes on past a place that fails", async () => {
    const lastAlive = Date.parse("2026-10-26T12:00:00Z");
    const since = (lastAlive / 1000).toFixed(6);
    const { fake, channel, sink, events, logs } = await connect({
      lastAlive,
      newest: { "slack:#C0GENERAL": `slack:#C0GENERAL/${TS}` },
      threads: { "slack:#C0GENERAL": ["slack:#C0GENERAL/1793080000.000100", "slack:#C0GENERAL/1793079000.000100"] },
    });
    fake.conversations.set("C0SECRET", { id: "C0SECRET", name: "secret", is_channel: true, is_member: true });
    // #general: the logged message, then 250 new ones, which Slack gives in two pages, the newest first.
    fake.post(GENERAL.id, { user: ALICE.id, text: "logged", ts: TS });
    const later = Array.from({ length: 250 }, (_, index) => `${1793080300 + index}.000100`);
    for (const ts of later) fake.post(GENERAL.id, { user: BOB.id, text: `new ${ts}`, ts });
    // A logged thread with a new reply and an old one, a new thread found from history, and a thread whose first
    // message is gone.
    fake.post(GENERAL.id, { user: ALICE.id, text: "old thread", ts: "1793080000.000100" });
    fake.post(GENERAL.id, { user: BOB.id, text: "old reply", ts: "1793080100.000100", thread_ts: "1793080000.000100" });
    fake.post(GENERAL.id, { user: BOB.id, text: "new reply", ts: "1793090000.000100", thread_ts: "1793080000.000100" });
    fake.post(GENERAL.id, { user: BOB.id, text: "reply in a new thread", ts: "1793090001.000100", thread_ts: later[0]! });
    // The DM has nothing logged: it starts when the gateway last ran.
    fake.post(DM.id, { user: ALICE.id, text: "before the downtime", ts: (lastAlive / 1000 - 60).toFixed(6) });
    fake.post(DM.id, { user: ALICE.id, text: "while you were away", ts: (lastAlive / 1000 + 60).toFixed(6) });
    fake.route("conversations.history", (params) => (params.channel === "C0SECRET" ? { ok: false, error: "not_in_channel" } : undefined));

    await channel.backfill(sink);
    const ids = events.map((event) => event.id);
    expect(ids.slice(0, 250)).toEqual(later.map((ts) => `history:C0GENERAL:${ts}:`));
    expect(ids.slice(250)).toEqual(["history:C0GENERAL:1793090000.000100:", "history:C0GENERAL:1793090001.000100:", `history:D0ALICE:${(lastAlive / 1000 + 60).toFixed(6)}:`]);
    // History is read after the place's start, with the metadata that holds send IDs.
    const histories = fake.called("conversations.history");
    expect(histories.filter((call) => call.params.channel === GENERAL.id).map((call) => [call.params.oldest, call.params.inclusive, call.params.cursor])).toEqual([
      [TS, "false", undefined],
      [TS, "false", "200"],
    ]);
    expect(histories.every((call) => call.params.include_all_metadata === "true")).toBe(true);
    expect(histories.find((call) => call.params.channel === DM.id)!.params.oldest).toBe(since);
    // Each thread is read from the place's start: the logged ones, and the one history showed with a new reply.
    expect(fake.called("conversations.replies").map((call) => [call.params.ts, call.params.oldest])).toEqual([
      ["1793080000.000100", TS],
      ["1793079000.000100", TS],
      [later[0], TS],
    ]);
    // A place that cannot be read is logged and skipped; a thread that is gone is skipped quietly.
    expect(logs.filter((line) => line.startsWith("backfill skipped a place"))).toEqual([expect.stringContaining('"channel":"C0SECRET"')]);
    expect(logs.at(-1)).toBe('backfill done {"messages":253}');

    expect(await channel.translate(events[250]!.raw)).toMatchObject([
      { kind: "message", message: "slack:#C0GENERAL/1793090000.000100", thread: "slack:#C0GENERAL/1793080000.000100", person: { address: "slack:@U0BOB" }, text: "new reply" },
    ]);
  });

  it("reads where each place's log ends before the socket connects, so a live message does not move the backfill's start", async () => {
    const { fake, channel } = await setUp();
    const newest: Record<string, string> = { "slack:#C0GENERAL": `slack:#C0GENERAL/${TS}` };
    const { sink, events } = memorySink({ lastAlive: Date.now() - 600_000, newest });
    const read: number[] = [];
    const newestMessage = sink.newestMessage;
    sink.newestMessage = async (place) => {
      read.push(fake.connections);
      return newestMessage(place);
    };
    await channel.start(sink);
    expect(read).toEqual([0]);
    // A live message is stored and logged before the gateway's backfill reads.
    fake.event(message({ ts: "1793090000.000100", event_ts: "1793090000.000100" }));
    await until(() => events.length === 1);
    newest["slack:#C0GENERAL"] = "slack:#C0GENERAL/1793090000.000100";
    await channel.backfill(sink);
    expect(fake.called("conversations.history").find((call) => call.params.channel === GENERAL.id)!.params.oldest).toBe(TS);
  });

  it("keeps where a backfill that failed began, which live messages do not move, and the next start reads from there", async () => {
    const lastAlive = Date.parse("2026-10-26T12:00:00Z");
    const { fake, channel, sink, events, deliver, dir } = await connect({ lastAlive, newest: { "slack:#C0GENERAL": `slack:#C0GENERAL/${TS}` } });
    const kept = () => JSON.parse(readFileSync(join(dir, "channels", "slack.json"), "utf8")).recovering;
    // While the gateway was down, two messages came to #general; Slack refuses its history for now.
    let refuse = true;
    fake.route("conversations.history", (params) => (refuse && params.channel === GENERAL.id ? { ok: false, error: "internal_error" } : undefined));
    for (const ts of ["1793080300.000100", "1793080400.000100"]) fake.post(GENERAL.id, { user: BOB.id, text: `missed ${ts}`, ts });
    await channel.backfill(sink);
    expect(events).toEqual([]);
    expect(kept()).toEqual({ [GENERAL.id]: TS });

    // A live message comes after: the log's newest message is now past the two that were not read.
    const live = "1793090000.000100";
    fake.post(GENERAL.id, { user: ALICE.id, text: "live", ts: live });
    await deliver([message({ ts: live, event_ts: live })]);
    expect(kept()).toEqual({ [GENERAL.id]: TS });
    await channel.stop();

    // The next start, with the live message as the newest logged one: it reads from where the failed backfill began.
    refuse = false;
    const again = createChannel({ id: "slack", type: "slack", secrets: join(dir, "slack.env") }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
    cleanup.push(() => again.stop());
    const later = memorySink({ lastAlive: Date.now(), newest: { "slack:#C0GENERAL": `slack:#C0GENERAL/${live}` } });
    await again.start(later.sink);
    await again.backfill(later.sink);
    expect(later.events.map((event) => event.id)).toEqual(["history:C0GENERAL:1793080300.000100:", "history:C0GENERAL:1793080400.000100:", `history:C0GENERAL:${live}:`]);
    expect(kept()).toEqual({});
  });

  it("keeps the start of a place with nothing logged before the socket connects, so a stop before the backfill loses nothing", async () => {
    const lastAlive = Date.parse("2026-10-26T12:00:00Z");
    const since = (lastAlive / 1000).toFixed(6);
    const { fake, channel, deliver, dir } = await connect({ lastAlive });
    // While the gateway was down, Alice wrote in the DM, which has nothing logged; then a live message came, and the
    // channel stopped before its backfill ran.
    const missed = (lastAlive / 1000 + 60).toFixed(6);
    const live = (lastAlive / 1000 + 120).toFixed(6);
    fake.post(DM.id, { user: ALICE.id, text: "while you were away", ts: missed });
    fake.post(DM.id, { user: ALICE.id, text: "live", ts: live });
    await deliver([message({ channel: DM.id, channel_type: "im", ts: live, event_ts: live })]);
    await channel.stop();

    const again = createChannel({ id: "slack", type: "slack", secrets: join(dir, "slack.env") }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
    cleanup.push(() => again.stop());
    const later = memorySink({ lastAlive: Date.now(), newest: { "slack:#D0ALICE": `slack:#D0ALICE/${live}` } });
    await again.start(later.sink);
    await again.backfill(later.sink);
    expect(fake.called("conversations.history").find((call) => call.params.channel === DM.id)!.params.oldest).toBe(since);
    expect(later.events.map((event) => event.id)).toContain(`history:D0ALICE:${missed}:`);
  });

  it("reads the places of the pages it has when a later page of the list fails, and keeps the start of the places not found yet", async () => {
    const lastAlive = Date.parse("2026-10-26T12:00:00Z");
    const { fake, channel, sink, deliver, dir } = await connect({ lastAlive });
    fake.route("users.conversations", (params) =>
      params.cursor ? { ok: false, error: "internal_error" } : { channels: [GENERAL], response_metadata: { next_cursor: "1" } },
    );
    await expect(channel.backfill(sink)).rejects.toThrow(/internal_error/);
    expect(fake.called("conversations.history").map((call) => call.params.channel)).toEqual([GENERAL.id]);
    expect(JSON.parse(readFileSync(join(dir, "channels", "slack.json"), "utf8"))).toEqual({ recovering: {}, fallback: (lastAlive / 1000).toFixed(6), ended: [GENERAL.id] });

    // #general's backfill ended, and a live message came. The next start reads it after that message, not from the
    // fallback, which stays for the places not found yet.
    const live = "1793090000.000100";
    await deliver([message({ ts: live, event_ts: live })]);
    await channel.stop();
    const again = createChannel({ id: "slack", type: "slack", secrets: join(dir, "slack.env") }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
    cleanup.push(() => again.stop());
    const later = memorySink({ lastAlive: Date.now(), newest: { "slack:#C0GENERAL": `slack:#C0GENERAL/${live}` } });
    await again.start(later.sink);
    await expect(again.backfill(later.sink)).rejects.toThrow(/internal_error/);
    expect(fake.called("conversations.history").map((call) => [call.params.channel, call.params.oldest])).toEqual([
      [GENERAL.id, (lastAlive / 1000).toFixed(6)],
      [GENERAL.id, live],
    ]);
  });

  it("drops the start of a place Slack says is not there for the bot, and keeps one whose reading failed for now", async () => {
    const lastAlive = Date.parse("2026-10-26T12:00:00Z");
    const { fake, channel, sink, dir } = await connect({ lastAlive });
    fake.route("conversations.history", (params) =>
      params.channel === GENERAL.id ? { ok: false, error: "channel_not_found" } : params.channel === DM.id ? { ok: false, error: "internal_error" } : undefined,
    );
    await channel.backfill(sink);
    expect(JSON.parse(readFileSync(join(dir, "channels", "slack.json"), "utf8"))).toEqual({ recovering: { [DM.id]: (lastAlive / 1000).toFixed(6) } });
  });

  it("writes nothing more once stopped, so a backfill still under way does not undo what the next start kept", async () => {
    const lastAlive = Date.parse("2026-10-26T12:00:00Z");
    const { fake, channel, sink, dir } = await connect({ lastAlive, newest: { "slack:#C0GENERAL": `slack:#C0GENERAL/${TS}` } });
    const kept = () => JSON.parse(readFileSync(join(dir, "channels", "slack.json"), "utf8")).recovering;
    // The first reading of #general waits until the test lets it go; the readings of #general after the stop fail.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    let stopped = false;
    fake.route("conversations.history", async (params) => {
      if (params.channel === GENERAL.id && first) {
        first = false;
        await held;
        return undefined;
      }
      return stopped && params.channel === GENERAL.id ? { ok: false, error: "internal_error" } : undefined;
    });
    const old = channel.backfill(sink).catch(() => {});
    await until(() => !first);
    await channel.stop();
    stopped = true;

    const again = createChannel({ id: "slack", type: "slack", secrets: join(dir, "slack.env") }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
    cleanup.push(() => again.stop());
    const later = memorySink({ lastAlive: Date.now(), newest: { "slack:#C0GENERAL": `slack:#C0GENERAL/${TS}` } });
    await again.start(later.sink);
    await again.backfill(later.sink);
    // The first backfill had not found every place, so its fallback is #general's start too.
    const since = (lastAlive / 1000).toFixed(6);
    expect(kept()).toEqual({ [GENERAL.id]: since });
    release();
    await old;
    expect(kept()).toEqual({ [GENERAL.id]: since });
  });

  it("does not start when it cannot keep where the backfill starts", async () => {
    const { channel, dir } = await setUp();
    writeFileSync(join(dir, "channels"), "not a folder");
    const { sink } = memorySink({ lastAlive: Date.now() - 600_000 });
    await expect(channel.start(sink)).rejects.toThrow();
  });
});

describe("sending", () => {
  it("refuses a text over 12000 characters as Slack gets it, and never cuts one", async () => {
    const { fake, channel } = await connect();
    expect(channel.checkText!("slack:#C0GENERAL", "x".repeat(12000))).toBeUndefined();
    // A person address becomes the shorter <@U0ALICE> before the count, and an emoji counts once.
    expect(channel.checkText!("slack:#C0GENERAL", `${"x".repeat(11990)}<slack:@U0ALICE>`)).toBeUndefined();
    expect(channel.checkText!("slack:#C0GENERAL", "😀".repeat(12000))).toBeUndefined();
    // An emoji placeholder counts as what Slack gets: {{emoji:thumbs_up}} goes as :+1:.
    expect(channel.checkText!("slack:#C0GENERAL", `${"x".repeat(11996)}{{emoji:thumbs_up}}`)).toBeUndefined();
    const refusal = "Slack allows at most 12000 characters in one message; this one has 12001. Send it in parts.";
    expect(channel.checkText!("slack:#C0GENERAL", "x".repeat(12001))).toBe(refusal);
    await expect(channel.send("slack:#C0GENERAL", "x".repeat(12001), "tool:1")).rejects.toThrow(refusal);
    expect(fake.called("chat.postMessage")).toEqual([]);
    // At the limit, the text goes out whole.
    await channel.send("slack:#C0GENERAL", "x".repeat(12000), "tool:2");
    expect(fake.called("chat.postMessage")[0]!.params.markdown_text).toBe("x".repeat(12000));
  });

  it("posts Markdown with mentions by address; a reply goes in the message's thread, with the send ID in the metadata", async () => {
    const { fake, channel } = await connect();
    fake.post(GENERAL.id, { user: ALICE.id, text: "release plan?", ts: TS });
    fake.post(GENERAL.id, { user: BOB.id, text: "in the thread", ts: "1793080261.000100", thread_ts: TS });
    fake.post(GENERAL.id, { user: BOB.id, text: "no thread", ts: "1793080262.000100" });
    const posted = () => fake.called("chat.postMessage").at(-1)!.params;
    const metadata = (sendId: string) => JSON.stringify({ event_type: "pi_durable_bot_send", event_payload: { send_id: sendId } });

    // A place: a post in it.
    const sent = await channel.send("slack:#C0GENERAL", "**hi** <slack:@U0BOB>, see <slack:#C0GENERAL> :tada:", "tool:1");
    expect(posted()).toEqual({ channel: GENERAL.id, markdown_text: "**hi** <@U0BOB>, see <#C0GENERAL> :tada:", unfurl_links: "false", unfurl_media: "false", metadata: metadata("tool:1") });
    expect(sent).toMatchObject({ message: expect.stringMatching(/^slack:#C0GENERAL\/\d+\.\d{6}$/), place: "slack:#C0GENERAL" });
    // An address written with an extra @, as in Slack's own <@U…>, mentions all the same.
    await channel.send("slack:#C0GENERAL", "<@slack:@U0BOB> see <@slack:#C0GENERAL>", "tool:0");
    expect(posted()).toMatchObject({ markdown_text: "<@U0BOB> see <#C0GENERAL>" });
    // What send gives back is stored as the bot's own message, with its send ID.
    expect(await channel.translate(JSON.parse(JSON.stringify(sent.raw)))).toEqual([
      expect.objectContaining({ kind: "message", message: sent.message, fromMe: true, person: { address: "slack:@UBOT", name: "Pots", bot: true }, sendId: "tool:1", mentions: ["slack:@U0BOB"] }),
    ]);

    // A reply in a thread: in the thread of its first message.
    const reply = await channel.send("slack:#C0GENERAL/1793080261.000100", "on it", "tool:2");
    expect(posted()).toMatchObject({ channel: GENERAL.id, thread_ts: TS, markdown_text: "on it", metadata: metadata("tool:2") });
    expect(fake.called("conversations.replies").at(-1)!.params).toEqual({ channel: GENERAL.id, ts: "1793080261.000100", limit: "1" });
    expect(await channel.translate(JSON.parse(JSON.stringify(reply.raw)))).toMatchObject([{ thread: `slack:#C0GENERAL/${TS}`, sendId: "tool:2" }]);
    // The thread itself (its first message), and a message with no thread yet: a reply under it.
    await channel.send(`slack:#C0GENERAL/${TS}`, "to the thread", "tool:3");
    expect(posted()).toMatchObject({ thread_ts: TS });
    await channel.send("slack:#C0GENERAL/1793080262.000100", "a new thread", "tool:4");
    expect(posted()).toMatchObject({ thread_ts: "1793080262.000100" });
    await expect(channel.send("slack:#C0NOWHERE", "hi", "tool:5")).rejects.toThrow("channel_not_found");
  });

  it("puts a bare URL that touches Chinese text in angle brackets, as Slack links it then, unless that makes the text too long", async () => {
    const { fake, channel } = await connect();
    const posted = () => fake.called("chat.postMessage").at(-1)!.params.markdown_text;
    // Slack's markdown_text links a bare URL only after a space and ends it only at one: "：https://…" is no link.
    await channel.send("slack:#C0GENERAL", "两步都在这个链接里：https://coly.example/d/abc/", "tool:1");
    expect(posted()).toBe("两步都在这个链接里：<https://coly.example/d/abc/>");
    await channel.send("slack:#C0GENERAL", "见 https://example.com/a，看看 <slack:@U0BOB>：https://example.com/a|b。", "tool:2");
    expect(posted()).toBe("见 <https://example.com/a>，看看 <@U0BOB>：<https://example.com/a%7Cb>。");
    // Slack ends a bare URL only at an ASCII space.
    await channel.send("slack:#C0GENERAL", "见 https://example.com/c\u3000看看", "tool:5");
    expect(posted()).toBe("见 <https://example.com/c>\u3000看看");
    // A URL with spaces around it, or in code, stays as it is.
    await channel.send("slack:#C0GENERAL", "见 https://example.com/a 看看 `：https://example.com/b`", "tool:3");
    expect(posted()).toBe("见 https://example.com/a 看看 `：https://example.com/b`");
    // At the limit, the text goes as it is.
    const full = `${"x".repeat(11979)}：https://example.com/`;
    expect(full).toHaveLength(12000);
    expect(channel.checkText!("slack:#C0GENERAL", full)).toBeUndefined();
    await channel.send("slack:#C0GENERAL", full, "tool:4");
    expect(posted()).toBe(full);
  });

  it("writes to a person in a DM", async () => {
    const { fake, channel } = await connect();
    const sent = await channel.send("slack:@U0ALICE", "psst", "tool:1");
    expect(fake.called("conversations.open").map((call) => call.params)).toEqual([{ users: ALICE.id }]);
    expect(fake.called("chat.postMessage")[0]!.params).toMatchObject({ channel: DM.id, markdown_text: "psst" });
    expect(sent).toMatchObject({ place: "slack:#D0ALICE", message: expect.stringMatching(/^slack:#D0ALICE\//) });
  });

  it("finds a sent message again by its send ID, in a place, a thread or a DM", async () => {
    const { fake, channel } = await connect();
    fake.post(GENERAL.id, { user: ALICE.id, text: "release plan?", ts: TS });
    const since = Date.now();
    const inPlace = await channel.send("slack:#C0GENERAL", "one", "tool:1");
    const inThread = await channel.send(`slack:#C0GENERAL/${TS}`, "two", "tool:2");
    const inDm = await channel.send("slack:@U0ALICE", "three", "tool:3");

    const found = await channel.findSent("slack:#C0GENERAL", "tool:1", since);
    expect(found).toMatchObject({ message: inPlace.message, place: "slack:#C0GENERAL" });
    expect(await channel.translate(JSON.parse(JSON.stringify(found!.raw)))).toMatchObject([{ message: inPlace.message, fromMe: true, sendId: "tool:1" }]);
    expect(await channel.findSent(`slack:#C0GENERAL/${TS}`, "tool:2", since)).toMatchObject({ message: inThread.message });
    expect(await channel.findSent("slack:@U0ALICE", "tool:3", since)).toMatchObject({ message: inDm.message, place: "slack:#D0ALICE" });
    // History is read from a minute before the send started, with the metadata.
    expect(fake.called("conversations.history")[0]!.params).toMatchObject({ channel: GENERAL.id, oldest: ((since - 60_000) / 1000).toFixed(6), include_all_metadata: "true" });
    // A send in the thread is found in the thread, not in the place's history.
    expect(await channel.findSent("slack:#C0GENERAL", "tool:2", since)).toBeUndefined();
    expect(await channel.findSent("slack:#C0GENERAL", "tool:9", since)).toBeUndefined();
  });

  it("does not take another bot's message with the same send ID for its own", async () => {
    const { fake, channel } = await connect();
    const since = Date.now();
    // Another Pots bot in the workspace counts its own send IDs, and posted with "tool:1" too.
    const metadata = { event_type: SEND_EVENT_TYPE, event_payload: { send_id: "tool:1" } };
    fake.post(GENERAL.id, { user: "U0OTHERBOT", bot_id: "B0OTHER", bot_profile: { id: "B0OTHER", user_id: "U0OTHERBOT", name: "other" }, text: "not mine", ts: (since / 1000).toFixed(6), metadata } as never);
    expect(await channel.findSent("slack:#C0GENERAL", "tool:1", since)).toBeUndefined();
    const mine = await channel.send("slack:#C0GENERAL", "mine", "tool:1");
    expect(await channel.findSent("slack:#C0GENERAL", "tool:1", since)).toMatchObject({ message: mine.message });
  });

  it("fails to look for a send while it does not know who the bot is, so the send is not posted again", async () => {
    const { fake, channel } = await setUp({ retryConfig: { retries: 0 }, timeout: 2000 });
    fake.fail("auth.test", 400);
    const { sink } = memorySink();
    await expect(channel.start(sink)).rejects.toThrow(/Slack did not say who the bot is/);
    const since = Date.now();
    const metadata = { event_type: SEND_EVENT_TYPE, event_payload: { send_id: "tool:1" } };
    fake.post(GENERAL.id, { user: BOT.user_id, bot_id: BOT.bot_id, text: "mine", ts: (since / 1000).toFixed(6), metadata } as never);
    await expect(channel.findSent("slack:#C0GENERAL", "tool:1", since)).rejects.toThrow();
    await expect(channel.send("slack:#C0GENERAL", "again", "tool:1")).rejects.toThrow();
    expect(fake.called("chat.postMessage")).toEqual([]);
  });

  it("reacts by name, with or without colons, or by the emoji itself, and takes a reaction already there or already gone as done", async () => {
    const { fake, channel } = await connect();
    fake.post(GENERAL.id, { user: ALICE.id, text: "release plan?", ts: TS });
    await channel.react(`slack:#C0GENERAL/${TS}`, ":eyes:", false);
    await channel.react(`slack:#C0GENERAL/${TS}`, "eyes", false);
    await channel.react(`slack:#C0GENERAL/${TS}`, "white_check_mark", false);
    await channel.react(`slack:#C0GENERAL/${TS}`, "👍", false);
    await channel.react(`slack:#C0GENERAL/${TS}`, ":eyes:", true);
    await channel.react(`slack:#C0GENERAL/${TS}`, "eyes", true);
    expect([...fake.called("reactions.add"), ...fake.called("reactions.remove")].map((call) => `${call.method} ${call.params.name}`)).toEqual([
      "reactions.add eyes",
      "reactions.add eyes",
      "reactions.add white_check_mark",
      "reactions.add +1",
      "reactions.remove eyes",
      "reactions.remove eyes",
    ]);
    expect(fake.called("reactions.add")[0]!.params).toEqual({ channel: GENERAL.id, timestamp: TS, name: "eyes" });
    expect([...fake.reactions]).toEqual([`C0GENERAL/${TS}/white_check_mark`, `C0GENERAL/${TS}/+1`]);
    await expect(channel.react(`slack:#C0GENERAL/${TS}`, "🫨🫨", false)).rejects.toThrow("unknown emoji 🫨🫨: give its Slack name");
    // A name with a skin tone, as Slack takes it.
    await channel.react(`slack:#C0GENERAL/${TS}`, ":thumbsup::skin-tone-6:", false);
    expect(fake.called("reactions.add").at(-1)!.params.name).toBe("thumbsup::skin-tone-6");
    await expect(channel.react(`slack:#C0GENERAL/1793080999.000100`, "eyes", false)).rejects.toThrow("message_not_found");
    await expect(channel.react("slack:#C0GENERAL", "eyes", false)).rejects.toThrow("not a message address");
  });

  it("calls any Web API method with the bot token, and uploads a file given as a path", async () => {
    const { fake, channel, dir } = await connect();
    fake.post(GENERAL.id, { user: "UBOT", text: "draft", ts: TS });
    expect(await channel.call("chat.update", { channel: GENERAL.id, ts: TS, markdown_text: "final" })).toMatchObject({ ok: true, ts: TS });
    expect(fake.called("chat.update")[0]).toMatchObject({ params: { channel: GENERAL.id, ts: TS, markdown_text: "final" }, auth: `Bearer ${BOT_TOKEN}` });
    // A method the Slack SDK has no function for goes as it is.
    fake.route("pins.list", (params) => ({ items: [], channel: params.channel }));
    expect(await channel.call("pins.list", { channel: GENERAL.id })).toMatchObject({ ok: true, items: [] });
    await expect(channel.call("no.such.method", {})).rejects.toThrow("unknown_method");

    writeFileSync(join(dir, "report.txt"), "all green");
    const uploaded = await channel.call("files.uploadV2", { channel_id: GENERAL.id, thread_ts: TS, file: join(dir, "report.txt"), filename: "report.txt", title: "Report" });
    expect(uploaded).toMatchObject({ ok: true, files: [{ files: [{ id: "F0UPLOAD1" }] }] });
    expect(fake.called("files.getUploadURLExternal")[0]!.params).toEqual({ filename: "report.txt", length: "9" });
    expect(fake.uploads.get("F0UPLOAD1")).toBe("all green");
    expect(fake.called("files.completeUploadExternal")[0]!.params).toEqual({ files: JSON.stringify([{ id: "F0UPLOAD1", title: "Report" }]), channel_id: GENERAL.id, thread_ts: TS });
  });

  it("passes a file ID on as it is, and fails at once for a local file that is not there", async () => {
    const { fake, channel, dir } = await connect();
    fake.route("files.delete", () => ({}));
    // files.delete takes the file's ID. Read as a path, it was a body that never ended, and Slack answered 408.
    expect(await channel.call("files.delete", { file: "F0TAKE1PDF" })).toMatchObject({ ok: true });
    expect(fake.called("files.delete")).toEqual([expect.objectContaining({ params: { file: "F0TAKE1PDF" }, files: {} })]);
    const started = Date.now();
    await expect(channel.call("files.uploadV2", { channel_id: GENERAL.id, file: join(dir, "missing.pdf"), filename: "missing.pdf" })).rejects.toThrow(
      `ENOENT: no such file or directory, open '${join(dir, "missing.pdf")}'`,
    );
    await expect(
      channel.call("files.uploadV2", { channel_id: GENERAL.id, file_uploads: [{ file: join(dir, "missing.pdf"), filename: "missing.pdf" }] }),
    ).rejects.toThrow("ENOENT");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fake.called("files.getUploadURLExternal")).toEqual([]);
  });

  it("tries a request again when Slack does not answer it, for a limited time, and then says how long it tried", async () => {
    const { fake, channel } = await connect({}, { timeout: 300, retryConfig: { retries: 10, minTimeout: 20, maxTimeout: 20, maxRetryTime: 1_000 } });
    fake.route("files.info", (params) => ({ file: { id: params.file } }));
    fake.route("files.delete", () => ({}));
    // An HTTP error once: the next try gets the answer.
    fake.fail("files.info", 503, 1);
    expect(await channel.call("files.info", { file: "F0ONE" })).toMatchObject({ ok: true });
    expect(fake.called("files.info")).toHaveLength(2);
    // Slack answers 408 each time: the tries stop after the retry time, not after the SDK's default of about 30 minutes.
    fake.fail("files.delete", 408);
    let started = Date.now();
    await expect(channel.call("files.delete", { file: "F0TAKE1PDF" })).rejects.toThrow(/^An HTTP protocol error occurred: statusCode = 408; tried for \d+ s, then gave up$/);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(fake.called("files.delete").length).toBeGreaterThan(1);
    // No answer at all: each try ends at the request timeout.
    fake.fail("pins.list", "silent");
    started = Date.now();
    await expect(channel.call("pins.list", { channel: GENERAL.id })).rejects.toThrow(/^A request error occurred: timeout of 300ms exceeded; tried for \d+ s, then gave up$/);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(fake.called("pins.list").length).toBeGreaterThan(1);
  });

  it("posts a send once when Slack took it but its answer was lost, and again when Slack did not take it", async () => {
    const { fake, channel } = await connect({}, { timeout: 300, retryConfig: { retries: 10, minTimeout: 20, maxTimeout: 20, maxRetryTime: 1_000 } });
    const posts = async () => ((await channel.call("conversations.history", { channel: GENERAL.id, include_all_metadata: true })) as { messages: SlackMessage[] }).messages;
    // Slack took the post: no answer, or the connection closed. It is found by its send ID, not posted again.
    for (const [status, sendId] of [["taken", "tool:1"], ["dropped", "tool:2"]] as const) {
      fake.fail("chat.postMessage", status, 1);
      const sent = await channel.send("slack:#C0GENERAL", `hello ${status}`, sendId);
      const [posted] = (await posts()).filter((message) => message.metadata?.event_payload?.send_id === sendId);
      expect(sent).toMatchObject({ message: `slack:#C0GENERAL/${posted!.ts}`, place: "slack:#C0GENERAL" });
      expect(await channel.translate(JSON.parse(JSON.stringify(sent.raw)))).toMatchObject([{ message: sent.message, fromMe: true, sendId, text: `hello ${status}` }]);
    }
    expect(fake.called("chat.postMessage")).toHaveLength(2);
    // Slack did not take it: no answer, or an HTTP error. Not found, so posted again.
    fake.fail("chat.postMessage", "silent", 1);
    await channel.send("slack:#C0GENERAL", "hello silent", "tool:3");
    fake.fail("chat.postMessage", 503, 1);
    await channel.send("slack:#C0GENERAL", "hello 503", "tool:4");
    expect(fake.called("chat.postMessage")).toHaveLength(6);
    expect((await posts()).map((message) => message.text).reverse()).toEqual(["hello taken", "hello dropped", "hello silent", "hello 503"]);
    // Slack never answers: the send ends after the retry time, and says how long it tried.
    fake.fail("chat.postMessage", "silent");
    const started = Date.now();
    await expect(channel.send("slack:#C0GENERAL", "hello nobody", "tool:5")).rejects.toThrow(/^A request error occurred: timeout of 300ms exceeded; tried for \d+ s, then gave up$/);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect((await posts()).map((message) => message.text)).not.toContain("hello nobody");
  });

  it("looks for a send's post again right before each post again, tries a look that fails again, and looks a last time", async () => {
    const { fake, channel } = await connect({}, { timeout: 300, retryConfig: { retries: 10, minTimeout: 500, maxTimeout: 500, maxRetryTime: 3_000 } });
    const taken = {
      user: BOT.user_id,
      bot_id: BOT.bot_id,
      text: "late",
      ts: `${Math.floor(Date.now() / 1000)}.900001`,
      metadata: { event_type: "pi_durable_bot_send", event_payload: { send_id: "tool:1" } },
    };
    // No answer: the try ends at 300 ms. The post comes into the history at 400 ms, during the wait of 500 ms. The look
    // right before the next post finds it, so it is not posted again.
    fake.fail("chat.postMessage", "silent", 1);
    const sending = channel.send("slack:#C0GENERAL", "late", "tool:1");
    await until(() => fake.called("chat.postMessage").length === 1);
    setTimeout(() => fake.post(GENERAL.id, taken), 400);
    expect((await sending).message).toBe(`slack:#C0GENERAL/${taken.ts}`);
    expect(fake.called("chat.postMessage")).toHaveLength(1);
    // An HTTP error, then a look that Slack refuses for a while: looked for again, and posted again once a look worked.
    let looks = 0;
    fake.route("conversations.history", () => (++looks === 1 ? { ok: false, error: "service_unavailable" } : undefined));
    fake.fail("chat.postMessage", 503, 1);
    await channel.send("slack:#C0GENERAL", "after the outage", "tool:2");
    expect(looks).toBe(2);
    expect(fake.called("chat.postMessage")).toHaveLength(3);
    // No tries left: a last look finds a post that Slack took.
    const once = await connect({}, { timeout: 300, retryConfig: { retries: 0 } });
    once.fake.fail("chat.postMessage", "taken", 1);
    await once.channel.send("slack:#C0GENERAL", "the last look", "tool:3");
    expect(once.fake.called("chat.postMessage")).toHaveLength(1);
    expect(once.fake.called("conversations.history")).toHaveLength(1);
  });

  it("waits between a send's posts as the Slack SDK does, up to twice as long at random", async () => {
    const { fake, channel } = await connect({}, { timeout: 300, retryConfig: { retries: 10, factor: 1, minTimeout: 300, maxTimeout: 1_000, randomize: true, maxRetryTime: 5_000 } });
    const random = vi.spyOn(Math, "random").mockReturnValue(0.99);
    cleanup.push(async () => random.mockRestore());
    fake.fail("chat.postMessage", 503, 1);
    const started = Date.now();
    await channel.send("slack:#C0GENERAL", "hello", "tool:1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(590);
    expect(fake.called("chat.postMessage")).toHaveLength(2);
  });

  it("gives a request that sends a file more time, by the file's size", async () => {
    const { fake, channel, dir } = await connect({}, { timeout: 300, retryConfig: { retries: 0 } });
    // The upload takes 700 ms: longer than the request timeout, shorter than its time for 200 kB (a minute for each 5 MB).
    fake.uploadDelay = 700;
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(200_000, 1));
    expect(await channel.call("files.uploadV2", { channel_id: GENERAL.id, file: join(dir, "big.bin"), filename: "big.bin" })).toMatchObject({ ok: true });
    expect(fake.uploads.get("F0UPLOAD1")).toHaveLength(200_000);
    // A small file gets little more time.
    writeFileSync(join(dir, "small.txt"), "all green");
    await expect(channel.call("files.uploadV2", { channel_id: GENERAL.id, file: join(dir, "small.txt"), filename: "small.txt" })).rejects.toThrow(/timeout of 30\dms exceeded/);
  });

  it("gives Slack's details when it refuses a call, a send or a reaction, and never a token", async () => {
    const { fake, channel } = await connect();
    const messages = ["[ERROR] must be more than 0 characters [json-pointer:/blocks/0/text/text]", "[ERROR] unsupported type: botton [json-pointer:/blocks/1/elements/0/type]"];
    fake.route("chat.postMessage", () => ({ ok: false, error: "invalid_blocks", errors: messages, response_metadata: { messages } }));
    const refused = await channel
      .call("chat.postMessage", { channel: GENERAL.id, blocks: [{ type: "section", text: { type: "mrkdwn", text: "" } }] })
      .then(() => undefined, (error: Error) => error.message);
    expect(refused).toBe(`An API error occurred: invalid_blocks. Slack's answer: ${JSON.stringify({ error: "invalid_blocks", errors: messages, response_metadata: { messages } })}`);
    const sent = await channel.send("slack:#C0GENERAL", "hello", "tool:1").then(() => undefined, (error: Error) => error.message);
    expect(sent).toContain("invalid_blocks");
    expect(sent).toContain("json-pointer:/blocks/0/text/text");
    fake.route("reactions.add", () => ({ ok: false, error: "missing_scope", needed: "reactions:write", provided: "chat:write" }));
    const reacted = await channel.react(`slack:#C0GENERAL/${TS}`, "eyes", false).then(() => undefined, (error: Error) => error.message);
    expect(reacted).toBe(`An API error occurred: missing_scope. Slack's answer: {"error":"missing_scope","needed":"reactions:write","provided":"chat:write"}`);
    for (const text of [refused, sent, reacted]) for (const secret of [BOT_TOKEN, APP_TOKEN]) expect(text).not.toContain(secret);
  });

  it("parses only its own addresses", async () => {
    const { channel } = await setUp();
    expect(channel.owns("slack:#C0GENERAL")).toBe(true);
    expect(channel.owns("slack-acme:#C0GENERAL")).toBe(false);
    expect(channel.placeOf("slack:#C0GENERAL")).toBe("slack:#C0GENERAL");
    expect(channel.placeOf(`slack:#C0GENERAL/${TS}`)).toBe("slack:#C0GENERAL");
    expect(channel.placeOf("slack:@U0ALICE")).toBeUndefined();
    expect(() => channel.placeOf("slack:#general")).toThrow("bad slack address");
    expect(() => channel.placeOf("discord:#20")).toThrow("not a slack address");
  });

  it("keeps a bare @name as text, since Slack would show <@name> for a name that is not a person's ID", () => {
    const sdk = new GatewaySlackAdapter({ mode: "socket", appToken: "xapp-test", botToken: "xoxb-test", userName: "Pots" });
    const converter = (sdk as unknown as { formatConverter: { toSlackPayload(message: { markdown: string }): unknown } }).formatConverter;
    expect(converter.toSlackPayload({ markdown: "The Telegram bot is @colyclawbot, ask <@U0CC833JMQU> {{emoji:thumbs_up}}" })).toEqual({
      markdown_text: "The Telegram bot is @colyclawbot, ask <@U0CC833JMQU> :+1:",
    });
  });

  it("keeps a bare @name as text also when it is the name of a person the channel has seen", async () => {
    const { fake, channel, receive } = await connect();
    // Alice's message makes her name known to the Slack SDK.
    await receive(message({ text: "hi" }));
    await channel.send("slack:#C0GENERAL", "ask @alice or @Alice, or <slack:@U0ALICE>", "tool:1");
    expect(fake.called("chat.postMessage")[0]!.params.markdown_text).toBe("ask @alice or @Alice, or <@U0ALICE>");
  });
});

describe("Slack typing", () => {
  it("sets the status of the thread of the message that woke the bot, every 90 seconds, and clears it with an empty one", async () => {
    const { fake, channel } = await connect();
    fake.post(GENERAL.id, { user: ALICE.id, text: "release plan?", ts: TS });
    fake.post(GENERAL.id, { user: BOB.id, text: "in the thread", ts: "1793080261.000100", thread_ts: TS });
    fake.post(GENERAL.id, { user: BOB.id, text: "no thread", ts: "1793080262.000100" });
    fake.route("assistant.threads.setStatus", () => ({}));
    const working = channel.working!;
    expect(working.every).toBe(90_000);
    // A reply in a thread: the thread's first message, looked up once.
    await working.show("slack:#C0GENERAL/1793080261.000100");
    await working.show("slack:#C0GENERAL/1793080261.000100");
    await working.stop!("slack:#C0GENERAL/1793080261.000100");
    // A message with no thread yet: under it.
    await working.show("slack:#C0GENERAL/1793080262.000100");
    // A place alone: nothing.
    await working.show("slack:#C0GENERAL");
    const status = (thread_ts: string, status: string) => ({ channel_id: GENERAL.id, thread_ts, status });
    expect(fake.called("assistant.threads.setStatus").map((call) => call.params)).toEqual([
      status(TS, "is working…"),
      status(TS, "is working…"),
      status(TS, ""),
      status("1793080262.000100", "is working…"),
    ]);
    expect(fake.called("conversations.replies")).toHaveLength(2);
    // Through a Slack client of its own, with the bot token.
    expect(fake.called("assistant.threads.setStatus").map((call) => call.auth)).toEqual(Array(4).fill(`Bearer ${BOT_TOKEN}`));
    fake.route("assistant.threads.setStatus", () => ({ ok: false, error: "missing_scope" }));
    await expect(working.show("slack:#C0GENERAL/1793080262.000100")).rejects.toThrow("missing_scope");
  });

  // Codex's review: a 429 on the status, with Retry-After 1, paused the SDK client's queue and held up a send by 1 s.
  it("fails at once when Slack says too many requests, tries once, and never holds up a send", async () => {
    const { fake, channel } = await connect();
    fake.post(GENERAL.id, { user: ALICE.id, text: "release plan?", ts: TS });
    const working = channel.working!;
    fake.fail("assistant.threads.setStatus", 429, 1, 1);
    const started = Date.now();
    const shown = working.show(`slack:#C0GENERAL/${TS}`);
    const sent = channel.send("slack:#C0GENERAL", "the plan", "tool:1");
    await expect(shown).rejects.toThrow(/rate-limit .* 1 second/);
    await sent;
    expect(Date.now() - started).toBeLessThan(800);
    expect(fake.called("assistant.threads.setStatus")).toHaveLength(1);
    // The thread lookup too: tried once.
    fake.fail("conversations.replies", 429, 1, 1);
    await expect(working.show("slack:#C0GENERAL/1793080299.000100")).rejects.toThrow("rate-limit");
    expect(fake.called("conversations.replies").filter((call) => call.params.ts === "1793080299.000100")).toHaveLength(1);
  });
  it("says where it posts right before it posts: a send, also to a person, and a message posted with call", async () => {
    const said: string[] = [];
    let fake!: FakeSlack;
    const connected = await connect({ sending: (place) => void said.push(`${place} after ${fake.called("chat.postMessage").length}`) });
    fake = connected.fake;
    await connected.channel.send("slack:@U0ALICE", "psst", "tool:1");
    await connected.channel.send("slack:#C0GENERAL", "the plan", "tool:2");
    await connected.channel.call("chat.postMessage", { channel: GENERAL.id, text: "a card" });
    await connected.channel.call("conversations.info", { channel: GENERAL.id });
    expect(said).toEqual(["slack:#D0ALICE after 0", "slack:#C0GENERAL after 1", "slack:#C0GENERAL after 2"]);
  });
});
