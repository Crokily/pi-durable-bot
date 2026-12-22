import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { coworker, type FakeModel, startFakeModel, wakes } from "./support/fake-model.ts";
import { FakeFeishu } from "./support/feishu.ts";
import { pause, TestGateway, waitFor } from "./support/gateway.ts";

const SCALE = 0.01;

let model: FakeModel;
let gateway: TestGateway;
let feishu: FakeFeishu;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  await feishu?.close();
});

it("tells the bot of a channel that is down for 5 minutes and of its return, with one line in each other wake meanwhile", { timeout: 60_000 }, async () => {
  feishu = await FakeFeishu.start();
  const posts: Record<string, unknown>[] = [];
  feishu.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: "oc_1", name: "Lab" }], has_more: false }));
  feishu.route("GET", "/im/v1/chats/oc_1", () => ({ name: "Lab", chat_mode: "group", group_message_type: "chat" }));
  feishu.route("GET", "/im/v1/messages", () => ({ items: posts, has_more: false }));
  model = await startFakeModel(coworker);
  gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: String(SCALE) } });
  const secrets = join(gateway.home, "feishu.env");
  const login = (secret: string) => writeFileSync(secrets, `FEISHU_APP_ID=${feishu.appId}\nFEISHU_APP_SECRET=${secret}\n`);
  login("an-old-secret");
  const file = join(gateway.botDir, "bot.json");
  const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: unknown[] };
  definition.channels.push({ id: "feishu", type: "feishu", secrets, domain: feishu.url });
  writeFileSync(file, JSON.stringify(definition));
  const told = () => wakes(model).filter((wake) => wake.startsWith("[wake] the connection of your channel feishu changed: "));
  const answered = async (text: string) => {
    const before = gateway.sent().length;
    gateway.say("dm-alice", "alice", text);
    await waitFor(() => gateway.sent().length === before + 1, { what: `the answer to ${text}` });
    return wakes(model).findLast((wake) => wake.includes(text))!;
  };

  const started = Date.now();
  await gateway.start();
  await waitFor(() => told().length === 1, { what: "the wake that the channel is down", timeout: 20_000 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(5 * 60_000 * SCALE);
  expect(told()[0]).toMatch(/\nNote: feishu has been disconnected since \d{4}-\d\d-\d\d \d\d:\d\d\S* .*\(.*app secret invalid.*\)\. Pots keeps trying, and wakes you once more when it is connected again and has read what it missed\.\n/);
  expect(told()[0]).not.toMatch(/^Disconnected now/m);
  expect(await answered("are you there?")).toMatch(/\nDisconnected now: feishu, since \d{4}-\d\d-\d\d \d\d:\d\d.*$/);
  expect(gateway.pots("status")).toMatch(/, channels test, feishu \(disconnected since .+: .*app secret invalid.*\)$/m);

  const now = String(Date.now());
  posts.push({ message_id: "om_1", msg_type: "text", create_time: now, update_time: now, chat_id: "oc_1", sender: { id: "ou_a", id_type: "open_id", sender_type: "user" }, body: { content: JSON.stringify({ text: "the build is red" }) }, mentions: [] });
  login(feishu.appSecret);
  await waitFor(() => told().length === 2, { what: "the wake that the channel is back", timeout: 30_000 });
  expect(told()[1]).toMatch(/\nNote: feishu is connected again\. It was disconnected from .+ to .+ \(.*app secret invalid.*\)\. Pots read 1 message that came while it was disconnected\.\n/);
  expect(await answered("and now?")).not.toMatch(/Disconnected now/);
  expect(gateway.pots("status")).toMatch(/, channels test, feishu$/m);
  await pause(5 * 60_000 * SCALE);
  expect(told()).toHaveLength(2);
  expect(gateway.query<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'connection' AND channel = 'feishu' ORDER BY id").map(({ text }) => text)).toEqual([
    expect.stringMatching(/^not connected: .*app secret invalid/),
    "connected",
    "read 1 message that came while it was disconnected",
  ]);
  expect(gateway.query("SELECT 1 FROM gw_events WHERE kind = 'message' AND text = 'the build is red'")).toHaveLength(1);
});
