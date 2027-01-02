import { chmodSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const ALICE = "+61491570006";
export const DM = `any;-;${ALICE}`;
export const GROUP = "any;+;chat900";

type Row = Record<string, any>;
type Refusal = { code: number; message: string; data?: unknown };

export async function fakeImsg(dir: string) {
  const asked: { method: string; params: Row }[] = [];
  const rows: Row[] = [];
  const refused = new Map<string, Refusal[]>();
  let readable = true;
  let id = 100;
  let live: Socket | undefined;
  let watching = false;
  const tell = (line: Row) => live?.write(`${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`);
  const emit = (message: Row) => watching && tell({ method: "message", params: { subscription: 1, message } });

  const add = (text: string, more: Row = {}): Row => {
    id += 1;
    const row = { id, guid: `GUID-${id}`, chat_id: 1, chat_guid: DM, chat_identifier: ALICE, chat_name: "", participants: [ALICE], is_from_me: false, sender: ALICE, item_type: 0, attachments: [], reactions: [], created_at: new Date().toISOString(), text, ...more };
    rows.push(row);
    emit(row);
    return row;
  };

  const answer = (method: string, params: Row): unknown => {
    switch (method) {
      case "status":
        return { database: readable ? { ready: true } : { ready: false, error: "could not be opened read-only" }, methods: [] };
      case "chats.list":
        return { chats: rows.length ? [{ id: 1 }] : [] };
      case "messages.history":
        return { messages: rows.slice(-params.limit) };
      case "messages.after":
        return { messages: rows.filter((row) => row.id > params.since_rowid).slice(0, params.limit) };
      case "messages.search":
        return { messages: rows.filter(({ text }) => text.toLowerCase() === params.query.toLowerCase()) };
      case "message.send_status":
        return { send_state: "delivered", checked_at: "2026-12-27T05:00:20.000Z", service: "iMessage", ...rows.find(({ guid }) => guid === params.guid)?.status };
      case "send": {
        const row = add(params.text, { is_from_me: true, sender: "bot@example.com" });
        return { ok: true, id: row.id, guid: row.guid, chat_guid: row.chat_guid, service: "iMessage" };
      }
      default:
        return { ok: true };
    }
  };

  const server = createServer((socket) => {
    live = socket;
    watching = false;
    socket.on("error", () => {});
    createInterface({ input: socket }).on("line", (line) => {
      const { id: request, method, params } = JSON.parse(line) as { id: number; method: string; params: Row };
      asked.push({ method, params });
      const unset = Object.keys(params ?? {}).find((name) => params[name] === null);
      // imsg refuses a parameter that is null: https://github.com/openclaw/imsg/blob/e654cbb0450c0f86e6934d1c7957c8e7f8f1d2fe/Sources/IMsgRPC/RPCParameters.swift#L154-L156 https://github.com/openclaw/imsg/blob/e654cbb0450c0f86e6934d1c7957c8e7f8f1d2fe/Sources/IMsgRPC/RPCServer%2BSupport.swift#L98-L100
      if (unset) return tell({ id: request, error: { code: -32602, message: "Invalid params", data: `${unset} must not be null` } });
      const refusal = refused.get(method)?.shift();
      if (refusal) return tell({ id: request, error: refusal });
      tell({ id: request, result: answer(method, params) });
      if (method !== "watch.subscribe") return;
      watching = true;
      if (params.since_rowid !== 0) for (const row of rows) if (row.id > params.since_rowid) emit(row);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const command = join(dir, "imsg");
  const relay = `const socket = require("node:net").connect(${(server.address() as AddressInfo).port}, "127.0.0.1"); process.stdin.pipe(socket); socket.pipe(process.stdout); socket.on("close", () => process.exit(1));`;
  writeFileSync(command, `#!${process.execPath}\n${relay}\n`);
  chmodSync(command, 0o755);

  return {
    command,
    asked,
    rows,
    add,
    change(row: Row, more: Row, type?: "edited" | "unsent") {
      Object.assign(row, more);
      if (type) emit({ ...row, type });
    },
    of: (method: string) => asked.filter((each) => each.method === method).map(({ params }) => params),
    refuse: (method: string, ...refusals: Refusal[]) => void refused.set(method, refusals),
    lock: (locked: boolean) => void (readable = !locked),
    tell,
    write: (text: string) => void live?.write(text),
    cut: () => void live?.destroy(),
    close: () => new Promise<void>((resolve) => (live?.destroy(), server.close(() => resolve()))),
  };
}
