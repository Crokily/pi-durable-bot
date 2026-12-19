import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { type FakeModel, type FakeRequest, startFakeModel } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

let model: FakeModel;
let gateway: TestGateway;
let beatOutsideHome: string | undefined;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  if (beatOutsideHome) rmSync(beatOutsideHome, { recursive: true, force: true });
});

it.runIf(process.platform === "win32")("dispose ends the command the bot still runs, and removes the home", async () => {
  beatOutsideHome = mkdtempSync(join(tmpdir(), "pots-test-beat-"));
  const beat = join(beatOutsideHome, "beat");
  model = await startFakeModel((request: FakeRequest) => {
    const last = request.messages.at(-1);
    if (last?.role === "user" && last.content.includes("please count")) {
      return { call: { name: "bash", arguments: { command: `i=0; while :; do i=$((i + 1)); echo $i > '${beat.replaceAll("\\", "/")}'; sleep 0.2; done` } } };
    }
    return { text: "done" };
  });
  gateway = new TestGateway({ model });
  await gateway.start();
  gateway.say("general", "alice", `@${ME} please count`);
  await waitFor(() => existsSync(beat), { what: "the command" });

  await gateway.dispose();
  expect(existsSync(gateway.home)).toBe(false);
  await pause(500);
  const count = readFileSync(beat, "utf8");
  await pause(2_000);
  expect(readFileSync(beat, "utf8")).toBe(count);
}, 60_000);
