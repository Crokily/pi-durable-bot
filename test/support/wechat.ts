import { createCipheriv, createDecipheriv } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

// A small iLink bot API server (ilinkai.weixin.qq.com) and CDN (novac2c.cdn.weixin.qq.com) for the WeChat channel's
// tests, answering as the protocol of Tencent's openclaw-weixin describes, and messages in the shape getupdates gives.

export const TOKEN = "f00dbabe1234@im.bot:0600000a1b2c3d4e5f60718293a4b5c6d7e8f9";
export const BOT_ID = "f00dbabe1234@im.bot";
export const ALICE = "o9cq80-alice_Ab12Cd34@im.wechat";

export interface Request {
  method: string;
  /** The path, such as /ilink/bot/sendmessage, without the query. */
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  /** The JSON body, or {}. */
  body: any;
  /** The raw body. */
  bytes: Buffer;
}

/** A JSON answer; raw: its text as written, for numbers JSON.stringify cannot write; http and text: an HTTP error. */
type Answer = Record<string, unknown> & { raw?: string; http?: number; text?: string };

/**
 * getupdates waits for a message, as a long poll does, until the client gives up. The cursor (get_updates_buf) names
 * the last seq given; a poll from an older cursor gives the messages after it again. sendmessage answers with a new
 * uint64 message ID, written as a JSON number. Every request is recorded.
 */
export async function fakeWeChat() {
  const requests: Request[] = [];
  const messages: { seq: number; message: Record<string, unknown> }[] = [];
  let seq = 0;
  let wake: (() => void) | undefined;
  const scripted = new Map<string, Answer[]>();
  /** Encrypted files on the CDN, by download parameter. */
  const cdn = new Map<string, Buffer>();
  let nextId = 7532662779407740040n;
  let codes = 0;
  /** The token getupdates and the other methods take. */
  let token = TOKEN;

  const answer = async (request: Request, closed: Promise<void>): Promise<Answer> => {
    const name = request.path.replace(/^\/ilink\/bot\//, "");
    const next = scripted.get(name)?.shift();
    if (next) return next;
    switch (name) {
      case "getupdates": {
        const from = Number(/^c(\d+)$/.exec(request.body.get_updates_buf ?? "")?.[1] ?? 0);
        const after = () => messages.filter((each) => each.seq > from);
        if (after().length === 0) await Promise.race([new Promise<void>((resolve) => (wake = resolve)), closed, new Promise((resolve) => setTimeout(resolve, 20_000))]);
        const list = after();
        return { ret: 0, msgs: list.map((each) => each.message), get_updates_buf: list.length ? `c${list.at(-1)!.seq}` : request.body.get_updates_buf || "", longpolling_timeout_ms: 35_000 };
      }
      case "sendmessage":
        return { raw: `{"ret":0,"message_id":${nextId++}}` };
      case "getconfig":
        return { ret: 0, typing_ticket: "dGlja2V0LTE=" };
      case "getuploadurl":
        return { upload_param: `up-${request.body.filekey}` };
      case "get_bot_qrcode": {
        const code = `qr-${++codes}`;
        return { qrcode: code, qrcode_img_content: `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${code}&bot_type=3`, ret: 0 };
      }
      case "get_qrcode_status":
        return { ret: 0, status: "wait" };
      default:
        return { ret: 0 };
    }
  };

  const server = createServer(async (incoming, response) => {
    const url = new URL(incoming.url ?? "/", "http://localhost");
    const bytes = Buffer.concat(await incoming.toArray());
    const closed = new Promise<void>((resolve) => response.on("close", resolve));
    let body: any = {};
    try {
      body = bytes.length && incoming.headers["content-type"]?.includes("json") ? JSON.parse(bytes.toString("utf8")) : {};
    } catch {
      body = {};
    }
    const request: Request = { method: incoming.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers: incoming.headers, body, bytes };
    requests.push(request);
    if (url.pathname === "/c2c/upload") {
      const param = `dl-${url.searchParams.get("filekey")}`;
      cdn.set(param, bytes);
      response.writeHead(200, { "x-encrypted-param": param }).end();
      return;
    }
    if (url.pathname === "/c2c/download") {
      const param = url.searchParams.get("encrypted_query_param") ?? "";
      if (param === "redirect") {
        response.writeHead(302, { location: url.searchParams.get("to") ?? "/" }).end();
        return;
      }
      const content = cdn.get(param);
      if (param === "cut" && content) {
        // The headers and half the body, then the connection breaks.
        response.writeHead(200, { "content-length": String(content.length) });
        response.write(content.subarray(0, content.length / 2), () => setTimeout(() => response.destroy(), 50));
        return;
      }
      response.writeHead(content ? 200 : 404).end(content);
      return;
    }
    const open = ["/ilink/bot/get_bot_qrcode", "/ilink/bot/get_qrcode_status"].includes(url.pathname);
    if (!open && incoming.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ret: -14, errcode: -14, errmsg: "session timeout" }));
      return;
    }
    const result = await answer(request, closed);
    if (response.destroyed) return;
    if (typeof result.http === "number") {
      response.writeHead(result.http).end(result.text ?? "");
      return;
    }
    // uint64 IDs as WeChat writes them: JSON numbers, too large for a double.
    const text = typeof result.raw === "string" ? result.raw : JSON.stringify(result).replace(/"(message_id|msg_id|svr_id)":"(\d+)"/g, '"$1":$2');
    response.writeHead(200, { "content-type": "application/json" }).end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    cdn: `${url}/c2c`,
    requests,
    /** Requests to an iLink method, such as "sendmessage". */
    calls: (name: string) => requests.filter((request) => request.path === `/ilink/bot/${name}`),
    /** Messages that come with the next getupdates. */
    push(...more: Record<string, unknown>[]) {
      for (const message of more) messages.push({ seq: ++seq, message: { seq, ...message } });
      wake?.();
    },
    /** The next answers to a method, instead of the usual one. */
    script(name: string, ...answers: Answer[]) {
      scripted.set(name, [...(scripted.get(name) ?? []), ...answers]);
    },
    /** A file on the CDN, encrypted with the key, under this download parameter. */
    putFile(param: string, plain: Buffer, key?: Buffer) {
      cdn.set(param, key ? encrypt(plain, key) : plain);
    },
    /** What the CDN holds under a parameter, decrypted with the key. */
    file(param: string, key: Buffer): Buffer | undefined {
      const content = cdn.get(param);
      return content ? decrypt(content, key) : undefined;
    },
    /** From now on, WeChat takes only this token. */
    takeToken(value: string) {
      token = value;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function encrypt(plain: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

export function decrypt(data: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** A person's message as getupdates gives it, with the IDs written as the tests need them. */
export function textMessage(id: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: id,
    from_user_id: ALICE,
    to_user_id: BOT_ID,
    client_id: `wx-${id}`,
    create_time_ms: 1796300000000,
    session_id: "s-1",
    message_type: 1,
    message_state: 2,
    item_list: [{ type: 1, text_item: { text } }],
    context_token: `ctx-${id}`,
    ...extra,
  };
}
