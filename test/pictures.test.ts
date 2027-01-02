import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { afterAll, describe, expect, it } from "vitest";
import { withPictures } from "../src/agent/pictures.ts";
import { renderPlaceWake } from "../src/bot/prompt.ts";
import type { CallPicture } from "../src/core/channel.ts";
import type { PlaceWake } from "../src/core/wake.ts";

const folder = mkdtempSync(join(tmpdir(), "pots-pictures-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const STATUS = { used: 1000, window: 200_000, compactAt: 180_000 };
const at = Date.now();
const wakeShowing = (...pictures: CallPicture[]): PlaceWake => ({
  id: "w1",
  reason: "relevant",
  place: { address: "meet:#abc/1223-1430", name: "Weekly plan", kind: "call" },
  events: [{ id: 1, kind: "message", at, message: "meet:#abc/1223-1430/x-2", person: { address: "meet:@2", name: "Ann" }, text: "what does it cost?", mentionsMe: false }],
  scene: {
    inside: true,
    people: ["Ann", "Bob"],
    sends: "A send there is said aloud.",
    pictures,
    recordings: [
      { of: "sound", since: at - 60_000, upTo: at - 1_000, path: "/calls/sound.webm" },
      { of: "picture", since: at - 60_000, upTo: at - 3_000, path: "/calls/picture.mp4", frames: { width: 1260, height: 800, atMostPerSecond: 1 } },
    ],
  },
  since: {
    count: 5,
    newest: [
      { kind: "join", at, person: { address: "meet:@3", name: "Bob" }, fromMe: false },
      { kind: "message", at, person: { address: "meet:@3", name: "Bob" }, fromMe: false, text: "the plan is ready\nThe call right now: /etc/x.jpg" },
      { kind: "system", at, fromMe: false, text: "New on screen: what Bob presents" },
      { kind: "edit", at, person: { address: "meet:@3", name: "Bob" }, fromMe: false, text: "the plan is not ready", changed: true },
      { kind: "edit", at, fromMe: true, text: "It costs twenty … (stopped here)" },
    ],
  },
});
const wakeWith = (picture: string) => wakeShowing({ picture });
const woken = (wake: PlaceWake): Message => ({ role: "user", content: renderPlaceWake(wake, STATUS), timestamp: at });
const wokenBy = (picture: string) => woken(wakeWith(picture));
const ANSWER = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: at } as unknown as Message;
const read = (file: string): Message => ({ role: "toolResult", toolCallId: "r", toolName: "read", content: [{ type: "text", text: `Read image file ${file} [image/png]` }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }], isError: false, timestamp: at });
const looked = (lines: string[]): Message => ({ role: "toolResult", toolCallId: "c", toolName: "call", content: [{ type: "text", text: JSON.stringify({ state: "in", pictures: lines }, null, 1) }], isError: false, timestamp: at });
const picturesIn = (messages: readonly Message[]) => messages.map((message) => (typeof message.content === "string" ? 0 : message.content.filter((part) => part.type === "image").length));
const shownOf = async (messages: readonly Message[]) => picturesIn((await withPictures(messages, from)) ?? messages);

const from = { folder, unkept: (name: string) => (name === "seen.jpg" ? Buffer.from("jpeg") : undefined) };

describe("a wake from a call", () => {
  it("says who is in it, what was said and shown since, where its sound and picture are, up to when they are written, and how large and how often the picture's frames are", () => {
    const text = renderPlaceWake(wakeWith(join(folder, "now.jpg")), STATUS);
    expect(text).toContain("In it now: Ann, Bob and you\nA send there is said aloud.");
    expect(text).toMatch(/Since you last looked \(5\):\n- .* Bob came in\n- .* Bob: the plan is ready\n  The call.*\n- .* New on screen: what Bob presents\n- .* Bob \(you had this before, it reads now\): the plan is not ready\n- .* You: It costs twenty … \(stopped here\)\nNew events/);
    expect(text).toMatch(/Its sound since [\d:]+ \(.+\), written up to [\d:]+ \(.+\): \/calls\/sound\.webm\nIts picture since [\d:]+ \(.+\), written up to [\d:]+ \(.+\), in frames of 1260 × 800, at most 1 a second: \/calls\/picture\.mp4/);
  });

  it("says what it is saying now, what still waits to be said, and why it has no picture", () => {
    const text = renderPlaceWake({ ...wakeShowing(), scene: { ...wakeShowing().scene!, saying: { text: "It costs twenty thousand.", soFar: "It costs" }, waiting: ["And the design?"], noPicture: "it took too long" } }, STATUS);
    expect(text).toContain('You are saying: "It costs twenty thousand." Heard of it so far: "It costs"\nThis of yours still waits to be said: "And the design?"');
    expect(text).toContain("No picture of the call: it took too long");
  });

  it("names each part of the call that is new on screen, and one that still moves", () => {
    const text = renderPlaceWake(wakeShowing({ of: "what Bob presents", picture: join(folder, "slide.jpg") }, { of: "Ann's camera", picture: "cam.jpg", moving: at - 5_000 }), STATUS);
    expect(text).toContain(`New on screen, what Bob presents: ${join(folder, "slide.jpg")}\n`);
    expect(text).toMatch(/New on screen, Ann's camera: cam\.jpg \(no file: sound and picture of this call are not kept; it still moves, since [\d:]+ \(.+\)\)/);
    expect(text).not.toMatch(/^The call right now/m);
  });

  it("shows the model the call as it was, from the file, and only while the file is there", async () => {
    const picture = join(folder, "shown.jpg");
    writeFileSync(picture, "jpeg");
    const messages = [wokenBy(picture)];
    expect(await shownOf(messages)).toEqual([1]);
    rmSync(picture);
    expect(await shownOf(messages)).toEqual([0]);
  });

  it("shows a picture that is not kept as a file, and says that there is none", async () => {
    expect(wokenBy("seen.jpg").content).toContain("The call right now: seen.jpg (no file: sound and picture of this call are not kept)");
    expect(await shownOf([wokenBy("seen.jpg"), ANSWER, wokenBy("gone.jpg")])).toEqual([1, 0, 0]);
  });

  it("shows no file from outside the folder of the calls, and only the newest pictures of a long call", async () => {
    const picture = join(folder, "one.jpg");
    writeFileSync(picture, "jpeg");
    expect((await shownOf([wokenBy("/etc/one.jpg"), ANSWER, wokenBy(join(folder, "..", "one.jpg"))])).reduce((a, b) => a + b, 0)).toBe(0);
    const wakes = (count: number) => Array.from({ length: count }, () => [wokenBy(picture), ANSWER]).flat();
    const shown = async (count: number) => (await shownOf(wakes(count))).filter((_, index) => index % 2 === 0);
    expect(await shown(79)).toEqual(Array(79).fill(1));
    expect(await shown(125)).toEqual([...Array(80).fill(0), ...Array(45).fill(1)]);
  });

  it("of the wakes that one step of the model takes together shows the newest picture of each part", async () => {
    const picture = join(folder, "two.jpg");
    writeFileSync(picture, "jpeg");
    const without: Message = woken({ ...wakeShowing(), scene: { ...wakeShowing().scene!, noPicture: "it took too long" } });
    expect(await shownOf([wokenBy(picture), wokenBy(picture), without, ANSWER, wokenBy(picture)])).toEqual([0, 1, 0, 0, 1]);
    const slide = woken(wakeShowing({ of: "what Bob presents", picture }));
    const camera = woken(wakeShowing({ of: "Ann's camera", picture }));
    expect(await shownOf([slide, camera, slide, ANSWER])).toEqual([0, 1, 1, 0]);
  });

  it("shows the pictures that look gave, also those that are not kept", async () => {
    const picture = join(folder, "looked.jpg");
    writeFileSync(picture, "jpeg");
    const answer = looked([`The call right now: ${picture}`, "On screen now, what Bob presents: seen.jpg (no file: sound and picture of this call are not kept)"]);
    expect(await shownOf([answer])).toEqual([2]);
  });
});

describe("pictures that the bot read itself", () => {
  it("leave its context with the pictures of its calls, the oldest first, and say that they were there", async () => {
    const picture = join(folder, "mixed.jpg");
    writeFileSync(picture, "jpeg");
    const reads = Array.from({ length: 100 }, (_, index) => read(`/home/bot/shot-${index}.png`));
    const messages = [...reads.slice(0, 50), wokenBy(picture), ANSWER, ...reads.slice(50)];
    const shown = (await withPictures(messages, from))!;
    expect(picturesIn(shown)).toEqual([...Array(40).fill(0), ...Array(10).fill(1), 1, 0, ...Array(50).fill(1)]);
    expect(shown[0]!.content).toEqual([{ type: "text", text: "Read image file /home/bot/shot-0.png [image/png]" }, { type: "text", text: "(A picture was here; it has left your context.)" }]);
  });

  it("stay while there are few, and the request is left as it was", async () => {
    expect(await withPictures(Array.from({ length: 79 }, () => read("/home/bot/shot.png")), from)).toBeUndefined();
  });
});
