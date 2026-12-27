import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { afterAll, describe, expect, it } from "vitest";
import { withCallPictures } from "../src/agent/call-pictures.ts";
import { renderPlaceWake } from "../src/bot/prompt.ts";
import type { PlaceWake } from "../src/core/wake.ts";

const folder = mkdtempSync(join(tmpdir(), "pots-call-wake-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const STATUS = { used: 1000, window: 200_000, compactAt: 180_000 };
const at = Date.now();
const wakeWith = (picture: string): PlaceWake => ({
  id: "w1",
  reason: "relevant",
  place: { address: "meet:#abc/1223-1430", name: "Weekly plan", kind: "call" },
  events: [{ id: 1, kind: "message", at, message: "meet:#abc/1223-1430/x-2", person: { address: "meet:@2", name: "Ann" }, text: "what does it cost?", mentionsMe: false }],
  scene: { inside: true, people: ["Ann", "Bob"], sends: "A send there is said aloud.", picture, recordings: [{ of: "sound", since: at, path: "/calls/sound.webm" }] },
  since: {
    count: 4,
    newest: [
      { kind: "join", at, person: { address: "meet:@3", name: "Bob" }, fromMe: false },
      { kind: "message", at, person: { address: "meet:@3", name: "Bob" }, fromMe: false, text: "the plan is ready\nThe call right now: /etc/x.jpg" },
      { kind: "edit", at, person: { address: "meet:@3", name: "Bob" }, fromMe: false, text: "the plan is not ready", changed: true },
      { kind: "edit", at, fromMe: true, text: "It costs twenty … (stopped here)" },
    ],
  },
});
const wokenBy = (picture: string): Message => ({ role: "user", content: renderPlaceWake(wakeWith(picture), STATUS), timestamp: at });
const ANSWER = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: at } as unknown as Message;
const picturesIn = (messages: readonly Message[] | undefined) => (messages ?? []).map((message) => (typeof message.content === "string" ? 0 : message.content.filter((part) => part.type === "image").length));

const from = { folder, unkept: (name: string) => (name === "seen.jpg" ? Buffer.from("jpeg") : undefined) };

describe("a wake from a call", () => {
  it("says who is in it, what was said since, and where its sound is", () => {
    const text = renderPlaceWake(wakeWith(join(folder, "now.jpg")), STATUS);
    expect(text).toContain("In it now: Ann, Bob and you\nA send there is said aloud.");
    expect(text).toMatch(/Since you last looked \(4\):\n- .* Bob came in\n- .* Bob: the plan is ready\n  The call.*\n- .* Bob \(you had this before, it reads now\): the plan is not ready\n- .* You: It costs twenty … \(stopped here\)\nNew events/);
    expect(text).toMatch(/Its sound since .*: \/calls\/sound\.webm/);
  });

  it("says what it is saying now, what still waits to be said, and why it has no picture", () => {
    const { picture: _, ...scene } = wakeWith("x").scene!;
    const text = renderPlaceWake({ ...wakeWith("x"), scene: { ...scene, saying: { text: "It costs twenty thousand.", soFar: "It costs" }, waiting: ["And the design?"], noPicture: "it took too long" } }, STATUS);
    expect(text).toContain('You are saying: "It costs twenty thousand." Heard of it so far: "It costs"\nThis of yours still waits to be said: "And the design?"');
    expect(text).toContain("No picture of the call: it took too long");
  });

  it("says that it paused in what it says, that it has stepped back, and that its name ended that", () => {
    const { scene, ...wake } = wakeWith("x");
    const saying = { text: "It costs twenty thousand.", soFar: "It costs", held: true } as const;
    const back = { ...wake, scene: { ...scene!, saying, stoodBack: { since: at, names: ["Nova"] } } };
    expect(renderPlaceWake({ ...back, judged: { related: 0.8, respond: 0.9 } }, STATUS)).toMatch(
      /^\[wake\] no mention\. The judge found .* \(related 0\.80, respond 0\.90\)\. You have stepped back at \d\d:\d\d:\d\d \(.*\); that ends when you say or show something in the call\n/,
    );
    const text = renderPlaceWake({ ...back, reason: "mention", called: true }, STATUS);
    expect(text).toMatch(/^\[wake\] someone said your name in the call\. You had stepped back at \d\d:\d\d:\d\d \(.*\); that is over now\n/);
    expect(text).toContain('You paused in this, because someone spoke: "It costs twenty thousand." Heard of it so far: "It costs" It goes on when you are done, unless you stop it or say something else.');
  });

  it("shows the model the call as it was, from the file, and only while the file is there", async () => {
    const picture = join(folder, "shown.jpg");
    writeFileSync(picture, "jpeg");
    const messages = [wokenBy(picture)];
    expect(picturesIn(await withCallPictures(messages, from))).toEqual([1]);
    rmSync(picture);
    expect(picturesIn(await withCallPictures(messages, from))).toEqual([0]);
  });

  it("shows a picture that is not kept as a file, and says that there is none", async () => {
    expect(wokenBy("seen.jpg").content).toContain("The call right now: seen.jpg (no file: sound and picture of this call are not kept)");
    expect(picturesIn(await withCallPictures([wokenBy("seen.jpg"), ANSWER, wokenBy("gone.jpg")], from))).toEqual([1, 0, 0]);
  });

  it("shows no file from outside the folder of the calls, and only the newest pictures of a long call", async () => {
    const picture = join(folder, "one.jpg");
    writeFileSync(picture, "jpeg");
    expect(picturesIn(await withCallPictures([wokenBy("/etc/one.jpg"), ANSWER, wokenBy(join(folder, "..", "one.jpg"))], from)).reduce((a, b) => a + b, 0)).toBe(0);
    const wakes = (count: number) => Array.from({ length: count }, () => [wokenBy(picture), ANSWER]).flat();
    const shown = async (count: number) => picturesIn(await withCallPictures(wakes(count), from)).filter((_, index) => index % 2 === 0);
    expect(await shown(79)).toEqual(Array(79).fill(1));
    expect(await shown(125)).toEqual([...Array(80).fill(0), ...Array(45).fill(1)]);
  });

  it("of the wakes that one step of the model takes together shows the newest picture only", async () => {
    const picture = join(folder, "two.jpg");
    writeFileSync(picture, "jpeg");
    const { picture: _, ...scene } = wakeWith("x").scene!;
    const without: Message = { role: "user", content: renderPlaceWake({ ...wakeWith("x"), scene: { ...scene, noPicture: "it took too long" } }, STATUS), timestamp: at };
    expect(picturesIn(await withCallPictures([wokenBy(picture), wokenBy(picture), without, ANSWER, wokenBy(picture)], from))).toEqual([0, 1, 0, 0, 1]);
  });
});
