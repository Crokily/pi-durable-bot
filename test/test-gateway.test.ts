import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { type FakeModel, type FakeRequest, startFakeModel } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

// The test gateway itself: when a test ends while the bot still runs a command, dispose ends the command. On Windows the
// command runs in a child of Git Bash's launcher, which outlives the gateway: such commands piled up over a test file's
// runs, and one in the test's home could make removing the home fail with EPERM. On Linux the user manager's slice ends
// them. On macOS, and on Linux without a user manager, they still outlive the gateway, but there a folder in use can be
// removed.

let model: FakeModel;
let gateway: TestGateway;
let outside: string | undefined;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  if (outside) rmSync(outside, { recursive: true, force: true });
});

it.runIf(process.platform === "win32")("dispose ends the command the bot still runs, and removes the home", async () => {
  // The command counts in a file outside the home, so the count shows whether it still runs after the home is gone.
  outside = mkdtempSync(join(tmpdir(), "pots-test-beat-"));
  const beat = join(outside, "beat");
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
  // It counts five times a second while it runs.
  await pause(2_000);
  expect(readFileSync(beat, "utf8")).toBe(count);
}, 60_000);
