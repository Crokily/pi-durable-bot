import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { type FakeReply, type FakeRequest, lastUser, startFakeModel } from "./support/fake-model.ts";
import { BOT, CHANNEL, TestGateway, waitFor } from "./support/gateway.ts";

// Turning the page in the middle of a run (#168): the wakes the run is answering are not left unanswered.

// Keep the test's Unix sockets within the macOS length limit.
if (platform() === "darwin") process.env.TMPDIR = "/tmp";
const cli = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const SETTINGS = { autoMemory: false, memoryExtraction: false, memoryTidy: false };
const HANDOFF = "SYNTHETIC_HANDOFF";
const sees = (request: FakeRequest, text: string) => request.messages.some((message) => message.content.includes(text));
const answer = (text: string): FakeReply => ({ call: { name: "send", arguments: { to: `${CHANNEL}:#general`, text } } });

/** A gateway whose bot has notes, and a bash command that turns its page from inside a tool call, its output in a file. */
async function start(script: (request: FakeRequest, gw: TestGateway) => FakeReply | Promise<FakeReply>) {
  let gateway: TestGateway | undefined;
  const model = await startFakeModel((request) => script(request, gateway!));
  const gw = (gateway = new TestGateway({ model, settings: SETTINGS }));
  writeFileSync(join(gw.botDir, "notes.md"), `${HANDOFF}\n`);
  const receipt = join(gw.home, "turn-page-result.json");
  const turnPage = (before = "") =>
    `${before}${quote(process.execPath)} ${quote(cli)} turn-page --bot ${quote(BOT)} --note "Synthetic note" > ${quote(receipt)}`;
  const submissions = (text: string) =>
    gw.query<{ id: number; status: string; reason: string | null }>(
      `SELECT p.id, p.status, json_extract(p.record,'$.reason') AS reason
       FROM pi_submissions p JOIN bot_wakes w ON w.submission = CAST(p.id AS TEXT)
       WHERE instr(w.text, ?) > 0`,
      text,
    );
  const resets = () => gw.query<{ id: number }>(`SELECT id FROM pi_entries WHERE conversation_id = 1 AND json_extract(record,'$.kind') = 'pi.reset'`);
  const receiptJson = () => JSON.parse(readFileSync(receipt, "utf8")) as Record<string, unknown>;
  return { gw, model, turnPage, submissions, resets, receiptJson };
}

test("a page turned from a tool call of a run goes on in the new context, and the run's wake gets its answer", { timeout: 60_000 }, async () => {
  const original = "SYNTHETIC_ORIGINAL";
  const next = "SYNTHETIC_NEXT";
  let turned = false;
  let sent = false;
  let command = "";
  const { gw, model, turnPage, submissions, resets, receiptJson } = await start((request) => {
    const last = lastUser(request);
    if (last.includes(original) && !turned) {
      turned = true;
      return { call: { name: "bash", arguments: { command } } };
    }
    // The run goes on in the new context: its first message is the handoff, with the wake that waits for its answer.
    if (sees(request, "[turned the page]") && sees(request, original) && !sent) {
      sent = true;
      return answer("answered the original");
    }
    if (last.includes(next)) return { text: "Synthetic answer" };
    return { text: "done" };
  });
  try {
    command = turnPage();
    await gw.start();
    const eventId = gw.say("#general", "reader", original);
    await waitFor(() => submissions(original)[0]?.status === "done", { what: "the original wake answered" });
    const [first] = submissions(original);
    expect(first).toMatchObject({ status: "done" });
    expect(gw.sent().map((each) => each.text)).toEqual(["answered the original"]);
    // The CLI says the page turns at the end of its call, and it did turn there, once.
    expect(receiptJson()).toMatchObject({ notesChars: HANDOFF.length + 1, turns: expect.stringContaining("when this tool call ends") });
    expect(resets()).toHaveLength(1);
    expect(gw.output.find((line) => line.message === "turn page")).toMatchObject({ notesChars: HANDOFF.length + 1 });
    const afterTurn = model.requests.filter((request) => sees(request, "[turned the page]"));
    expect(afterTurn.length).toBeGreaterThan(0);
    expect(sees(afterTurn[0]!, HANDOFF)).toBe(true);
    expect(sees(afterTurn[0]!, original)).toBe(true);

    // The same event again, after a restart: it was answered, so it wakes nothing and is not answered twice.
    const sameEvent = gw.records().find((event) => event.id === eventId)!;
    await gw.stop();
    const before = model.requests.length;
    appendFileSync(join(gw.platformDir, "platform.jsonl"), `${JSON.stringify(sameEvent)}\n`);
    await gw.start();
    gw.say("#general", "reader", next);
    await waitFor(() => model.requests.some((request) => lastUser(request).includes(next)), { what: "the later event reached the model" });
    const afterRestart = model.requests.slice(before);
    expect(afterRestart.filter((request) => lastUser(request).includes(original))).toEqual([]);
    expect(submissions(original)).toEqual([first]);
    expect(gw.sent().map((each) => each.text)).toEqual(["answered the original"]);
  } finally {
    await gw.dispose();
    await model.close();
  }
});

test("a message that comes while the page turns waits in the queue and gets its answer once", { timeout: 60_000 }, async () => {
  const first = "SYNTHETIC_FIRST";
  const queued = "SYNTHETIC_QUEUED";
  let turned = false;
  let command = "";
  const answered = new Set<string>();
  const { gw, model, turnPage, submissions, resets } = await start((request, gateway) => {
    const last = lastUser(request);
    if (last.includes(first) && !turned) {
      turned = true;
      // The next message comes while the command runs.
      setTimeout(() => gateway.say("#general", "reader", queued), 300);
      return { call: { name: "bash", arguments: { command } } };
    }
    for (const text of [first, queued]) {
      if (!sees(request, text) || answered.has(text)) continue;
      answered.add(text);
      return answer(`answered ${text}`);
    }
    return { text: "done" };
  });
  try {
    command = turnPage("sleep 1.5; ");
    await gw.start();
    gw.say("#general", "reader", first);
    await waitFor(() => submissions(queued)[0]?.status === "done", { what: "the queued wake answered" });
    expect(submissions(queued)).toHaveLength(1);
    expect(resets()).toHaveLength(1);
    await waitFor(() => submissions(first)[0]?.status === "done", { what: "the first wake answered" });
    expect(gw.sent().map((each) => each.text).sort()).toEqual([`answered ${first}`, `answered ${queued}`]);
  } finally {
    await gw.dispose();
    await model.close();
  }
});

test("a page turned from outside while the run answers without tools turns when the run ends", { timeout: 60_000 }, async () => {
  const first = "SYNTHETIC_FIRST";
  const later = "SYNTHETIC_LATER";
  let receipt: Record<string, unknown> | undefined;
  const { gw, model, submissions, resets } = await start(async (request, gateway) => {
    const last = lastUser(request);
    if (last.includes(first) && !receipt) {
      receipt = JSON.parse(await gateway.command("turn-page", "--bot", BOT, "--note", "Synthetic note")) as Record<string, unknown>;
      return { text: "an answer without tools" };
    }
    return { text: "done" };
  });
  try {
    await gw.start();
    gw.say("#general", "reader", first);
    await waitFor(() => resets().length === 1, { what: "the page turned" });
    expect(receipt).toMatchObject({ turns: expect.any(String) });
    expect(submissions(first)[0]).toMatchObject({ status: "done" });
    gw.say("#general", "reader", later);
    await waitFor(() => model.requests.some((request) => lastUser(request).includes(later)), { what: "the later message reached the model" });
    const request = model.requests.find((each) => lastUser(each).includes(later))!;
    expect(sees(request, HANDOFF)).toBe(true);
    expect(sees(request, first)).toBe(false);
  } finally {
    await gw.dispose();
    await model.close();
  }
});
