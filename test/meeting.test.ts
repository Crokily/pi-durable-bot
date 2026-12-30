import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { imageSize } from "../src/agent/judge-images.ts";
import { Browser, startChrome } from "../src/channels/meeting/chrome.ts";
import { loadChannel } from "../src/channels/load.ts";
import { createChannel } from "../src/channels/meeting/index.ts";
import type { ChannelAdapter, ChannelSink, Happening } from "../src/core/channel.ts";
import { Working } from "../src/gateway/working.ts";
import { chromePath } from "./support/chrome.ts";
import { type FakeMeet, startFakeMeet, startScreen } from "./support/fake-meet.ts";
import { agentRequests, type FakeModel, isChild, isJudge, lastUser, startFakeModel } from "./support/fake-model.ts";
import { TestGateway, waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";

const moreFlags: string[] = vi.hoisted(() => []);

vi.mock("../src/channels/meeting/chrome.ts", async (original) => {
  const real = await original<typeof import("../src/channels/meeting/chrome.ts")>();
  // On macOS, keychain dialogs block Chrome where the tests' home has no keychain: https://github.com/chromium/chromium/blob/d48beff99ba91e26d34d6e146f639511aade08b7/components/os_crypt/common/os_crypt_switches.h#L16-L18
  return { ...real, startChrome: (options: import("../src/channels/meeting/chrome.ts").ChromeOptions) => real.startChrome({ ...options, flags: [...options.flags, "--use-mock-keychain", ...moreFlags] }) };
});

const kit = new URL("../kit/meeting/", import.meta.url);
const screen = chromePath() ? await startScreen() : undefined;

const TONE = `node -e "const n=8000,b=Buffer.alloc(44+2*n);b.write('RIFF',0);b.writeUInt32LE(36+2*n,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(2*n,40);for(let i=0;i<n;i++)b.writeInt16LE(8000*Math.sin(i/4),44+2*i);process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(b))"`;

let dir: string;
let happened: Happening[];
let channels: ChannelAdapter[];
let refuse: ((raw: unknown) => boolean) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pots-meeting-"));
  happened = [];
  channels = [];
  refuse = undefined;
});

afterEach(async () => {
  for (const channel of channels) {
    await channel.call("stop", {}).catch(() => {});
    await channel.call("leave", {}).catch(() => {});
    await channel.stop();
  }
  await sleep(200);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}, 60_000);

async function open(more: Record<string, unknown> = {}): Promise<ChannelAdapter> {
  const channel = createChannel({ id: "meet", type: "meeting", voice: TONE, ...more }, { botDir: dir, botName: "Nova", log: () => {}, ...(screen ? { screen: screen.env } : {}) });
  const seen = new Set<string>();
  const receive = async (id: string, raw: unknown) => {
    if (seen.has(id)) return;
    seen.add(id);
    happened.push(...(await channel.translate(raw)));
  };
  await channel.start({ receive: async (id: string, raw: unknown) => (refuse?.(raw) ? Promise.reject(new Error("the log is busy")) : receive(id, raw)), log: () => {} } as unknown as ChannelSink);
  channels.push(channel);
  return channel;
}

async function until<T>(what: () => T | undefined | false | Promise<T | undefined | false>, ms = WAIT_MS): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const value = await what();
    if (value) return value;
    if (Date.now() > end) throw new Error(`it did not happen; happened: ${JSON.stringify(happened.map(({ kind, text }) => [kind, text]))}`);
  }
}

const inPage = async (channel: ChannelAdapter, expression: string) => ((await channel.call("Runtime.evaluate", { expression, returnByValue: true })) as { result: { value?: unknown } }).result.value;
const kept = () => (existsSync(join(dir, "files")) ? (readdirSync(join(dir, "files", "tmp", "calls"), { recursive: true }) as string[]).filter((name) => /\.\w+$/.test(name)) : []);
const said = (text: string) => happened.find((each) => (each.kind === "message" || each.kind === "edit") && !each.fromMe && each.text === text);

function tone(): Buffer {
  const wav = Buffer.alloc(44 + 160_000);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + 160_000, 4);
  wav.write("WAVEfmt ", 8);
  for (const [at, value] of [[16, 16], [24, 8_000], [28, 16_000]] as const) wav.writeUInt32LE(value, at);
  for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]] as const) wav.writeUInt16LE(value, at);
  wav.write("data", 36);
  wav.writeUInt32LE(160_000, 40);
  return wav;
}

test("what still waits after speak is told as such, with what was heard of it", async () => {
  const channel = createChannel({ id: "meet", type: "meeting" }, { botDir: dir, botName: "Nova", log: () => {} });
  const [told] = await channel.translate({ e: "waits", at: 1, place: { address: "meet:#x" }, seconds: 8, text: "The total is wrong.", said: "The to", atOnce: true });
  expect(told!.text).toBe('You asked with speak to say this, and it still waits, because nobody has left a gap of 0.3 s between their words in the last 8 s: "The total is wrong." Heard of it so far: "The to" It begins at the first such gap. stop drops it.');
});

test("a meeting refuses wakeFrom", async () => {
  await expect(loadChannel({ id: "meet", type: "meeting", wakeFrom: ["meet:@1"] }, { botDir: dir, botName: "Nova", log: () => {} })).rejects.toThrow(/a meeting takes no "wakeFrom"/);
});

describe.skipIf(!screen)("a call in a real Chrome, on a page that stands in for Google Meet", { timeout: 90_000 }, () => {
  let meet: FakeMeet;
  beforeAll(async () => {
    meet = await startFakeMeet();
  });
  afterAll(async () => {
    await meet.close();
    screen?.stop();
  });

  const useMeetScript = () => {
    mkdirSync(join(dir, "meeting"), { recursive: true });
    copyFileSync(new URL("meet.google.com.js", kit), join(dir, "meeting", "localhost.js"));
  };
  const join_ = async (channel: ChannelAdapter, code = "abc-defg-hij") => {
    const answer = (await channel.call("join", { url: new URL(code, meet.url).href })) as { state: string; place: string; people: string[] };
    await until(() => inPage(channel, "!document.getElementById('captions').hidden"));
    return answer;
  };

  test("it hears who says what, types, speaks, reacts, presents and leaves", async () => {
    useMeetScript();
    const channel = await open();
    const { state, place, people } = await join_(channel);
    expect({ state, people }).toEqual({ state: "in", people: ["Ann Lee"] });
    await inPage(channel, "fake.says(2, 'the plan costs twenty thousand'), 1");
    const heard = await until(() => said("the plan costs twenty thousand"));
    expect(heard).toMatchObject({ person: { name: "Ann Lee" }, place: { address: place, kind: "call", name: "Weekly plan" } });

    await channel.send(`${place}/chat`, "first line\nsecond line", "s1");
    await inPage(channel, "fake.types('Ann Lee', 'the link is in the plan')");
    await until(() => said("(typed in the chat) the link is in the plan"));

    await channel.send(place, "I read the plan. It costs twenty-one thousand.", "s2");
    await until(async () => ((await inPage(channel, "potsSeat.log.filter((x) => x.e === 'said').length")) as number) > 0);
    await channel.react(heard.message!, "👍", false);
    expect(await inPage(channel, "fake.reactions.join()")).toBe("👍");
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title><h1>Twenty thousand</h1>");
    expect(await channel.call("present", { file: shown })).toMatchObject({ done: true, title: "The plan", text: "Twenty thousand" });
    expect(await inPage(channel, "potsSeat.sharing()")).toBe(true);

    const scene = await channel.live!.scene(place);
    expect(scene).toMatchObject({ inside: true, people: ["Ann Lee"] });
    expect(readFileSync(scene!.picture!).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    await until(async () => (await channel.live!.scene(place))!.recordings.find((each) => each.of === "sound" && existsSync(each.path)));
    expect(happened.filter((each) => each.text?.includes("second line"))).toEqual([]);
    await channel.call("leave", {});
    expect(await channel.live!.scene(place)).toMatchObject({ inside: false });
  });

  test("a long caption comes whole, and one that cannot be read is told", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const long = "他主要是默默倾听平时不说话，".repeat(12) + "需要他的时候叫他。";
    await inPage(channel, `(async () => { for (const end of [20, 60, 80, ${long.length}]) { await fake.caption(7, 2, ${JSON.stringify(long)}.slice(0, end)); await new Promise((r) => setTimeout(r, 150)); } })(), 1`);
    await until(() => said(long));
    expect(happened.filter((each) => each.mentionsMe && each.text?.includes("cannot read"))).toEqual([]);
    await inPage(channel, "fake.sends([0x12, 0x50, ...Array(80).fill(7)]), fake.sends([0x12, 0x50, ...Array(80).fill(7)]), 1");
    await until(() => happened.find((each) => each.mentionsMe && each.text?.includes("cannot read")));
    await sleep(500);
    expect(happened.filter((each) => each.text?.includes("cannot read"))).toHaveLength(1);
  });

  test("a page that a busy computer holds up still knows when the last sound was", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, `(async () => { await fake.voice(1250); await fake.caption(7, 2, "the plan costs twenty"); await new Promise((r) => setTimeout(r, 1000)); fake.soundEnds = fake.voiceBegan + 1250; for (const end = Date.now() + 550; Date.now() < end; ); })(), 1`);
    const at = (await until(() => said("the plan costs twenty"))).at - ((await inPage(channel, "fake.soundEnds")) as number);
    expect(at).toBeGreaterThan(440);
    expect(at).toBeLessThan(900);
  });

  test("a person whose tile the page folds away is still in the call, until the page counts one less", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await inPage(channel, "fake.folds()");
    await sleep(7_500);
    expect(await channel.live!.scene(place)).toMatchObject({ people: ["Ann Lee"] });
    await inPage(channel, "fake.leaves()");
    await until(() => happened.find((each) => each.text === "Everyone else has left: only you are in the call."));
    expect(happened.filter((each) => each.kind === "leave")).toHaveLength(1);
  });

  test("messages sent together are said whole, one after the other", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    const [one, two] = await Promise.all([
      channel.send(place, "The first message has a sentence. And it has another one.", "s1"),
      channel.send(place, "The second message has a sentence. And it has another one.", "s2"),
    ]);
    expect(one.message).not.toBe(two.message);
    const log = async () => (await inPage(channel, "potsSeat.log.filter((x) => ['saying', 'said', 'cut', 'unsaid'].includes(x.e)).map((x) => x.e)")) as string[];
    await until(async () => (await log()).length >= 4);
    expect(await log()).toEqual(["saying", "said", "saying", "said"]);
  });

  test("stop also ends what the voice command still makes", async () => {
    useMeetScript();
    const channel = await open({ voice: `sleep 2; ${TONE}` });
    const { place } = await join_(channel);
    await channel.send(place, "The first thing I want to say.", "s1");
    await channel.send(place, "The second thing I want to say.", "s2");
    expect(await channel.call("stop", {})).toEqual({ stopped: true });
    await sleep(4_000);
    expect(await inPage(channel, "potsSeat.log.filter((x) => x.e === 'saying').length")).toBe(0);
    expect(happened.filter((each) => each.kind === "edit" && each.text?.startsWith("(not said)"))).toHaveLength(2);
  });

  test("Pots stops and starts in the middle of a call: the bot is still in it, has what was said meanwhile, and is told the next words as they come", async () => {
    useMeetScript();
    const before = await open();
    const { place } = await join_(before);
    await inPage(before, "setTimeout(() => fake.says(2, 'we moved it to Friday'), 1500), 1");
    await before.stop();
    channels = [];
    await sleep(4_000);
    expect(said("we moved it to Friday")).toBeUndefined();
    const after = await open();
    expect(await until(() => said("we moved it to Friday"))).toMatchObject({ place: { address: place } });
    expect(await after.live!.scene(place)).toMatchObject({ inside: true, people: ["Ann Lee"] });
    await inPage(after, "potsSeat.since = () => ({ epoch: potsSeat.epoch, events: [] }), fake.says(2, 'at ten in the morning'), 1");
    await until(() => said("at ten in the morning"));
  });

  test("the page has lost a button and the captions: the bot is told, and what is there works", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = (await channel.call("join", { url: meet.url })) as { place: string };
    await inPage(channel, "document.getElementById('hand').remove(), document.getElementById('cc').remove(), document.getElementById('captions').remove()");
    await expect(channel.call("hand", {})).rejects.toThrow(/Send a reaction/);
    expect(await channel.call("press", { button: "Send a reaction" })).toMatchObject({ done: true });
    await expect(channel.call("captions", {})).rejects.toThrow(/no button for captions/);
    await inPage(channel, "fake.voice(60_000), 1");
    const deaf = await until(() => happened.find((each) => each.text?.includes("no captions come")), 30_000);
    expect(deaf).toMatchObject({ mentionsMe: true, place: { address: place } });
    await inPage(channel, "fake.types('Ann Lee', 'do you hear us?')");
    await until(() => said("(typed in the chat) do you hear us?"));
  });

  test("sound without words is told as soon on a busy computer, whose page looks only a few times in a second", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, "setInterval(() => { for (const end = Date.now() + 300; Date.now() < end; ); }, 310), fake.voice(60_000), 1");
    await until(() => happened.find((each) => each.text?.includes("no captions come")), 20_000);
  });

  test("the bot's own captions are no captions of the others: who then speaks without any is told as soon", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await until(() => inPage(channel, "potsSeat.now().people.some((p) => p.me)"));
    await inPage(channel, "fake.says(1, 'hello Ann shall we begin'), 1");
    await sleep(1_500);
    await inPage(channel, "fake.voice(60_000), 1");
    await until(() => happened.find((each) => each.text?.includes("no captions come")), 20_000);
  });

  test("sound without words is told once in a call, and after captions have come only when it goes on for long", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const told = () => happened.filter((each) => each.mentionsMe && each.text?.includes("no captions come")).length;
    const later = (ms: number) => inPage(channel, `(() => { const now = Date.now; Date.now = () => now() + ${ms}; })()`);
    await inPage(channel, "fake.voice(60_000), 1");
    await until(told);
    await later(130_000);
    await sleep(12_000);
    expect(told()).toBe(1);

    await channel.call("leave", {});
    happened = [];
    await join_(channel, "bbb-bbbb-bbb");
    await inPage(channel, "fake.says(2, 'the plan is ready')");
    await until(() => said("the plan is ready"));
    await inPage(channel, "fake.voice(60_000), 1");
    await sleep(14_000);
    expect(told()).toBe(0);
  });

  test("with a second ear each stretch says what the captions wrote and what the ear heard, nothing merged and nothing dropped", async () => {
    useMeetScript();
    const heard = join(dir, "heard.txt");
    const says = (words: string) => writeFileSync(heard, words);
    const channel = await open({ transcribe: `node -e "const fs=require('fs');const wav=fs.readFileSync(0);if(wav.subarray(0,4)!='RIFF')process.exit(2);const t=fs.readFileSync('${heard.replaceAll("\\", "/")}','utf8');if(t==='fail'){console.error('no such model');process.exit(1)}setTimeout(()=>console.log(t),1000)"` });
    const { place } = await join_(channel);
    const sound = (ms: number) => inPage(channel, `fake.voice(${ms}), 1`);
    const texts = () => happened.filter((each) => !each.fromMe && (each.kind === "message" || each.kind === "edit")).map((each) => [each.text, each.past === true]);

    says("Nova, open the CHART please");
    await sound(1_500);
    await inPage(channel, "fake.says(2, 'nothing open the cart please')");
    await until(() => said("Captions: nothing open the cart please\nSecond ear: Nova, open the CHART please"));
    expect(happened.find((each) => each.kind === "message")!.place!.description).toContain('"Second ear" what a speech model of Nova heard');
    await inPage(channel, "fake.caption(fake.ids, 2, 'nothing open the card please')");
    await until(() => said("Captions: nothing open the card please\nSecond ear: Nova, open the CHART please"));
    expect(texts()).toEqual([
      ["Captions: nothing open the cart please\nSecond ear: (has not finished)", false],
      ["Captions: nothing open the cart please\nSecond ear: Nova, open the CHART please", false],
      ["Captions: nothing open the card please\nSecond ear: Nova, open the CHART please", false],
    ]);

    happened = [];
    says("and the plan");
    await sound(1_500);
    await inPage(channel, "(async () => { const id = fake.ids; for (const text of ['nothing open the card please and', 'nothing open the card please and the plan']) { fake.caption(id, 2, text); await new Promise((r) => setTimeout(r, 120)); } })(), 1");
    await until(() => said("Captions: nothing open the card please and the plan\nSecond ear: Nova, open the CHART please and the plan"));
    expect(texts()[0]).toEqual(["Captions: nothing open the card please and the plan\nSecond ear: Nova, open the CHART please (up to here; it has not finished the rest)", false]);

    says("");
    await sound(1_500);
    await inPage(channel, "fake.caption(fake.ids, 2, 'nothing open the card please and the plan too')");
    await until(() => said("Captions: nothing open the card please and the plan too\nSecond ear: Nova, open the CHART please and the plan (up to here; it heard no words after that)"));

    happened = [];
    says("one");
    await sound(1_000);
    await inPage(channel, "fake.comes(3, 'Bo Chan'), fake.says(3, 'won')");
    await until(() => said("Captions: won\nSecond ear: (has not finished)"));
    await sleep(500);
    says("two");
    await sound(700);
    await inPage(channel, "fake.caption(fake.ids, 3, 'won to')");
    await until(() => said("Captions: won to\nSecond ear: one two"));

    happened = [];
    says("Fine.");
    await sound(1_000);
    await inPage(channel, "fake.says(3, 'fine')");
    await until(() => said("Captions and second ear: fine"));
    expect(texts().at(-1)).toEqual(["Captions and second ear: fine", true]);

    happened = [];
    says("Fine and good.");
    await sound(2_500);
    await inPage(channel, "fake.speaks(2, 2500)");
    expect(await until(() => said("Captions: (wrote no words)\nSecond ear: Fine and good."))).toMatchObject({ kind: "message", person: { name: "Ann Lee" }, place: { address: place } });
    says("");
    await sleep(3_000);
    await sound(2_500);
    await inPage(channel, "fake.speaks(2, 2500)");
    expect(await until(() => happened.find((each) => each.text === "(someone spoke here, and Meet wrote no words for it; the second ear heard none)"))).not.toHaveProperty("past");

    happened = [];
    says("fail");
    for (const words of ["the first line", "the second line"]) {
      await sound(1_500);
      await inPage(channel, `fake.says(2, '${words}')`);
      await until(() => said(`Captions: ${words}\nSecond ear: (failed)`));
      await inPage(channel, "potsSeat.typed({ id: Date.now(), text: 'x' })");
    }
    expect(happened.filter((each) => each.mentionsMe && each.text?.startsWith("Your second ear fails")).map((each) => each.text)).toEqual([expect.stringContaining("no such model")]);
  });

  test("a host lets it in later: it is told that it waits, and then that it is in", async () => {
    useMeetScript();
    const script = join(dir, "meeting", "localhost.js");
    writeFileSync(script, `${readFileSync(script, "utf8")}\naddEventListener("load", () => (fake.host = true));`);
    const channel = await open();
    expect(await channel.call("join", { url: meet.url })).toMatchObject({ state: "waiting" });
    await inPage(channel, "fake.admit()");
    await until(() => happened.find((each) => each.text === "You are in the call." && each.mentionsMe));
  });

  test.skipIf(process.platform === "win32")("a call that begins as the last one ends waits until the old Chrome has let go of the profile", async () => {
    const profile = join(dir, "profile");
    mkdirSync(profile);
    const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"]);
    let ended = false;
    old.once("exit", () => (ended = true));
    symlinkSync(`${hostname()}-${old.pid}`, join(profile, "SingletonLock"));
    const { browser } = await startChrome({ profile, env: { ...process.env, ...screen!.env }, flags: [] });
    const waited = ended;
    await browser.quit();
    expect(waited).toBe(true);
  });

  test("Chrome asks a person which screen to show: the bot is told what they have to press, and can take the question back", async () => {
    useMeetScript();
    moreFlags.push("--auto-select-desktop-capture-source=no such screen");
    const channel = await open();
    await join_(channel).finally(() => (moreFlags.length = 0));
    const asks = () => inPage(channel, "potsSeat.asksFor() > 0");
    expect(await channel.call("present", { screen: true })).toMatchObject({ done: false, why: expect.stringContaining("chooses the screen in its window and presses Share") });
    expect(await asks()).toBe(true);
    expect(await channel.call("present", { stop: true })).toMatchObject({ done: true });
    expect([await asks(), await inPage(channel, "fake.failed")]).toEqual([false, "NotAllowedError: Permission denied"]);
    await channel.call("present", { screen: true });
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title>");
    expect(await channel.call("present", { file: shown })).toMatchObject({ done: true, title: "The plan" });
    expect(happened.filter((each) => each.text?.startsWith("Nothing of yours came on show"))).toEqual([]);
  });

  test("what came on show only after someone had answered Chrome is told to the bot", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, "potsSetup.askedLong = -1");
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title>");
    await channel.call("present", { file: shown });
    await until(() => happened.find((each) => each.mentionsMe && each.text === "What you present is on show in the call now."));
  });

  test("a voice that makes no sound for the words: the bot is told that nobody heard them", async () => {
    useMeetScript();
    const channel = await open({ voice: TONE.replace("8000*Math.sin(i/4)", "0") });
    const { place } = await join_(channel);
    await channel.send(place, "今天是星期四。", "s1");
    expect(await until(() => happened.find((each) => each.text?.startsWith("Nobody heard these words of yours")))).toMatchObject({ mentionsMe: true, text: expect.stringContaining("今天是星期四。") });
  });

  const voiceThatReads = (letters: RegExp, noise: "a short noise" | "no sound") => {
    const file = join(dir, "voice.mjs");
    writeFileSync(
      file,
      `import { appendFileSync, readFileSync } from "node:fs";
const words = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(join(dir, "asked.txt"))}, words + "\\n");
const bytes = 1_600 * (${noise === "no sound" ? 0 : 1} + (words.match(${letters}) ?? []).length);
const wav = Buffer.alloc(44 + bytes);
wav.write("RIFF", 0); wav.writeUInt32LE(36 + bytes, 4); wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8_000, 24); wav.writeUInt32LE(16_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write("data", 36); wav.writeUInt32LE(bytes, 40);
for (let at = 0; at < bytes / 2; at++) wav.writeInt16LE(8_000 * Math.sin(at / 4), 44 + 2 * at);
process.stdout.write(wav);`,
    );
    return `node "${file}"`;
  };
  const asked = () => readFileSync(join(dir, "asked.txt"), "utf8").trim().split("\n");

  test("a voice that makes only a short noise of the words: the bot is told that nobody heard them", async () => {
    useMeetScript();
    const channel = await open({ voice: voiceThatReads(/[a-z]/gi, "a short noise") });
    const { place } = await join_(channel);
    await channel.send(place, "The plan is ready for Friday. 今天是星期四，明天我们开始。", "s1");
    expect(await until(() => happened.find((each) => each.text?.startsWith("Nobody heard these words of yours")))).toMatchObject({ mentionsMe: true, text: expect.stringMatching(/"今天是星期四，明天我们开始。"$/) });
  });

  test("a voice that leaves out a part of one sentence and all of another: the rest is said, and the bot is told of both", async () => {
    useMeetScript();
    const channel = await open({ voice: voiceThatReads(/[a-z]/gi, "no sound") });
    const { place } = await join_(channel);
    await channel.send(place, "我把 pull request 合并了，Slack 里发你链接。今天是星期四，我们下午三点开会。See you all tomorrow morning.", "s1");
    const nobodyHeard = await until(() => {
      const told = happened.filter((each) => each.mentionsMe && each.text?.startsWith("Nobody heard these words of yours"));
      return told.length === 2 && told;
    });
    expect(nobodyHeard.map((each) => each.text!.slice(each.text!.indexOf('"')))).toEqual(['"今天是星期四，我们下午三点开会。"', '"我把 合并了 里发你链接"']);
    await until(() => inPage(channel, "potsSeat.log.some((x) => x.e === 'said')"));
    expect(happened.filter((each) => each.kind === "edit")).toEqual([]);
  });

  test("a voice that reads all of it is tried once for each script, and the bot is told nothing", async () => {
    useMeetScript();
    const channel = await open({ voice: voiceThatReads(/\p{L}/gu, "no sound") });
    const { place } = await join_(channel);
    const sentence = "我把 PR 合并了。";
    await channel.send(place, sentence, "s1");
    await channel.send(place, sentence, "s2");
    await until(async () => ((await inPage(channel, "potsSeat.log.filter((x) => x.e === 'said').length")) as number) === 2);
    expect(asked().map((words) => words === sentence)).toEqual([true, false, false, true]);
    expect(happened.filter((each) => each.kind === "system" && each.mentionsMe)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("Pots stops while it speaks: a stop after that leaves in the log what was heard, and what never had a sound is not said", async () => {
    useMeetScript();
    const before = await open({ voice: `read line; case "$line" in *slow*) sleep 60;; esac; ${TONE.replace("n=8000", "n=64000")}` });
    const { place } = await join_(before);
    const speaks = await before.send(place, "We planned to charge seven thousand dollars.", "s1");
    const slow = await before.send(place, "This slow one comes later.", "s2");
    await until(() => inPage(before, "potsSeat.speaking()"));
    await sleep(3_000);
    await before.stop();
    channels = [];
    const after = await open();
    expect(await after.call("stop", {})).toEqual({ stopped: true });
    const edit = (message: string) => happened.find((each) => each.kind === "edit" && each.message === message)?.text;
    expect(await until(() => edit(speaks.message))).toMatch(/^We planned.* … \(stopped here\)$/);
    expect(edit(slow.message)).toBe("(not said) This slow one comes later.");
  });

  test.skipIf(process.platform === "win32")("nothing of one call reaches the next: not what still waits to be said or typed, and not its picture", async () => {
    useMeetScript();
    const ready = join(dir, "ready");
    const channel = await open({ voice: `while [ ! -f '${ready}' ]; do sleep 0.05; done; ${TONE}` });
    const first = await join_(channel, "aaa-aaaa-aaa");
    await inPage(channel, "fake.shows('A slide for the first call')");
    const picture = await channel.live!.scene(first.place);
    const spoken = await channel.send(first.place, "This offer is only for you.", "s1");
    const leaving = channel.call("leave", {});
    await sleep(500);
    await channel.call("stop", {});
    await leaving;
    const { place } = await join_(channel, "bbb-bbbb-bbb");
    const next = await channel.live!.scene(place);
    writeFileSync(ready, "");
    const bytes = (scene: typeof next) => Buffer.from(channel.live!.picture(scene!.picture!) ?? readFileSync(scene!.picture!));
    expect(bytes(next).equals(bytes(picture))).toBe(false);
    await sleep(2_500);
    expect(await inPage(channel, "potsSeat.log.filter((x) => x.e === 'saying').length")).toBe(0);
    expect(happened.find((each) => each.kind === "edit" && each.message === spoken.message)?.text).toBe("(not said) This offer is only for you.");
    expect(await inPage(channel, "fake.chat().filter((text) => text.includes('offer')).length")).toBe(0);
  });

  test("what the bot still says is said before it leaves, and who speaks into it keeps it in the call", async () => {
    useMeetScript();
    const channel = await open({ voice: TONE.replace("n=8000", "n=24000") });
    const { place } = await join_(channel);
    const bye = await channel.send(place, "That is all for today. Goodbye.", "s1");
    const began = Date.now();
    expect(await channel.call("leave", {})).toEqual({ left: true });
    expect(Date.now() - began).toBeGreaterThan(2_500);
    expect(happened.filter((each) => each.message === bye.message && each.kind === "edit")).toEqual([]);

    const next = await join_(channel, "bbb-bbbb-bbb");
    await channel.send(next.place, "That is all for today. Goodbye.", "s2");
    await until(() => inPage(channel, "potsSeat.speaking()"));
    const leaving = channel.call("leave", {});
    await inPage(channel, "fake.voice(1_500), 1");
    expect(await leaving).toMatchObject({ left: false, why: expect.stringContaining("someone spoke into") });
    expect(await inPage(channel, "potsSeat.now().state")).toBe("in");
  });

  test.skipIf(process.platform !== "linux")("a page or a file takes the place of the whole screen", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title><h1>Twenty thousand</h1>");
    const surface = () => inPage(channel, "fake.shared.getVideoTracks().map((track) => track.readyState + ' ' + track.getSettings().displaySurface).join()");
    await channel.call("present", { file: shown });
    expect(await surface()).toBe("live browser");
    await channel.call("present", { screen: true });
    expect(await surface()).toBe("live monitor");
    await inPage(channel, "fake.before = fake.shared, fake.shared.getVideoTracks()[0].addEventListener('ended', () => (fake.ended = true)), 1");
    expect(await channel.call("present", { file: shown })).toMatchObject({ done: true, title: "The plan" });
    expect(await surface()).toBe("live browser");
    expect(await inPage(channel, "fake.before.getVideoTracks()[0].readyState + ' ' + fake.ended")).toBe("ended true");
  });

  test("it lets in the person who was named, and nobody when that is not clear", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, `for (const name of ["Anna", "Ann", "Bo Chan", "Bo Lee"]) fake.waits(name)`);
    const admitted = () => inPage(channel, "fake.admitted.join()");
    expect(await channel.call("admit", { name: "Ann" })).toMatchObject({ done: true, admitted: "Ann" });
    expect(await admitted()).toBe("Ann");
    for (const name of ["Ann", "Bo"]) await expect(channel.call("admit", { name })).rejects.toThrow(/say which one.*Anna.*Bo Chan.*Bo Lee/);
    expect(await channel.call("admit", { name: "chan" })).toMatchObject({ admitted: "Bo Chan" });
    expect(await admitted()).toBe("Ann,Bo Chan");
  });

  test("words of the waiting room that someone types do not put it out of the call", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await channel.send(`${place}/chat`, "Hello.", "s1");
    await inPage(channel, "fake.types('Ann Lee', 'Sam is asking to join, can you let him in?')");
    await until(() => said("(typed in the chat) Sam is asking to join, can you let him in?"));
    await sleep(1_000);
    expect(channel.checkText!(place, "yes")).toBeUndefined();
  });

  test("Pots stays away for five minutes: the page leaves and records no more, and its Chrome ends when Pots is back", async () => {
    useMeetScript();
    const before = await open();
    const { place } = await join_(before);
    await until(async () => (await before.live!.scene(place))!.recordings.length);
    await before.stop();
    channels = [];
    const { port, target } = JSON.parse(readFileSync(join(dir, "meeting", "call.json"), "utf8")) as { port: number; target: string };
    const browser = await Browser.connect(port);
    const tab = await browser.attach(target);
    await tab.run("potsSeat.heardFrom = Date.now() - 301_000");
    await until(() => tab.run<boolean>("potsSeat.now().state === 'out'"));
    await sleep(500);
    const pieces = await tab.run<number>("potsSeat.sound.length");
    await sleep(2_500);
    expect(await tab.run("potsSeat.sound.length")).toBe(pieces);
    let ended = false;
    browser.onClose = () => (ended = true);
    const after = await open();
    await until(() => ended);
    expect(happened.filter((each) => each.mentionsMe).map((each) => each.text)).toEqual(["Pots was away for 5 minutes, so you left the call. join goes back in."]);
    expect(await after.live!.scene(place)).toMatchObject({ inside: false });
  });

  const chat = (channel: ChannelAdapter) => inPage(channel, "fake.chat()") as Promise<string[]>;

  test("it records while it is in, types nothing by itself, and says who comes and goes and what Meet announces, as any event", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await until(async () => (await channel.live!.scene(place))!.recordings.length === 2, 40_000);
    await inPage(channel, "fake.comes(3, 'Bo Chan')");
    await until(() => happened.find((each) => each.kind === "join" && each.person?.name === "Bo Chan"));
    await inPage(channel, "fake.announces('Bo Chan started presenting')");
    await until(() => happened.find((each) => each.text === "Bo Chan started presenting"));
    await inPage(channel, "document.querySelector('[data-participant-id$=\"/3\"]').remove(), document.getElementById('people').textContent = '2'");
    const left = await until(() => happened.find((each) => each.kind === "leave"));
    const outside = happened.filter((each) => ["join", "leave"].includes(each.kind) || each.text === "Bo Chan started presenting");
    expect(left).toMatchObject({ person: { name: "Bo Chan" } });
    expect(outside.filter((each) => each.past || each.mentionsMe)).toEqual([]);
    expect(await chat(channel)).toEqual([]);
    await inPage(channel, "potsSeat.takeSound = () => { throw new Error('the tape is broken'); }, 1");
    expect(await until(() => happened.find((each) => each.text?.startsWith("The sound of the call is no longer recorded")))).toMatchObject({ mentionsMe: true, text: expect.stringContaining("the tape is broken") });
    expect((await channel.live!.scene(place))!.recordings).toMatchObject([{ of: "sound", until: expect.any(Number) }, { of: "picture" }]);
    expect(await channel.call("record", { on: false })).toEqual({ records: false });
    expect((await channel.live!.scene(place))!.recordings).toEqual([]);
    await channel.call("leave", {});
    expect(await join_(channel)).toMatchObject({ place, records: false });
    await channel.call("leave", {});
    expect(await channel.call("join", { url: new URL("abc-defg-hij", meet.url).href, record: true })).toMatchObject({ place, records: true });
  });

  test("a recording that could not start is not said to run: record says why, then starts it", async () => {
    useMeetScript();
    mkdirSync(join(dir, "files", "tmp"), { recursive: true });
    const inTheWay = join(dir, "files", "tmp", "calls");
    writeFileSync(inTheWay, "");
    const channel = await open();
    const { place } = await join_(channel);
    await until(() => happened.find((each) => each.text?.startsWith("The sound and picture of the call are no longer recorded")));
    await expect(channel.call("record", { on: true })).rejects.toThrow(/EEXIST|ENOTDIR|ENOENT/);
    rmSync(inTheWay);
    expect(await channel.call("record", { on: true })).toEqual({ records: true });
    await until(async () => (await channel.live!.scene(place))!.recordings.find((each) => each.of === "sound" && existsSync(each.path)));
  });

  test("nobody lets it in: the bot gets the words of the page", async () => {
    useMeetScript();
    const script = join(dir, "meeting", "localhost.js");
    writeFileSync(script, `${readFileSync(script, "utf8")}\naddEventListener("load", () => (fake.host = true));`);
    const channel = await open();
    expect(await channel.call("join", { url: new URL("abc-defg-hij", meet.url).href })).toMatchObject({ state: "waiting" });
    await inPage(channel, "document.getElementById('lobby').textContent = 'No one responded to your request to join the call', 1");
    expect(await until(() => happened.find((each) => each.text?.includes("No one responded")))).toMatchObject({ mentionsMe: true, text: 'You are not in the call. Its page says: "No one responded to your request to join the call" join tries again.' });
  });

  test("just after it came in the chat takes nothing yet, and someone else writes: what the bot types goes out all the same", async () => {
    useMeetScript();
    const script = join(dir, "meeting", "localhost.js");
    writeFileSync(script, `${readFileSync(script, "utf8")}\naddEventListener("load", () => (fake.deafChat = true));`);
    const channel = await open();
    const { place } = await join_(channel);
    let sent = false;
    const sending = channel.send(`${place}/chat`, "Hello, I am Nova.", "s1").then(() => (sent = true));
    await until(() => inPage(channel, "document.querySelector('textarea').value.length > 0"));
    await inPage(channel, "fake.types('Ann Lee', 'the plan is here')");
    await sleep(2_000);
    expect(sent).toBe(false);
    await inPage(channel, "fake.deafChat = false");
    await sending;
    expect(await chat(channel)).toEqual(["the plan is here", "Hello, I am Nova."]);
    await expect(channel.send(`${place}/chat`, "word ".repeat(900), "s2")).rejects.toThrow(/at most 4000 characters/);
    await inPage(channel, "fake.chatOff()");
    await expect(channel.send(`${place}/chat`, "the notes", "s3")).rejects.toThrow(/no chat that takes a message.*Chat isn't available/);
  });

  test("what it wants to say waits as long as nobody pauses, the bot is told, and speak says it without a pause", async () => {
    useMeetScript();
    const channel = await open({ voice: TONE.replace("n=8000", "n=32000") });
    const { place } = await join_(channel);
    await inPage(channel, "fake.voice(10_000), 1");
    await sleep(500);
    await channel.send(place, "The total is wrong.", "s1");
    await channel.send(place, "It should be twenty thousand.", "s2");
    expect(await until(() => happened.find((each) => each.text?.startsWith("This still waits to be said")))).toMatchObject({ mentionsMe: true, text: expect.stringContaining("The total is wrong.") });
    expect(await channel.live!.scene(place)).toMatchObject({ waiting: ["The total is wrong.", "It should be twenty thousand."] });
    expect(await channel.call("speak", {})).toEqual({ done: true, now: ["The total is wrong.", "It should be twenty thousand."] });
    const saying = await until(async () => {
      const scene = await channel.live!.scene(place);
      return scene?.saying && scene.saying.soFar.length > 3 && scene;
    });
    expect(saying).toMatchObject({ saying: { text: "The total is wrong.", soFar: expect.stringMatching(/^The /) }, waiting: ["It should be twenty thousand."] });
    await until(async () => ((await inPage(channel, "potsSeat.log.filter((x) => x.e === 'said').length")) as number) === 2);
    expect(happened.filter((each) => each.kind === "edit" && each.fromMe)).toEqual([]);
    expect(await channel.call("speak", {})).toEqual({ done: false, why: "nothing of yours waits to be said" });
  });

  const isHeld = (channel: ChannelAdapter) => inPage(channel, "potsSeat.now().saying?.held === true");
  const wakeWith = async (channel: ChannelAdapter, place: string, words: Happening) => {
    const scene = await channel.live!.scene(place);
    await channel.working!.show(place);
    channel.live!.decided([words], true);
    return scene!;
  };

  test("it stops for a voice and not for a tone, goes on by itself when that was not for the bot, and when the bot is done with it otherwise", async () => {
    useMeetScript();
    const channel = await open({ voice: TONE.replace("n=8000", "n=16000") });
    const { place } = await join_(channel);
    const log = async () => (await inPage(channel, "potsSeat.log.filter((x) => ['saying', 'said', 'cut', 'unsaid'].includes(x.e)).map((x) => x.e)")) as string[];
    const held = () => isHeld(channel);
    const says = async (id: string) => {
      const before = (await log()).length;
      const sent = await channel.send(place, "The plan costs twenty thousand. We start with it on Friday.", id);
      await until(async () => (await log()).length > before);
      return sent;
    };
    const speaksInto = async (words: string) => {
      await inPage(channel, `fake.voice(1_200), fake.says(2, ${JSON.stringify(words)}), 1`);
      await until(held);
      return until(() => said(words));
    };
    await says("s1");
    await inPage(channel, "fake.tone(1_500), fake.held = 0, setInterval(() => { if (potsSeat.now().saying?.held) fake.held++; }, 20), 1");
    await sleep(1_700);
    expect(await inPage(channel, "fake.held")).toBe(0);
    await inPage(channel, "fake.voice(900), 1");
    await until(held);
    await until(async () => !(await held()));
    channel.live!.decided([await speaksInto("Ann, close the door")], false);
    await until(async () => (await log()).length === 2);
    expect(await log()).toEqual(["saying", "said"]);

    await says("s2");
    expect(await wakeWith(channel, place, await speaksInto("Nova, what was that?"))).toMatchObject({ saying: { held: true } });
    await sleep(3_000);
    expect(await held()).toBe(true);
    channel.live!.runEnded(place);
    await until(async () => (await log()).length === 4);
    expect((await log()).at(-1)).toBe("said");

    const third = await says("s3");
    const beside = await speaksInto("Ann, and the door?");
    await inPage(channel, "fake.types('Ann Lee', 'Nova, that is the wrong plan')");
    await wakeWith(channel, place, await until(() => said("(typed in the chat) Nova, that is the wrong plan")));
    channel.live!.decided([beside], false);
    await sleep(2_500);
    expect(await held()).toBe(true);
    await channel.send(place, "The design is ready.", "s4");
    await until(async () => (await log()).length === 8);
    expect((await log()).slice(4)).toEqual(["saying", "cut", "saying", "said"]);
    expect(happened.find((each) => each.kind === "edit" && each.message === third.message)?.text).toMatch(/^T.* … \(stopped here\)$/);
    expect(happened.filter((each) => each.mentionsMe)).toEqual([]);
  });

  test("words that its second ear could not take may be for the bot: what it says is held until that is judged", async () => {
    useMeetScript();
    const channel = await open({ voice: TONE.replace("n=8000", "n=48000"), transcribe: "exit 1" });
    const { place } = await join_(channel);
    await channel.send(place, "The plan costs twenty thousand.", "s1");
    await until(() => inPage(channel, "potsSeat.log.some((x) => x.e === 'saying')"));
    await inPage(channel, "fake.voice(1_500), fake.speaks(2, 1_500), 1");
    await until(() => isHeld(channel));
    const unheard = await until(() => happened.find((each) => each.text?.endsWith("the second ear failed)")));
    await sleep(11_000);
    expect(await isHeld(channel)).toBe(true);
    channel.live!.decided([unheard], false);
    await until(async () => !(await isHeld(channel)), 10_000);
  });

  test("it is known whether someone speaks on after their words", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const speaksOn = (words: { message?: string; at: number }) => channel.live!.speaksOn({ message: words.message!, person: "meet:@2", at: words.at });
    await inPage(channel, "fake.voice(1_000), fake.says(2, 'could you open the plan'), 1");
    const half = await until(() => said("could you open the plan"));
    expect(channel.live!.spokenAloud(half.message!)).toBe(true);
    expect(await speaksOn(half)).toBe(false);
    await inPage(channel, "fake.voice(1_500), fake.speaks(2, 1_500), 1");
    await until(() => speaksOn(half));
    expect(await speaksOn({ ...half, at: Date.now() })).toBe(true);
    await until(async () => !(await speaksOn(half)));
    await inPage(channel, "fake.comes(3, 'Bo Chan'), 1");
    await until(() => happened.find((each) => each.kind === "join"));
    await inPage(channel, "fake.voice(5_000), fake.speaks(2, 300), 1");
    await until(() => speaksOn(half));
    await inPage(channel, "fake.speaks(3, 5_000), 1");
    await sleep(3_000);
    expect(await speaksOn(half)).toBe(false);
    expect(await channel.live!.speaksOn({ message: half.message!, person: "meet:@3", at: Date.now() - 1_000 })).toBe(true);
    await inPage(channel, "fake.types('Ann Lee', 'here it is')");
    expect(channel.live!.spokenAloud((await until(() => said("(typed in the chat) here it is"))).message!)).toBe(false);
  });

  test("it steps back: people see it, the judge is told, a restart of Pots keeps it, and coming back ends it", async () => {
    useMeetScript();
    const before = await open();
    const { place } = await join_(before);
    const doing = (channel: ChannelAdapter) => inPage(channel, "potsSeat.now().doing");
    await inPage(before, "fake.says(2, 'the lamp is broken'), 1");
    await until(() => said("the lamp is broken"));
    await expect(before.call("stepBack", { names: "Bob" })).rejects.toThrow(/a list of what people call you/);
    expect(await before.call("stepBack", { names: ["诺娃", "Nova"] })).toEqual({ done: true, wakesAtOnce: ["Nova", "诺娃"] });
    expect(await doing(before)).toBe("stands back");
    const { since } = before.live!.stoodBack(place)!;
    await inPage(before, "fake.caption(fake.ids, 2, 'the lamp is broken turn it off'), 1");
    expect(await until(() => said("turn it off"))).toMatchObject({ kind: "message", place: { description: expect.stringMatching(/Nova has stepped back, because .* the words are for Nova again\.$/) } });
    await before.stop();
    channels = [];
    const after = await open();
    expect(after.live!.stoodBack(place)).toEqual({ since, names: ["Nova", "诺娃"] });
    expect(await after.live!.scene(place)).toMatchObject({ stoodBack: { since } });
    expect(await doing(after)).toBe("works");
    await after.working!.stop!(place);
    expect(await doing(after)).toBe("stands back");
    await after.live!.comesBack(place, since - 1);
    expect(await doing(after)).toBe("stands back");
    await after.live!.comesBack(place, since);
    expect(after.live!.stoodBack(place)).toBeUndefined();
    expect(await doing(after)).toBe("rests");
    expect((await after.live!.scene(place))!.stoodBack).toBeUndefined();
    await after.call("stepBack", {});
    await inPage(after, "document.getElementById('end').click()");
    await until(() => happened.find((each) => each.text?.startsWith("You are not in the call")));
    await sleep(500);
    expect((await join_(after)).place).toBe(place);
    expect(after.live!.stoodBack(place)).toMatchObject({ names: ["Nova"] });
    await until(async () => (await doing(after)) === "stands back");
  });

  test("while it stands back, what someone says after a pause is a message of its own, also when Meet's caption goes on, and a name that comes in two pieces is one", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    const grows = (text: string) => inPage(channel, `fake.speaks(2, 300), fake.caption(77, 2, ${JSON.stringify(text)}), 1`);
    const heard = () => happened.flatMap((each) => (each.message && !each.fromMe && ["message", "edit"].includes(each.kind) ? [[each.kind, each.text]] : []));
    await grows("the lamp is broken");
    await until(() => said("the lamp is broken"));
    await channel.call("stepBack", {});
    await grows("the lamp is broken turn it off");
    await until(() => said("turn it off"));
    await sleep(2_500);
    await grows("the lamp is broken turn it off well No");
    await until(() => said("well No"));
    await grows("the lamp is broken turn it off well Nova where were we");
    await until(() => said("well Nova where were we"));
    await channel.live!.comesBack(place, channel.live!.stoodBack(place)!.since);
    await sleep(2_500);
    await grows("the lamp is broken turn it off well Nova where were we with the plan");
    await until(() => said("well Nova where were we with the plan"));
    expect(heard()).toEqual([
      ["message", "the lamp is broken"],
      ["message", "turn it off"],
      ["message", "well No"],
      ["edit", "well Nova where were we"],
      ["edit", "well Nova where were we with the plan"],
    ]);
  });

  test("it is back when it says, types, reacts or presents something itself, and not by what it said before, only takes away or nobody hears", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await inPage(channel, "fake.says(2, 'the lamp is broken'), 1");
    const { message } = await until(() => said("the lamp is broken"));
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title><h1>Twenty thousand</h1>");
    const isBack = async () => channel.live!.stoodBack(place) === undefined && (await inPage(channel, "potsSeat.now().doing")) !== "stands back";
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const oneStep = [channel.send(place, "I leave you two alone.", "s1"), channel.call("stepBack", {})];
    clock.mockRestore();
    await Promise.all(oneStep);
    await until(() => inPage(channel, "potsSeat.log.some((x) => x.e === 'said')"));
    await channel.call("present", { stop: true });
    await channel.send(`${place}/chat`, "(a line of Pots)", "s2", { answering: message! });
    expect(await isBack()).toBe(false);
    const own = {
      types: () => channel.send(`${place}/chat`, "Here is the plan.", "s3"),
      reacts: () => channel.react(message!, "👍", false),
      presents: () => channel.call("present", { file: shown }),
      says: () => channel.send(place, "The plan is ready.", "s4"),
    };
    for (const [name, act] of Object.entries(own)) {
      await channel.call("stepBack", {});
      expect(await isBack(), name).toBe(false);
      await act();
      await until(isBack);
    }
    const microphone = (now: string, then: string) => inPage(channel, `document.querySelector('[aria-label="Turn ${now} microphone"]').setAttribute("aria-label", "Turn ${then} microphone"), 1`);
    await channel.call("stepBack", {});
    await microphone("off", "on");
    const unheard = await channel.send(place, "Is anybody there?", "s5");
    await until(() => happened.find((each) => each.kind === "edit" && each.message === unheard.message));
    expect(await isBack()).toBe(false);
  });

  test("what the script does not know of the page goes to the bot as it is there, with its buttons", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const window_ = (text: string, ...buttons: string[]) =>
      inPage(channel, `(() => { const box = document.createElement("div"); box.setAttribute("role", "dialog"); box.style.cssText = "position:fixed;top:300px;left:300px"; box.innerHTML = ${JSON.stringify(`<p>${text}</p>${buttons.map((each) => `<button onclick="fake.pressed = '${each}'; this.parentElement.remove()">${each}</button>`).join("")}`)}; document.body.append(box); return 1; })()`);
    await window_("Ann Lee is asking you to unmute your microphone", "Unmute", "Not now");
    expect(await until(() => happened.find((each) => each.text?.includes("asking you to unmute")))).toMatchObject({
      mentionsMe: true,
      text: 'A window on the page of the call, which only you see: "Ann Lee is asking you to unmute your microphone (its buttons: Unmute, Not now)" press takes one of its buttons; leave ends the call for you.',
    });
    expect(await inPage(channel, "fake.pressed ?? 'nothing'")).toBe("nothing");
    expect(await channel.call("press", { button: "Not now" })).toMatchObject({ done: true });
    await inPage(channel, `(() => { const box = document.createElement("div"); box.id = "settings"; box.setAttribute("role", "dialog"); box.innerHTML = 'Settings <span role="combobox" aria-label="Meeting language">Chinese</span><button aria-label="Close dialog" onclick="this.parentElement.remove()">x</button>'; document.body.append(box); return 1; })()`);
    await until(() => inPage(channel, "!document.getElementById('settings')"));
    await inPage(channel, `(() => { const box = document.createElement("div"); box.setAttribute("role", "dialog"); box.innerHTML = 'Settings Microphone <span role="combobox" aria-label="Meeting language" hidden>Chinese</span><button>Studio sound</button><button>Close dialog</button>'; document.body.append(box); setTimeout(() => box.remove(), 2_500); return 1; })()`);
    await sleep(2_600);
    await window_("This call is being recorded", "Leave", "Join now");
    expect(await until(() => happened.find((each) => each.text?.startsWith("This call is being recorded")))).toMatchObject({ kind: "system", text: 'This call is being recorded (its buttons: Leave, Join now) "Join now" was pressed' });
    expect(await inPage(channel, "fake.pressed")).toBe("Join now");
    expect(happened.filter((each) => each.text?.includes("Settings"))).toEqual([]);
    await inPage(channel, `document.getElementById("live").innerHTML = "Bo Chan wants to join this call <button>Admit</button>", 1`);
    await until(() => happened.find((each) => each.text === "Bo Chan wants to join this call (its buttons: Admit)"));

    const page = join(dir, "page.html");
    writeFileSync(page, "<title>Our launch</title><iframe width=400 height=250 srcdoc='<video></video>'></iframe>");
    expect(await channel.call("present", { file: page })).toMatchObject({ video: expect.stringContaining("none on the page itself") });
    await inPage(channel, `(() => { fake.comes(9, "Nova (AI)"); document.querySelector('[data-participant-id$="/9"]').insertAdjacentHTML("afterbegin", "<i>open_in_full</i>"); return 1; })()`);
    await sleep(700);
    await inPage(channel, "fake.says(9, 'our price goes up in May'), 1");
    expect(await until(() => said("our price goes up in May"))).toMatchObject({ person: { name: "What you present" } });
    expect(await channel.translate({ e: "deaf", at: 1, place: { address: "meet:#x" }, secondEar: true })).toMatchObject([{ text: expect.stringContaining("Your second ear hears only a part of it") }]);
  });

  test("a page that starts its sound by itself is silent in the call, until the bot plays it", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const page = join(dir, "page.html");
    writeFileSync(page, `<title>News</title><script>const c = new AudioContext(), o = c.createOscillator(); o.connect(c.destination); o.start(); window.c = c;</script><audio autoplay loop src="data:audio/wav;base64,${tone().toString("base64")}"></audio>`);
    const plays = async () => ((await channel.call("Runtime.evaluate", { tab: "shared", expression: "[!document.querySelector('audio').paused, c.state]", returnByValue: true })) as { result: { value: unknown } }).result.value;
    expect(await channel.call("present", { file: page })).toMatchObject({ video: { plays: false } });
    expect(await plays()).toEqual([false, "suspended"]);
    expect(await channel.call("present", { file: page, play: 0 })).toMatchObject({ video: { plays: true } });
  });

  test("a video plays when the bot says so and from where, a page is shown as it is, and a long page says what is cut", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    writeFileSync(join(dir, "sound.wav"), tone());
    const page = join(dir, "page.html");
    writeFileSync(page, `<title>An article</title><p>${"word ".repeat(1_000)}</p><audio src="sound.wav"></audio>`);
    const plays = async () => ((await channel.call("Runtime.evaluate", { tab: "shared", expression: "(() => { const v = document.querySelector('video,audio'); return [v.paused, Math.floor(v.currentTime)]; })()", returnByValue: true })) as { result: { value: unknown } }).result.value;
    const answer = (await channel.call("present", { file: page })) as { text: string };
    expect(answer).toMatchObject({ done: true, video: { seconds: 10, plays: false }, textCut: expect.stringMatching(/first 4000 of \d+ characters/) });
    expect(answer.text).toHaveLength(4_000);
    expect(await plays()).toEqual([true, 0]);
    expect(await channel.call("present", { file: page, play: 5 })).toMatchObject({ video: { seconds: 10, plays: true } });
    expect(await plays()).toEqual([false, 5]);
    expect(await channel.call("present", { file: join(dir, "sound.wav") })).toMatchObject({ video: { seconds: 10, plays: false } });
    writeFileSync(page, "<title>No video</title>");
    expect(await channel.call("present", { file: page, play: true })).toMatchObject({ video: "there is none on this page" });
  });

  test.skipIf(process.platform !== "linux")("while the whole screen is on show, the people of the call stay on the page that the bot sees", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await channel.call("present", { screen: true });
    await until(() => inPage(channel, "!!fake.shared"));
    await sleep(1_000);
    expect(await inPage(channel, "document.querySelectorAll('[data-participant-id]').length")).toBe(2);
  });

  test("Chrome is slow to take the page that the bot shows: nobody is asked to choose, and it comes on show", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, "(() => { const real = potsSeat.asksFor; potsSeat.asksFor = () => real() && real() + 5_000; return 1; })()");
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title>");
    expect(await channel.call("present", { file: shown })).toMatchObject({ done: true, title: "The plan" });
  });

  test("a tab that someone opened lies in front of the call: the bot shows its page all the same", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title>");
    expect(await channel.call("present", { file: shown })).toMatchObject({ done: true, title: "The plan" });
    expect(await inPage(channel, "potsSeat.log.some((line) => line.e === 'behind')")).toBe(false);
    await channel.call("present", { stop: true });
    // Chrome refuses this on a Mac alone, and there it does so by itself: https://github.com/chromium/chromium/blob/159.0.8154.112/chrome/browser/media/webrtc/display_media_access_handler.cc#L223-L244
    if (process.platform !== "darwin") await inPage(channel, `(() => { const set = CaptureController.prototype.setFocusBehavior; CaptureController.prototype.setFocusBehavior = function (...given) { if (document.visibilityState === "hidden") throw new DOMException("Invalid state", "InvalidStateError"); return set.apply(this, given); }; return 1; })()`);
    await channel.call("record", { on: false });
    await channel.call("Emulation.setFocusEmulationEnabled", { enabled: false });
    await channel.call("Target.createTarget", { url: new URL("clicked", meet.url).href });
    await until(() => inPage(channel, "document.visibilityState === 'hidden'"));
    expect(await channel.call("present", { file: shown })).toMatchObject({ done: true, title: "The plan" });
    expect(await inPage(channel, "document.visibilityState")).toBe("visible");
  });

  test("someone closes the tab of the call while it presents: its Chrome ends, and join goes back in", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    const shown = join(dir, "page.html");
    writeFileSync(shown, "<title>The plan</title>");
    await channel.call("present", { file: shown });
    const { target } = JSON.parse(readFileSync(join(dir, "meeting", "call.json"), "utf8")) as { target: string };
    await channel.call("Target.closeTarget", { targetId: target }).catch(() => {});
    await until(() => happened.find((each) => each.mentionsMe && each.text?.startsWith("The call's Chrome closed")));
    expect(await join_(channel)).toMatchObject({ state: "in" });
  });

  test.skipIf(process.platform === "win32")("a voice that fails in the middle: people heard the beginning, and the bot is told up to where", async () => {
    useMeetScript();
    const channel = await open({ voice: `read line; case "$line" in *Friday*) exit 1;; esac; ${TONE}` });
    const { place } = await join_(channel);
    const { message } = await channel.send(place, "The plan costs twenty thousand. We start with it on Friday.", "s1");
    await until(() => happened.find((each) => each.mentionsMe && each.text?.startsWith('You were cut short after "The plan costs twenty thousand.": exit code 1')));
    expect(happened.filter((each) => each.kind === "edit" && each.message === message).map((each) => each.text)).toEqual(["The plan costs twenty thousand. … (stopped here)"]);
  });

  test("when someone wants no recording, the bot still sees and hears the call, and nothing more of it is kept", async () => {
    useMeetScript();
    const channel = await open({ transcribe: "echo checked" });
    const { place } = await join_(channel);
    await until(async () => (await channel.live!.scene(place))!.recordings.length === 2, 40_000);
    await channel.call("record", { on: false });
    const before = kept();
    await inPage(channel, "fake.shows('Something private'), fake.voice(2_000), fake.says(2, 'Nova what do you think of this private slide'), 1");
    await until(() => happened.find((each) => each.text?.endsWith("Second ear: checked")), 30_000);
    const scene = await channel.live!.scene(place);
    expect(scene).toMatchObject({ inside: true, recordings: [], picture: expect.stringMatching(/^now-[\d-]+\.jpg$/) });
    expect(channel.live!.picture(scene!.picture!)!.length).toBeGreaterThan(1_000);
    expect(await channel.call("look", {})).toMatchObject({ note: expect.stringContaining("no picture of this call is kept now") });
    await channel.call("leave", {});
    expect(kept()).toEqual(before);
    expect(channel.live!.picture(scene!.picture!)).toBeUndefined();
  });

  test("what the second ear still works on when the bot leaves reaches the bot", async () => {
    useMeetScript();
    const channel = await open({ transcribe: `node -e "process.stdin.resume().on('end',()=>setTimeout(()=>console.log('and close the recorder'),2500))"` });
    await join_(channel);
    await inPage(channel, "fake.voice(1_500), fake.says(2, 'leave the call'), 1");
    await until(() => said("Captions: leave the call\nSecond ear: (has not finished)"));
    await channel.call("leave", {});
    expect(said("Captions: leave the call\nSecond ear: and close the recorder")).toBeDefined();
  });

  test("Meet asks whether someone is still there: the bot is asked, and nobody answers for it", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, "fake.asksToStay()");
    const asked = await until(() => happened.find((each) => each.text?.includes("Are you still there?")));
    expect(asked).toMatchObject({ kind: "system", mentionsMe: true });
    expect(asked.text).toContain("Stay in the call");
    await sleep(2_500);
    expect(await inPage(channel, "fake.stayed ?? false")).toBe(false);
    expect(happened.filter((each) => each.text?.includes("Are you still there?"))).toHaveLength(1);
    expect(await channel.call("press", { button: "Stay in the call" })).toMatchObject({ done: true });
    expect(await inPage(channel, "fake.stayed")).toBe(true);
  });

  test("a call where nobody says anything for long tells the bot so", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, "potsSetup.quiet = 3000");
    await until(() => happened.find((each) => /^Nobody has said or typed anything in the call for \d+ minutes/.test(each.text ?? "")));
  });

  test("each wake has a picture of the call as it is then, also when only a small number in it changed", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    const bytes: Buffer[] = [];
    for (const total of ["21,000", "20,000"]) {
      await inPage(channel, `fake.shows('<span style="font-size:12px">Total: ${total}</span>')`);
      await sleep(3_100);
      bytes.push(readFileSync((await channel.live!.scene(place))!.picture!));
    }
    expect(bytes[0]!.equals(bytes[1]!)).toBe(false);
  });

  test("a wake shows a large window 1280 wide, and look as large as it is", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await channel.call("Emulation.setDeviceMetricsOverride", { width: 1_280, height: 720, deviceScaleFactor: 2, mobile: false });
    const looked = (await channel.call("look", {})) as { picture: string };
    expect(imageSize(readFileSync(looked.picture))).toEqual({ width: 2_560, height: 1_440 });
    expect(imageSize(readFileSync((await channel.live!.scene(place))!.picture!))).toEqual({ width: 1_280, height: 720 });
  });

  test("its picture is the bot's to move or to draw, until it is done with its work; a drawing that fails gives the usual one back", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await inPage(channel, "navigator.mediaDevices.getUserMedia({ video: true }).then(() => 1)");
    await channel.working!.show(`${place}/x`, new AbortController().signal);
    expect(await inPage(channel, "potsSeat.now().doing")).toBe("works");
    await expect(inPage(channel, "potsSeat.acts('dance')").then((value) => (value === undefined ? Promise.reject(new Error("it threw")) : value))).rejects.toThrow();
    await inPage(channel, "potsSeat.acts((t, g) => { window.drew = t; g.fillStyle = '#f00'; g.fillRect(0, 0, 1280, 720); }), 1");
    await until(() => inPage(channel, "window.drew > 0.2"));
    await channel.working!.stop!(place);
    await inPage(channel, "window.drew = -1, 1");
    await sleep(500);
    expect(await inPage(channel, "[window.drew, potsSeat.now().doing]")).toEqual([-1, "rests"]);
    await channel.working!.show(`${place}/x`, new AbortController().signal);
    await inPage(channel, "potsSeat.acts((t) => { window.drew = t; }, 2), 1");
    await channel.working!.stop!(place);
    await until(() => inPage(channel, "window.drew > 1.8"));
    await sleep(500);
    const drew = (await inPage(channel, "window.drew")) as number;
    expect(drew).toBeLessThan(2);
    await inPage(channel, "potsSeat.acts((t) => { window.drew = t; }, 60), 1");
    await until(() => inPage(channel, "window.drew < 1"));
    await channel.working!.show(`${place}/x`, new AbortController().signal);
    await inPage(channel, "potsSeat.acts('nod'), window.drew = -1, 1");
    await sleep(500);
    expect(await inPage(channel, "[window.drew, potsSeat.now().doing]")).toEqual([-1, "works"]);
    await channel.working!.stop!(place);
    await until(() => inPage(channel, "window.drew > 0.5"));
    await inPage(channel, "potsSeat.acts(() => { throw new Error('no such colour'); }), 1");
    expect(await until(() => happened.find((each) => each.text?.startsWith("What you drew in your picture failed")))).toMatchObject({ mentionsMe: true, text: expect.stringContaining("no such colour") });
  });

  test("what is said while it works leaves its picture as it is, also while the page is slow", async () => {
    useMeetScript();
    const channel = await open();
    const { place } = await join_(channel);
    await inPage(channel, "navigator.mediaDevices.getUserMedia({ video: true }).then(() => 1)");
    const sign = channel.working!;
    const slowly = async (at: string, signal?: AbortSignal) => {
      await sign.show(at, signal);
      await sleep(500);
    };
    const working = new Working({ sign: () => ({ ...sign, show: slowly }), print: () => {} });
    working.start(place, `${place}/1`);
    await until(async () => (await inPage(channel, "potsSeat.now().doing")) === "works");
    await inPage(channel, "potsSeat.acts((t) => { window.drew = t; }), 1");
    working.start(place, `${place}/2`);
    await sleep(1_500);
    expect(await inPage(channel, "[window.drew > 1.2, potsSeat.now().doing]")).toEqual([true, "works"]);
    working.stop(place);
    await until(async () => (await inPage(channel, "potsSeat.now().doing")) === "rests");
  });

  test("its picture is Pots, or one of its own, with pots.sh small on it unless that is off", async () => {
    useMeetScript();
    const own = join(dir, "own.png");
    writeFileSync(own, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
    const at = async (more: Record<string, unknown>, x: number, y: number) => {
      const channel = await open(more);
      await join_(channel);
      const { result } = (await channel.call("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => { const v = document.createElement("video"); v.muted = true; v.srcObject = await navigator.mediaDevices.getUserMedia({ video: true }); await v.play(); await new Promise((r) => setTimeout(r, 1500)); const c = new OffscreenCanvas(v.videoWidth, v.videoHeight).getContext("2d"); c.drawImage(v, 0, 0); return [v.videoWidth, v.videoHeight, ...c.getImageData(${x}, ${y}, 1, 1).data]; })()`,
      })) as { result: { value: number[] } };
      await channel.call("leave", {});
      return result.value;
    };
    const blue = ([, , r, g, b]: number[]) => b! > 180 && b! > r! + 40 && b! > g! + 40;
    const pots = await at({}, 40, 40);
    expect(pots.slice(0, 2)).toEqual([1280, 720]);
    expect(blue(pots)).toBe(true);
    const [tabbed, plain] = [await at({ picture: own }, 780, 422), await at({ picture: own, showPots: false }, 780, 422)];
    expect(tabbed.slice(2, 5)).not.toEqual(plain.slice(2, 5));
    expect(happened.filter((each) => each.text?.startsWith("Your own picture"))).toEqual([]);
    writeFileSync(own, "no picture");
    expect(blue(await at({ picture: own }, 40, 40))).toBe(true);
    await until(() => happened.find((each) => each.text?.startsWith("Your own picture could not be shown in the call")));
  });

  test("what the log could not take is taken again, and nothing after it is lost", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    let times = 0;
    refuse = (raw) => (raw as { e: string }).e === "message" && times++ < 2;
    await inPage(channel, "fake.says(2, 'the plan is late'), 1");
    await until(() => said("the plan is late"));
  });

  test("speech that no words came for is an event as any other, with who and when", async () => {
    useMeetScript();
    const channel = await open();
    await join_(channel);
    await inPage(channel, "fake.voice(3_000), fake.speaks(2, 3_000), 1");
    expect(await until(() => happened.find((each) => each.text === "(someone spoke here, and Meet wrote no words for it)"), 30_000)).toMatchObject({ kind: "system", person: { name: "Ann Lee" } });
  });

  test.skipIf(process.platform !== "linux")("through the gateway: a sentence with a pause in it wakes the bot once, and when it has stepped back only a clear request or its name does", async () => {
    let judged = { related: 0, respond: 0 };
    const model: FakeModel = await startFakeModel(async (request) => {
      if (!isJudge(request)) return { text: "done" };
      await sleep(1_500);
      return { text: JSON.stringify(judged) };
    });
    const gateway = new TestGateway({ model });
    const call = async (method: string, params: object) => JSON.parse(await gateway.command("call", "meet", method, JSON.stringify(params))) as { result: { value: unknown }; wakesAtOnce: string[] };
    const run = async (expression: string) => (await call("Runtime.evaluate", { expression })).result.value;
    const decided = async (words: string) => {
      const rows = () => gateway.query("SELECT wake, text FROM gw_events WHERE place LIKE 'meet:%' AND text = ? AND wake IS NOT NULL", words) as { wake: string }[];
      await waitFor(() => rows().length > 0, { timeout: 30_000, what: words });
      return rows()[0]!.wake;
    };
    const wakes = () => [...new Set(agentRequests(model).flatMap(({ messages }) => messages.flatMap(({ role, content }) => (role === "user" && content.includes("(meet:#") ? [content] : []))))];
    try {
      const file = join(gateway.botDir, "bot.json");
      const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: object[] };
      writeFileSync(file, JSON.stringify({ ...definition, screen: screen!.env, channels: [...definition.channels, { id: "meet", type: "meeting" }] }));
      mkdirSync(join(gateway.botDir, "meeting"), { recursive: true });
      copyFileSync(new URL("meet.google.com.js", kit), join(gateway.botDir, "meeting", "localhost.js"));
      await gateway.start();
      await call("join", { url: meet.url });
      await until(() => run("!document.getElementById('captions').hidden"));
      await waitFor(() => gateway.query("SELECT 1 FROM gw_events WHERE kind = 'join' AND wake = 'judge_no'").length === 1, { what: "Ann in the call" });
      judged = { related: 1, respond: 0.4 };
      await run(`(async () => {
        await fake.voice(1_000);
        const id = await fake.says(2, "could you open the plan");
        while (!potsSeat.log.some((x) => x.e === "message")) await new Promise((r) => setTimeout(r, 10));
        await fake.voice(1_200);
        fake.speaks(2, 1_200);
        await new Promise((r) => setTimeout(r, 1_000));
        fake.caption(id, 2, "could you open the plan that we made");
      })(), 1`);
      expect(await decided("could you open the plan that we made")).toBe("relevant");
      expect(await decided("could you open the plan")).toBe("relevant");
      await until(() => wakes().length > 0);
      expect(wakes()).toEqual([expect.stringContaining("could you open the plan that we made")]);

      expect((await call("stepBack", { names: ["Nova"] })).wakesAtOnce).toContain("Nova");
      await run("fake.says(2, 'the lamp is too bright'), 1");
      expect(await decided("the lamp is too bright")).toBe("judge_no");
      await until(async () => (await run("potsSeat.now().doing")) === "stands back");
      await run("fake.says(2, 'what do you think Nova'), 1");
      expect(await decided("what do you think Nova")).toBe("mention");
      await until(() => wakes().length > 1);
      expect(wakes()[1]).toMatch(/^\[wake\] someone said your name in the call\. You had stepped back at .*; that is over now\n/);
      expect(wakes()[1]).toContain("the lamp is too bright");
      await until(async () => (await run("potsSeat.now().doing")) === "rests");
      await run("fake.says(2, 'and the other lamp'), 1");
      expect(await decided("and the other lamp")).toBe("relevant");

      await call("stepBack", {});
      judged = { related: 0.8, respond: 0.8 };
      await run("fake.says(2, 'please close the plan now'), 1");
      expect(await decided("please close the plan now")).toBe("relevant");
      await until(() => wakes().length > 3);
      expect(wakes()[3]).toMatch(/^\[wake\] no mention\. .* You have stepped back at .*; that ends when you say or show something in the call\n/);
      await until(async () => (await run("potsSeat.now().doing")) === "stands back");
      judged = { related: 0.4, respond: 0.4 };
      await run("fake.says(2, 'and turn the lamp off'), 1");
      expect(await decided("and turn the lamp off")).toBe("judge_no");
    } finally {
      await call("leave", {}).catch(() => {});
      await gateway.stop();
      await gateway.dispose();
      await model.close();
    }
  });

  test.skipIf(process.platform !== "linux")("through the gateway: a new channel and screen in one edit, how hard the bot thinks in the call and beside it, its picture that works until it and its child are done, and one of the call that only the model gets", async () => {
    const joins = { name: "call", arguments: { channel: "meet", method: "join", params: { url: meet.url } } };
    const model: FakeModel = await startFakeModel((request) => {
      if (isJudge(request)) return { text: '{"related": 1, "respond": 0.5}' };
      const last = request.messages.at(-1)!;
      if (isChild(request)) return last.role === "user" ? { call: { name: "bash", arguments: { command: "sleep 5" } } } : { text: "done" };
      if (last.role === "user" && last.content.includes("what is on this slide")) return { call: { name: "send", arguments: { to: `${/meet:#[^\s/]+\/[\d-]+/.exec(last.content)![0]}/chat`, text: "One moment." } } };
      if (last.role === "tool" && request.messages.at(-2)?.toolCalls?.includes("send")) return { call: { name: "bash", arguments: { command: "sleep 3" } } };
      if (last.role === "tool" && request.messages.at(-2)?.toolCalls?.includes("bash")) return { call: { name: "task", arguments: { action: "start", title: "slide", brief: "read the slide" } } };
      return request.messages.at(-1)?.role === "user" && lastUser(request).includes("come in") ? { call: joins } : { text: "done" };
    });
    const gateway = new TestGateway({ model, moreModels: true, env: { DISPLAY: undefined, WAYLAND_DISPLAY: undefined } });
    const call = async (method: string, params: object) => JSON.parse(await gateway.command("call", "meet", method, JSON.stringify(params))) as { result: { value: unknown } };
    const about = async (words: string) => {
      const request = () => agentRequests(model).find((each) => each.messages.at(-1)!.role === "user" && lastUser(each).includes(words));
      await waitFor(() => request() !== undefined, { timeout: 30_000, what: words });
      return request()!;
    };
    try {
      const file = join(gateway.botDir, "bot.json");
      const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: object[] };
      writeFileSync(file, JSON.stringify({ ...definition, model: "fake/helper", thinking: "high" }));
      mkdirSync(join(gateway.botDir, "meeting"), { recursive: true });
      copyFileSync(new URL("meet.google.com.js", kit), join(gateway.botDir, "meeting", "localhost.js"));
      await gateway.start();
      writeFileSync(file, JSON.stringify({ ...definition, model: "fake/helper", thinking: "high", screen: screen!.env, channels: [...definition.channels, { id: "meet", type: "meeting" }] }));
      await waitFor(() => gateway.output.some((line) => line.message === "definition applied"), { what: "the new channel" });
      gateway.say("dm-alice", "alice", "come in");
      await waitFor(() => gateway.query("SELECT 1 FROM gw_events WHERE text = 'You came into the call.'").length === 1, { timeout: 40_000, what: "the bot in the call" });

      await call("record", { on: false });
      await call("Runtime.evaluate", { expression: "fake.ended = [], potsSeat.runEnded = () => fake.ended.push(potsSeat.now().doing), fake.shows('Something private'), fake.says(2, 'what is on this slide'), 1" });
      const inCall = await about("what is on this slide");
      expect({ thinking: inCall.thinking, pictures: inCall.messages.at(-1)!.images }).toEqual({ thinking: "low", pictures: 1 });
      const doing = async () => (await call("Runtime.evaluate", { expression: "potsSeat.now().doing" })).result.value;
      await waitFor(async () => gateway.query("SELECT 1 FROM gw_messages WHERE text LIKE '%One moment.'").length === 1, { what: "what it typed" });
      await sleep(1_500);
      expect(await doing()).toBe("works");
      const ended = async () => (await call("Runtime.evaluate", { expression: "fake.ended.join()" })).result.value;
      await waitFor(async () => (await ended()) !== "", { what: "the end of its run" });
      expect(await ended()).toBe("works");
      await waitFor(async () => (await doing()) === "rests", { what: "the end of its child's work" });
      expect(lastUser(inCall)).toMatch(/The call right now: now-[\d-]+\.jpg \(no file/);
      expect(gateway.query("SELECT 1 FROM pi_entries WHERE record LIKE '%/9j/%'")).toEqual([]);

      gateway.say("dm-alice", "alice", "and the contract?");
      expect((await about("and the contract?")).thinking).toBe("high");

      writeFileSync(file, JSON.stringify({ ...definition, model: "fake/helper", thinking: "high" }));
      await waitFor(() => readFileSync(join(gateway.botDir, "meeting", "call.json"), "utf8") === "{}", { what: "the bot to leave the call with the channel" });
    } finally {
      await call("leave", {}).catch(() => {});
      await gateway.stop();
      await gateway.dispose();
      await model.close();
    }
  });
});
