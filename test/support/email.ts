import { generateKeyPairSync } from "node:crypto";
import imapkit from "imapkit";
import { dkimSign } from "mailauth";
import MailComposer from "nodemailer/lib/mail-composer";
import { SMTPServer } from "smtp-server";

// A mail server on this computer for the email channel's tests: ImapKit, Postal Systems' in-memory IMAP server for
// testing clients, with INBOX and Sent, and an SMTP server (smtp-server) that keeps what it is given. Also email
// signed with DKIM for a domain whose key a test resolver gives.

export const BOT = "juno@example.org";
export const PASSWORD = "app-password-1";

/** A DKIM key of a domain, and the TXT record a resolver gives for it. */
export function dkimKey(): { privateKey: string; record: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const der = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), record: `v=DKIM1; k=rsa; p=${der}` };
}

/**
 * A DNS resolver as mailauth takes it, with the DKIM keys of the test's domains (selector "s1"). failing: domains
 * whose DNS times out, which makes a DKIM check temperror.
 */
export function resolver(keys: Record<string, string>, failing: Set<string> = new Set()) {
  return async (name: string, type: string): Promise<string[][]> => {
    const domain = name.replace(/^s1\._domainkey\./, "");
    if (failing.has(domain)) throw Object.assign(new Error(`queryTxt ETIMEOUT ${name}`), { code: "ETIMEOUT" });
    if (type === "TXT" && name.startsWith("s1._domainkey.") && keys[domain]) return [[keys[domain]!]];
    throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  };
}

/** An email, built with nodemailer's composer, signed by `signer` (a domain and its key) when given. */
export async function email(
  fields: Record<string, unknown>,
  signer?: { domain: string; privateKey: string; headers?: string; bodyLength?: number },
): Promise<Buffer> {
  const built = await new MailComposer({ date: new Date("2026-12-09T03:00:00Z"), ...fields } as ConstructorParameters<typeof MailComposer>[0]).compile().build();
  if (!signer) return built;
  const { signatures } = await dkimSign(built, {
    signatureData: [{ signingDomain: signer.domain, selector: "s1", privateKey: signer.privateKey, ...(signer.bodyLength !== undefined ? { maxBodyLength: signer.bodyLength } : {}) }],
    ...(signer.headers ? { headerList: signer.headers } : {}),
  });
  return Buffer.concat([Buffer.from(signatures), built]);
}

interface Received {
  readonly from: string;
  readonly to: string[];
  readonly raw: Buffer;
}

/**
 * The bot's mail server: IMAP (ImapKit, with IDLE, SPECIAL-USE and UIDPLUS) and SMTP. keepSent: the SMTP server puts a
 * copy of what it is given into Sent, as Gmail's does. reply: the 250 answer to a message, such as one that names a
 * Message-ID of the server's own. refuse: recipients the SMTP server refuses. hold: a message the server takes only once
 * the promise it gives ends (it keeps the message then).
 */
export async function mailServer(
  options: { keepSent?: boolean; reply?: (raw: Buffer) => string | undefined; refuse?: string[]; hold?: (raw: Buffer) => Promise<void> | undefined } = {},
) {
  const imap = imapkit({
    plugins: ["IDLE", "SPECIAL-USE", "UIDPLUS", "ENABLE", "ID", "NAMESPACE", "LITERALPLUS"],
    users: { [BOT]: { password: PASSWORD } },
    storage: { INBOX: {}, "": { separator: "/", folders: { Sent: { "special-use": "\\Sent" } } } },
    journal: true,
  } as Parameters<typeof imapkit>[0]);
  const imapPort = await imap.start(0, "127.0.0.1");
  const control = imap.control.account(BOT);
  const received: Received[] = [];
  const smtp = new SMTPServer({
    secure: false,
    disabledCommands: ["STARTTLS"],
    allowInsecureAuth: true,
    authMethods: ["PLAIN", "LOGIN"],
    onRcptTo: (address, _session, callback) => (options.refuse?.includes(address.address) ? callback(new Error("550 No such user here")) : callback()),
    onAuth: (auth, _session, callback) => (auth.username === BOT && auth.password === PASSWORD ? callback(null, { user: BOT }) : callback(new Error("535 Authentication failed"))),
    onData: (stream, session, callback) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", async () => {
        const raw = Buffer.concat(chunks);
        await options.hold?.(raw);
        received.push({ from: session.envelope.mailFrom ? session.envelope.mailFrom.address : "", to: session.envelope.rcptTo.map((each) => each.address), raw });
        if (options.keepSent) control.addMessage("Sent", { raw, flags: ["\\Seen"] });
        const reply = options.reply?.(raw);
        callback(null, reply);
      });
    },
    logger: false,
  });
  const smtpPort = await new Promise<number>((resolve) => {
    smtp.listen(0, "127.0.0.1", () => resolve((smtp.server.address() as { port: number }).port));
  });
  return {
    imapPort,
    smtpPort,
    control,
    imap,
    received,
    /** Deliver an email to the bot's INBOX, as a mail server does. */
    deliver: (raw: Buffer | string, at = new Date()) => control.addMessage("INBOX", { raw, internaldate: at }),
    /** The bot.json entry of an email channel on this server. */
    config: (secrets: string, extra: Record<string, unknown> = {}) => ({
      id: "email",
      type: "email",
      address: BOT,
      imap: { host: "127.0.0.1", port: imapPort, tls: false },
      smtp: { host: "127.0.0.1", port: smtpPort, tls: false },
      secrets,
      ...extra,
    }),
    close: async () => {
      await new Promise<void>((resolve) => smtp.close(() => resolve()));
      await imap.stop();
    },
  };
}
