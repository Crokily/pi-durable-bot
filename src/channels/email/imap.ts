import { setTimeout as sleep } from "node:timers/promises";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";

// The mailbox, through IMAP (imapflow) and SMTP (nodemailer). Only mechanics: watch INBOX, read messages by UID, look
// in Sent, send. INBOX is opened read-only (EXAMINE) and read with BODY.PEEK, so the channel never marks a message
// seen or changes it: people who use the same mailbox see it as they left it.

/** Where a server is and how to sign in. secure: TLS from the start (993, 465); else STARTTLS, which must work. */
export interface Server {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user: string;
  readonly pass: string;
  /** Plain TCP without TLS: only for a server on this computer, for tests. */
  readonly plain?: boolean;
}

/** A message in INBOX: its source, its UID and when the mailbox got it. */
export interface Fetched {
  readonly uid: number;
  readonly at: number;
  /** The whole message, or, when it is larger than the limit, only its header. */
  readonly source: Buffer;
  /** Only the header was read: the message has this many bytes, more than MAX_SOURCE. */
  readonly large?: number;
}

/** INBOX as one watch sees it. */
export interface Inbox {
  readonly uidValidity: number;
  readonly uidNext: number;
  /** The UIDs from this one on, in order. */
  uidsFrom(uid: number): Promise<number[]>;
  /** The UIDs of messages the mailbox got on or after this day. */
  uidsSince(at: number): Promise<number[]>;
  /** The messages with these UIDs, in order, a few at a time; one over the size limit comes with its header only, and its size. */
  fetch(uids: readonly number[]): AsyncIterable<Fetched>;
}

/** Messages larger than this are read only as far as their header. */
const MAX_SOURCE = 40 * 1024 * 1024;
/** Of a message larger than MAX_SOURCE, at most this much of its start is read, for its header. */
const MAX_HEADER = 512 * 1024;
/** How often INBOX is read again when no IDLE news came, so a connection that died quietly is found. */
const POLL_MS = 4 * 60_000;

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
      // STARTTLS where the connection does not start with TLS: the password never goes in clear.
      ...(server.secure && !server.plain ? {} : { doSTARTTLS: !server.plain }),
      auth: { user: server.user, pass: server.pass },
      logger: false,
      clientInfo: { name: "Pots" },
      autoIdleDelay: 1_000,
      maxIdleTime: POLL_MS,
      connectionTimeout: 30_000,
      greetingTimeout: 20_000,
    } as ConstructorParameters<typeof ImapFlow>[0]);
  }

  /**
   * Watch INBOX until the signal ends it: connect, open INBOX read-only, call pull, then call it again when the server
   * says new mail came (IDLE), every few minutes, and after each new connection. A failed connection or pull is told
   * to onError and tried again, the waits growing to 5 minutes until a pull works. onConnected: each time INBOX is open.
   */
  async watch(pull: (inbox: Inbox) => Promise<void>, signal: AbortSignal, onConnected: () => void, onError: (error: unknown) => void): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const client = this.#client();
      let dirty = true;
      let closed = false;
      let wake = () => {};
      client.on("exists", () => {
        dirty = true;
        wake();
      });
      client.on("close", () => {
        closed = true;
        wake();
      });
      // An error also closes the connection; the close is what the loop acts on.
      client.on("error", () => {});
      // A stop ends a connection that is still being made, too.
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
            // Only a pull that worked ends the backoff: a server that opens INBOX but refuses each search waits longer.
            failures = 0;
            continue;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              dirty = true;
              resolve();
            }, POLL_MS);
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
        onError(error);
      } finally {
        signal.removeEventListener("abort", stop);
        await logout(client);
      }
      if (!signal.aborted) await sleep(Math.min(5 * 60_000, 2_000 * 2 ** Math.min(failures, 8)), undefined, { signal }).catch(() => {});
    }
  }

  /** A short connection of its own, for work beside the watch: Sent, a file, a message's header. */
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

  /** The source of a message in INBOX, by UID, if INBOX still has that UIDVALIDITY. */
  async source(uidValidity: number, uid: number): Promise<Buffer> {
    return this.session(async (client) => {
      const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
      if (Number(mailbox.uidValidity) !== uidValidity) throw new Error(`INBOX was renumbered (UIDVALIDITY ${String(mailbox.uidValidity)}, not ${uidValidity}): the message is no longer known by its UID`);
      const message = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!message || !message.source) throw new Error(`INBOX has no message with UID ${uid}`);
      return message.source;
    });
  }

  /** The header of a message in INBOX, by UID, if INBOX still has that UIDVALIDITY. */
  async header(uidValidity: number, uid: number): Promise<Buffer | undefined> {
    return this.session(async (client) => {
      const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
      if (Number(mailbox.uidValidity) !== uidValidity) return undefined;
      const message = await client.fetchOne(String(uid), { uid: true, headers: true }, { uid: true });
      return message ? message.headers : undefined;
    });
  }

  /** The Sent folder: the one marked \Sent, else one named so. */
  async #sent(client: ImapFlow): Promise<string | undefined> {
    const folders = await client.list();
    return (
      folders.find((folder) => folder.specialUse === "\\Sent")?.path ??
      folders.find((folder) => /^(sent|sent items|sent messages|sent mail|已发送|已發送)$/i.test(folder.name))?.path
    );
  }

  /**
   * The message in Sent, sent on or after `since`, with this X-Pots-Send-Id or this Message-ID: its source. A search the
   * server refuses fails, so a send is not taken as lost when it could not be looked for.
   */
  async findSent(sendId: string, messageId: string, since: number): Promise<Buffer | undefined> {
    return this.session(async (client) => {
      const sent = await this.#sent(client);
      if (!sent) return undefined;
      await client.mailboxOpen(sent, { readOnly: true });
      const day = new Date(since - 24 * 60 * 60_000);
      const uids = await client.search({ since: day }, { uid: true });
      if (!uids) throw new Error(`the IMAP server refused to search ${sent}`);
      for (let i = uids.length - 1; i >= 0; i -= 50) {
        const batch = uids.slice(Math.max(0, i - 49), i + 1);
        const messages = await client.fetchAll(batch.join(","), { uid: true, headers: true }, { uid: true });
        const found = messages.find((message) => message.headers && (sendIdOf(message.headers) === sendId || messageIdOf(message.headers) === messageId));
        if (found) return (await client.fetchOne(String(found.uid), { uid: true, source: true }, { uid: true }) || undefined)?.source ?? found.headers;
      }
      return undefined;
    });
  }

  /** Sign in to the SMTP server, to find a wrong password or server before the first send. A stop ends the try. */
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
    } finally {
      signal.removeEventListener("abort", stop);
      transport.close();
    }
  }

  /**
   * Send a message as built, to the envelope's recipients, through SMTP. The answer's Message-ID when the server gave
   * the message one of its own, as Amazon SES (AgentMail) and Microsoft do.
   */
  async send(smtp: Server, raw: Buffer, envelope: { from: string; to: string[] }): Promise<{ serverId?: string; refused: string[] }> {
    const transport = transportOf(smtp);
    try {
      // nodemailer fails when the server takes no recipient, and names the ones it refused when it takes some.
      const info = (await transport.sendMail({ envelope, raw })) as { response?: string; serverMessageId?: string; rejected?: (string | { address?: string })[] };
      const named = /<([^<>\s@]+@[^<>\s]+)>/.exec(String(info.response ?? ""))?.[0];
      const serverId = info.serverMessageId ?? named;
      const refused = (info.rejected ?? []).map((each) => (typeof each === "string" ? each : (each.address ?? ""))).filter(Boolean);
      return { ...(serverId ? { serverId } : {}), refused };
    } finally {
      transport.close();
    }
  }
}

/** nodemailer's SMTP transport for a server: TLS from the start, or STARTTLS that must work. */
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
      // A message deleted since the search has no size, and is left out.
      const sizes = new Map<number, number>();
      for (const message of await client.fetchAll(uids.join(","), { uid: true, size: true }, { uid: true })) {
        if (uids.includes(message.uid) && typeof message.size === "number") sizes.set(message.uid, message.size);
      }
      // A few at a time, up to 40 MB of source together, so a batch of large messages is not all in memory at once. Of
      // a message over the limit only the start is read, up to its header's end.
      const large = (uid: number) => sizes.get(uid)! > MAX_SOURCE;
      const present = [...sizes.keys()].sort((a, b) => a - b);
      for (const group of groups(present, (uid) => (large(uid) ? MAX_HEADER : sizes.get(uid)!), MAX_SOURCE)) {
        const small = group.filter((uid) => !large(uid));
        const big = group.filter(large);
        // Only rows with what was asked for: the server may send a row of flags alone for the same message meanwhile.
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

/** The UIDs in order, in groups whose sizes add up to no more than `most`; a larger one is a group of its own. */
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

/** The X-Pots-Send-Id of a message's header lines. */
function sendIdOf(headers: Buffer): string | undefined {
  return /^x-pots-send-id:[ \t]*(.+?)\s*$/im.exec(headers.toString("utf8").replace(/\r?\n[ \t]+/g, " "))?.[1];
}

/** The Message-ID of a message's header lines. */
export function messageIdOf(headers: Buffer): string | undefined {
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
