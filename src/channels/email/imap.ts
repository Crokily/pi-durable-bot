import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { NotSent } from "../../core/channel.ts";

export interface Server {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user: string;
  readonly pass: string;
  readonly plain?: boolean;
}

export interface Fetched {
  readonly uid: number;
  readonly at: number;
  readonly source: Buffer;
  readonly large?: number;
}

export interface Inbox {
  readonly uidValidity: number;
  readonly uidNext: number;
  uidsFrom(uid: number): Promise<number[]>;
  uidsSince(at: number): Promise<number[]>;
  fetch(uids: readonly number[]): AsyncIterable<Fetched>;
}

const MAX_SOURCE = 40 * 1024 * 1024;
const MAX_HEADER = 512 * 1024;
const DEAD_CONNECTION_POLL_MS = 4 * 60_000;

export class Imap {
  readonly #server: Server;

  constructor(server: Server) {
    this.#server = server;
  }

  #client(): ImapFlow {
    const server = this.#server;
    return new ImapFlow({
      host: server.host,
      port: server.port,
      secure: server.plain ? false : server.secure,
      ...(server.secure && !server.plain ? {} : { doSTARTTLS: !server.plain }),
      auth: { user: server.user, pass: server.pass },
      logger: false,
      clientInfo: { name: "Pots" },
      autoIdleDelay: 1_000,
      maxIdleTime: DEAD_CONNECTION_POLL_MS,
      connectionTimeout: 30_000,
      greetingTimeout: 20_000,
    } as ConstructorParameters<typeof ImapFlow>[0]);
  }

  async watch(pull: (inbox: Inbox) => Promise<void>, signal: AbortSignal, onConnected: () => void, onError: (error: unknown) => void): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const client = this.#client();
      let dirty = true;
      let closed = false;
      let cause: unknown;
      let wake = () => {};
      client.on("exists", () => {
        dirty = true;
        wake();
      });
      client.on("close", () => {
        closed = true;
        wake();
      });
      // imapflow closes the connection after it emits 'error': https://github.com/postalsys/imapflow/blob/v2.12.2/src/imap-flow.ts#L1102-L1104
      client.on("error", (error) => (cause ??= error));
      const stop = () => {
        wake();
        client.close();
      };
      signal.addEventListener("abort", stop);
      try {
        await client.connect();
        const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
        onConnected();
        while (!signal.aborted && !closed) {
          if (dirty) {
            dirty = false;
            await pull(inboxOf(client, Number(mailbox.uidValidity), () => Number(client.mailbox && client.mailbox.uidNext)));
            failures = 0;
            continue;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              dirty = true;
              resolve();
            }, DEAD_CONNECTION_POLL_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = () => {};
        }
        if (closed && !signal.aborted) throw new Error("the IMAP server closed the connection");
      } catch (error) {
        if (signal.aborted) break;
        failures++;
        onError(cause ?? error);
      } finally {
        signal.removeEventListener("abort", stop);
        await logout(client);
      }
      if (!signal.aborted) await sleep(Math.min(5 * 60_000, 2_000 * 2 ** Math.min(failures, 8)), undefined, { signal }).catch(() => {});
    }
  }

  async session<T>(work: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = this.#client();
    client.on("error", () => {});
    try {
      await client.connect();
      return await work(client);
    } finally {
      await logout(client);
    }
  }

  async source(uidValidity: number, uid: number): Promise<Buffer> {
    return this.session(async (client) => {
      const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
      if (Number(mailbox.uidValidity) !== uidValidity) throw new Error(`INBOX was renumbered (UIDVALIDITY ${String(mailbox.uidValidity)}, not ${uidValidity}): the message is no longer known by its UID`);
      const message = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!message || !message.source) throw new Error(`INBOX has no message with UID ${uid}`);
      return message.source;
    });
  }

  async #sent(client: ImapFlow): Promise<string | undefined> {
    const folders = await client.list();
    return (
      folders.find((folder) => folder.specialUse === "\\Sent")?.path ??
      folders.find((folder) => /^(sent|sent items|sent messages|sent mail|已发送|已發送)$/i.test(folder.name))?.path
    );
  }

  async findSent(since: number, wanted: { messageId: string; field: [name: string, value: string] }): Promise<Buffer | undefined> {
    return this.session(async (client) => {
      const sent = await this.#sent(client);
      if (!sent) return undefined;
      await client.mailboxOpen(sent, { readOnly: true });
      const day = new Date(since - 24 * 60 * 60_000);
      const uids = await client.search({ since: day }, { uid: true });
      if (!uids) throw new Error(`the IMAP server refused to search ${sent}`);
      const [name, value] = wanted.field;
      for (let i = uids.length - 1; i >= 0; i -= 50) {
        const batch = uids.slice(Math.max(0, i - 49), i + 1);
        const messages = await client.fetchAll(batch.join(","), { uid: true, headers: true }, { uid: true });
        const found = messages.find((message) => message.headers && (fieldOf(message.headers, name) === value || messageIdOf(message.headers) === wanted.messageId));
        if (found) return (await client.fetchOne(String(found.uid), { uid: true, source: true }, { uid: true }) || undefined)?.source ?? found.headers;
      }
      return undefined;
    });
  }

  async verifySmtp(smtp: Server, signal: AbortSignal): Promise<void> {
    const transport = transportOf(smtp);
    const stop = () => transport.close();
    signal.addEventListener("abort", stop);
    try {
      await Promise.race([
        transport.verify(),
        new Promise((_, reject) => {
          if (signal.aborted) reject(new Error("stopped"));
          signal.addEventListener("abort", () => reject(new Error("stopped")));
        }),
      ]);
    } catch (error) {
      // nodemailer puts a code of its own over Node's: https://github.com/nodemailer/nodemailer/blob/v10.6.5/src/errors.ts
      const { code, originalCode = code } = error as { code?: string; originalCode?: string };
      throw Object.assign(error as Error, { code: originalCode });
    } finally {
      signal.removeEventListener("abort", stop);
      transport.close();
    }
  }

  /**
   * Amazon SES and Microsoft give a sent message a Message-ID of their own and name it in the SMTP reply:
   * https://github.com/nodemailer/nodemailer/blob/v10.6.5/src/smtp-connection/server-message-id.ts#L1-L12
   */
  async send(smtp: Server, raw: Buffer, envelope: { from: string; to: string[] }): Promise<{ serverId?: string; refused: string[] }> {
    const transport = transportOf(smtp);
    let loggedIn = false;
    // nodemailer reads the message only once it is connected and logged in: https://github.com/nodemailer/nodemailer/blob/v10.6.5/src/smtp-transport/index.ts
    const message = Readable.from((function* () {
      loggedIn = true;
      yield raw;
    })());
    try {
      const info = (await transport.sendMail({ envelope, raw: message })) as { response?: string; serverMessageId?: string; rejected?: (string | { address?: string })[] };
      const named = /<([^<>\s@]+@[^<>\s]+)>/.exec(String(info.response ?? ""))?.[0];
      const serverId = info.serverMessageId ?? named;
      const refused = (info.rejected ?? []).map((each) => (typeof each === "string" ? each : (each.address ?? ""))).filter(Boolean);
      return { ...(serverId ? { serverId } : {}), refused };
    } catch (error) {
      const { responseCode = 0 } = error as { responseCode?: number };
      throw !loggedIn || responseCode >= 400 ? NotSent.from(error) : error;
    } finally {
      transport.close();
    }
  }
}

function transportOf(smtp: Server) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.plain ? false : smtp.secure,
    ...(smtp.plain ? { ignoreTLS: true } : { requireTLS: !smtp.secure }),
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 30_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
  });
}

function inboxOf(client: ImapFlow, uidValidity: number, uidNext: () => number): Inbox {
  return {
    uidValidity,
    get uidNext() {
      return uidNext();
    },
    uidsFrom: async (uid) => {
      const found = await client.search({ uid: `${uid}:*` }, { uid: true });
      if (!found) throw new Error("the IMAP server refused to search INBOX");
      return found.filter((each) => each >= uid).sort((a, b) => a - b);
    },
    uidsSince: async (at) => {
      const found = await client.search({ since: new Date(at) }, { uid: true });
      if (!found) throw new Error("the IMAP server refused to search INBOX");
      return found.sort((a, b) => a - b);
    },
    fetch: async function* (uids) {
      if (uids.length === 0) return;
      const sizes = new Map<number, number>();
      for (const message of await client.fetchAll(uids.join(","), { uid: true, size: true }, { uid: true })) {
        if (uids.includes(message.uid) && typeof message.size === "number") sizes.set(message.uid, message.size);
      }
      const large = (uid: number) => sizes.get(uid)! > MAX_SOURCE;
      const present = [...sizes.keys()].sort((a, b) => a - b);
      for (const group of groups(present, (uid) => (large(uid) ? MAX_HEADER : sizes.get(uid)!), MAX_SOURCE)) {
        const small = group.filter((uid) => !large(uid));
        const big = group.filter(large);
        // A FETCH response also comes by the server's own decision, such as a flag update: https://www.rfc-editor.org/rfc/rfc9051.html#section-7.5.2
        const whole = small.length ? await client.fetchAll(small.join(","), { uid: true, source: true, internalDate: true }, { uid: true }) : [];
        const starts = big.length ? await client.fetchAll(big.join(","), { uid: true, source: { maxLength: MAX_HEADER }, internalDate: true }, { uid: true }) : [];
        const found = new Map<number, Fetched>();
        for (const message of whole) if (message.source && small.includes(message.uid)) found.set(message.uid, { uid: message.uid, at: timeOf(message.internalDate), source: message.source });
        for (const message of starts) {
          if (message.source && big.includes(message.uid)) {
            const end = message.source.indexOf("\r\n\r\n");
            const header = end < 0 ? message.source : message.source.subarray(0, end + 2);
            found.set(message.uid, { uid: message.uid, at: timeOf(message.internalDate), source: header, large: sizes.get(message.uid)! });
          }
        }
        const missing = group.filter((uid) => !found.has(uid));
        if (missing.length) throw new Error(`the IMAP server did not give the email with UID ${missing.join(", ")}`);
        yield* [...found.values()].sort((a, b) => a.uid - b.uid);
      }
    },
  };
}

function groups(uids: readonly number[], size: (uid: number) => number, most: number): number[][] {
  const all: number[][] = [];
  let total = 0;
  for (const uid of uids) {
    if (!all.length || total + size(uid) > most) {
      all.push([]);
      total = 0;
    }
    all.at(-1)!.push(uid);
    total += size(uid);
  }
  return all;
}

function timeOf(value: Date | string | undefined): number {
  const time = value instanceof Date ? value.getTime() : value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : Date.now();
}

function fieldOf(headers: Buffer, name: string): string | undefined {
  const lines = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const line = lines.find((each) => each.slice(0, each.indexOf(":")).trim().toLowerCase() === name);
  return line?.slice(line.indexOf(":") + 1).trim();
}

function messageIdOf(headers: Buffer): string | undefined {
  return /^message-id:[ \t]*(<[^<>\s]+>)/im.exec(headers.toString("utf8").replace(/\r?\n[ \t]+/g, " "))?.[1];
}

async function logout(client: ImapFlow): Promise<void> {
  if (!client.usable) {
    client.close();
    return;
  }
  await Promise.race([client.logout().catch(() => {}), sleep(3_000)]);
  client.close();
}
