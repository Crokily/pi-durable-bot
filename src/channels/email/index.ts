import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, dirname, join } from "node:path";
import MailComposer from "nodemailer/lib/mail-composer";
import type { ParsedMail } from "mailparser";
import type { Address, ChannelAdapter, ChannelConfig, ChannelEnv, ChannelSink, FileInfo, Happening, PersonInfo, SentMessage } from "../../core/channel.ts";
import { expandHome } from "../../core/env-file.ts";
import { AgentMail, type AgentMailHosts, agentMailHosts } from "./agentmail.ts";
import { Imap, type Inbox, type Fetched, messageIdOf, type Server } from "./imap.ts";
import { conversationName, fileOf, HTML_FILE, htmlOf, type Mail, type Mailbox, parse, plainOf, readHead, readLarge, readMail, replySubject, type Resolver, withoutQuote } from "./mail.ts";

// Email: the bot's own mailbox, through IMAP and SMTP, at any provider that offers them: AgentMail (an address made for
// an agent, set up through its API), or an ordinary mailbox such as Gmail, iCloud, Fastmail or 163 with an app
// password. One email conversation (an email and the replies to it, by Message-ID, In-Reply-To and References) is one
// place. Addresses (only this folder parses them):
//   place    <id>:#<conversation>                 email:#3f9a2b7c1d4e5f60   (a hash of the conversation's first Message-ID)
//   message  <id>:#<conversation>/<Message-ID>    email:#3f9a2b7c1d4e5f60/CAO83Ym…@mail.gmail.com
//   person   <id>:@<address>                      email:@colin@example.com, someone whose email passed DKIM for their
//                                                 own domain, with the bot in To or Cc under that signature
//            <id>:unverified:<address>            the same From that did not pass: anyone can write any From
// There are no threads, edits or reactions.

/**
 * What the inbox stores for this channel: an email INBOX got, one AgentMail's WebSocket told of first, or one the bot
 * sent (by send, with its send ID, or by call). trim: it answers an email the channel knows, whose quote can go.
 */
type Raw =
  | { source: "inbox"; uidValidity: number; uid: number; conversation: string; trim?: boolean; mail: Mail }
  | { source: "agentmail"; conversation: string; trim?: boolean; mail: Mail }
  | { source: "sent"; sendId?: string; conversation: string; mail: Mail };

/** What the channel keeps in channels/<id>.json in the bot's folder. */
interface State {
  /** The mailbox these belong to (address and IMAP server); another mailbox starts afresh. */
  mailbox?: string;
  /** INBOX's UIDVALIDITY, and the last UID stored, below any held back: where the next read starts. */
  uidValidity?: number;
  uid?: number;
  /** When the newest stored email came, for a read after INBOX was renumbered. */
  at?: number;
  /**
   * INBOX was renumbered and the email of the last day is being read again: the new UIDVALIDITY, which the UIDs in
   * `ids` belong to meanwhile, and the last UID INBOX had when the renumbering was seen, where the reading ends.
   */
  renumbered?: { uidValidity: number; uid: number };
  /** The conversation of each Message-ID the channel saw, and its UID in INBOX (none for the bot's own), oldest first. */
  ids: Record<string, [string, number?]>;
  /** The newest Message-ID of each conversation. */
  last: Record<string, string>;
}

/** How many Message-IDs the state keeps; older ones are dropped, a thousand at a time. */
const MAX_IDS = 10_000;
/** How long an email whose DKIM key could not be looked up waits for DNS before it is taken as unverified. */
const HOLD_MS = 60 * 60_000;
/** How many messages are read from the server at once. */
const BATCH = 10;

/** Where a server is; its password comes from the secrets file at each start. */
type Place = Omit<Server, "pass">;

interface Settings {
  readonly address: string;
  readonly name?: string;
  readonly signature?: string;
  readonly imap: Place;
  readonly smtp: Place;
  readonly secrets: string;
  /** AgentMail's API and WebSocket, for a mailbox there. */
  readonly agentmail?: AgentMailHosts;
}

/** The servers with their passwords, and AgentMail's key, from the secrets file as it is now. */
interface Logins {
  readonly imap: Server;
  readonly smtp: Server;
  readonly key?: string;
}

export function validateChannel(config: ChannelConfig): void {
  settings(config);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv, resolver?: Resolver): ChannelAdapter {
  return new EmailChannel(config.id, settings(config), env, resolver);
}

/** The channel's settings from bot.json, or an error that says what is wrong. */
function settings(config: ChannelConfig): Settings {
  const fail = (what: string): never => {
    throw new Error(`channel ${config.id}: ${what}`);
  };
  const address = typeof config.address === "string" ? config.address.trim().toLowerCase() : "";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) fail('"address" must be the bot\'s email address, such as "juno@agentmail.to"');
  if (typeof config.secrets !== "string") fail('"secrets" must name the env file with EMAIL_PASSWORD (for AgentMail, the API key)');
  const secrets = expandHome(config.secrets as string);
  const server = (key: "imap" | "smtp", port: number): Place => {
    const entry = config[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`"${key}" must be { "host": "…" }, such as { "host": "${key}.agentmail.to" }`);
    const { host, port: given, user, tls } = entry as Record<string, unknown>;
    if (typeof host !== "string" || !host.trim()) fail(`"${key}.host" must be the ${key.toUpperCase()} server's name`);
    if (given !== undefined && (typeof given !== "number" || !Number.isInteger(given) || given <= 0 || given > 65_535)) fail(`"${key}.port" must be a port number`);
    if (user !== undefined && typeof user !== "string") fail(`"${key}.user" must be the user name, if it is not the address`);
    const local = ["127.0.0.1", "localhost", "::1"].includes(String(host).trim());
    if (tls !== undefined && tls !== false) fail(`"${key}.tls" can only be false, for a server on this computer`);
    if (tls === false && !local) fail(`"${key}.tls": false is only for a server on this computer`);
    const portNumber = (given as number | undefined) ?? port;
    return {
      host: String(host).trim(),
      port: portNumber,
      // 993 and 465 use TLS from the start; 143, 587 and 25 STARTTLS.
      secure: ![143, 587, 25, 2525].includes(portNumber),
      user: typeof user === "string" && user.trim() ? user.trim() : address,
      ...(tls === false ? { plain: true } : {}),
    };
  };
  const signature = config.signature;
  if (signature !== undefined && typeof signature !== "string") fail('"signature" must be text (Markdown): what goes after "-- " under each email');
  const name = config.name;
  if (name !== undefined && typeof name !== "string") fail('"name" must be the name people see on the bot\'s email');
  const imap = server("imap", 993);
  // Tests give AgentMail's hosts of their own, on this computer; a mailbox on AgentMail's IMAP server gets AgentMail's.
  const given = config.agentmail as Partial<AgentMailHosts> | undefined;
  if (given !== undefined) {
    const local = (url: unknown, schemes: string[]) => {
      try {
        const parsed = new URL(String(url));
        return schemes.includes(parsed.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
      } catch {
        return false;
      }
    };
    if (!local(given.api, ["http:"]) || !local(given.ws, ["ws:"])) fail('"agentmail" is only for tests: { "api": "http://127.0.0.1:…", "ws": "ws://127.0.0.1:…" }');
  }
  const hosts = given ? { api: String(given.api), ws: String(given.ws) } : agentMailHosts(imap.host);
  return {
    address,
    ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
    ...(typeof signature === "string" && signature.trim() ? { signature: signature.trim() } : {}),
    imap,
    smtp: server("smtp", 465),
    secrets,
    ...(hosts ? { agentmail: hosts } : {}),
  };
}

/** The passwords and AgentMail's key from the secrets file, read at each start, so a corrected file counts at the next try. */
function logins(settings: Settings): Logins {
  let values: Record<string, string>;
  try {
    values = readEnv(settings.secrets);
  } catch (error) {
    throw new Error(`email: cannot read ${settings.secrets}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const password = values.EMAIL_PASSWORD || values.AGENTMAIL_API_KEY;
  const imap = values.IMAP_PASSWORD || password;
  const smtp = values.SMTP_PASSWORD || password;
  if (!imap || !smtp) throw new Error(`email: ${settings.secrets} has no EMAIL_PASSWORD (or IMAP_PASSWORD and SMTP_PASSWORD)`);
  const key = values.AGENTMAIL_API_KEY || password;
  return { imap: { ...settings.imap, pass: imap }, smtp: { ...settings.smtp, pass: smtp }, ...(settings.agentmail && key ? { key } : {}) };
}

/** The KEY=value lines of an env file. */
function readEnv(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

/** A conversation's key, from its first Message-ID. */
function conversationKey(messageId: string): string {
  return createHash("sha256").update(messageId.trim()).digest("hex").slice(0, 16);
}

/** A Message-ID without its angle brackets, as it goes in an address. */
function bare(messageId: string): string {
  return messageId.trim().replace(/^<|>$/g, "");
}

class EmailChannel implements ChannelAdapter {
  readonly id: string;
  readonly #settings: Settings;
  readonly #env: ChannelEnv;
  readonly #resolver: Resolver | undefined;
  /** The mailbox and AgentMail, with the logins read at the last start. */
  #imap?: Imap;
  #smtp?: Server;
  #agentmail?: AgentMail;
  readonly #stateFile: string;
  #state?: State;
  #sink?: ChannelSink;
  #stopping = new AbortController();
  #watching?: Promise<void>;
  #listening?: Promise<void>;
  /** The emails AgentMail's WebSocket told of, read one after another. */
  #heard: Promise<void> = Promise.resolve();
  /** The UIDs above the cursor that are stored, after a held email, so a read again skips them. */
  readonly #done = new Set<number>();
  /** When each held message was first tried, by UID. */
  readonly #tries = new Map<number, number>();
  /** The email last read for a file, parsed, so the files of one email are read from the server and parsed once. */
  #lastSource?: { key: string; parsed: Promise<ParsedMail> };

  constructor(id: string, settings: Settings, env: ChannelEnv, resolver: Resolver | undefined) {
    this.id = id;
    this.#settings = settings;
    this.#env = env;
    this.#resolver = resolver;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
  }

  /** What the channel keeps, read at the start: a state file that is there but cannot be read fails the start. */
  get #kept(): State {
    if (!this.#state) throw new Error(`channel ${this.id} is not started`);
    return this.#state;
  }

  get me(): PersonInfo {
    return { address: this.person(this.#settings.address), name: this.#env.botName, bot: true };
  }

  // ---- Connect ----

  /**
   * Sign in to SMTP and IMAP, open INBOX, and watch it from where the last run stopped. A login the server refuses
   * fails the start, with the server's words; later failures are logged and tried again.
   */
  async start(sink: ChannelSink): Promise<void> {
    const stopping = new AbortController();
    this.#stopping = stopping;
    this.#sink = sink;
    const login = logins(this.#settings);
    const mailbox = `${this.#settings.address} ${this.#settings.imap.host}`;
    const state = readState(this.#stateFile);
    this.#state = state?.mailbox === mailbox ? state : { mailbox, ids: {}, last: {} };
    const imap = new Imap(login.imap);
    this.#imap = imap;
    this.#smtp = login.smtp;
    const agentmail = this.#settings.agentmail && login.key ? new AgentMail(this.#settings.agentmail, login.key, this.#settings.address) : undefined;
    this.#agentmail = agentmail;
    try {
      await imap.verifySmtp(login.smtp, stopping.signal);
    } catch (error) {
      throw new Error(stopping.signal.aborted ? `channel ${this.id} stopped while it started` : `email: SMTP ${login.smtp.host}: ${errorText(error)}`, { cause: error });
    }
    let first: { resolve: () => void; reject: (error: unknown) => void } | undefined;
    const connected = new Promise<void>((resolve, reject) => (first = { resolve, reject }));
    this.#watching = imap.watch(
      (inbox) => this.#pull(inbox),
      stopping.signal,
      () => {
        first?.resolve();
        first = undefined;
      },
      (error) => {
        if (first) {
          first.reject(error);
          first = undefined;
          stopping.abort();
          return;
        }
        sink.log("email: reading INBOX failed; trying again", { error: errorText(error) });
      },
    );
    // A stop while it connects ends the watch before INBOX opened.
    void this.#watching.then(() => first?.reject(new Error(`channel ${this.id} stopped while it started`)));
    try {
      await connected;
    } catch (error) {
      await this.#watching;
      throw new Error(`email: IMAP ${this.#settings.imap.host}: ${errorText(error)}`, { cause: error });
    }
    if (agentmail) {
      this.#listening = agentmail.listen(
        (messageId, at) => {
          this.#heard = this.#heard
            .then(() => this.#hear(agentmail, messageId, at))
            .catch((error: unknown) => sink.log("email: an email AgentMail told of could not be read; IMAP brings it", { error: agentmail.redact(errorText(error)) }));
        },
        stopping.signal,
        (error) => sink.log("email: AgentMail's WebSocket failed; IMAP still brings new email, a minute later", { error: agentmail.redact(errorText(error)) }),
      );
    }
  }

  /** Store an email AgentMail's WebSocket told of, read through its API, unless IMAP brought it already. */
  async #hear(agentmail: AgentMail, messageId: string, at: number): Promise<void> {
    if (this.#kept.ids[messageId] || this.#stopping.signal.aborted) return;
    const { mail, temporary } = await readMail(await agentmail.source(messageId, this.#stopping.signal), at, this.#resolver);
    // A key DNS did not give now: IMAP brings it, and holds it until DNS answers.
    if (temporary || this.#kept.ids[mail.id]) return;
    const conversation = this.#conversationOf(mail);
    const trim = mail.inReplyTo !== undefined && this.#kept.ids[mail.inReplyTo] !== undefined;
    await this.#sink!.receive(`message:${mail.id}`, { source: "agentmail", conversation, ...(trim ? { trim } : {}), mail } satisfies Raw);
    this.#remember(mail.id, conversation);
    this.#write(this.#kept);
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    const watching = [this.#watching, this.#listening, this.#heard];
    this.#watching = undefined;
    this.#listening = undefined;
    await Promise.all(watching);
  }

  /** The watch reads INBOX from where the last run stopped as soon as it connects. */
  async backfill(): Promise<void> {}

  /**
   * Read INBOX from the cursor and store each new email, in UID order. The first start of a mailbox begins with the
   * email that comes next, not the mailbox's history. An email whose DKIM key could not be looked up is held back,
   * and the cursor waits before it, until DNS answers or an hour has passed; the ones after it are stored meanwhile.
   */
  async #pull(inbox: Inbox): Promise<void> {
    if (this.#kept.uidValidity === undefined) {
      this.#write({ ...this.#kept, uidValidity: inbox.uidValidity, uid: Math.max(0, inbox.uidNext - 1), at: Date.now() });
      return;
    }
    if (this.#kept.uidValidity !== inbox.uidValidity) {
      // The old UIDs mean nothing now. The email of the last day, up to where INBOX ended when the renumbering was
      // seen, is read again, and what the log has is not stored twice; then the cursor goes to that end, so the
      // mailbox's history is not read, and what came after is read as any new email. The cursor moves only when all
      // of it was read: a reading that fails is done again, up to the same end, also after a restart.
      if (this.#kept.renumbered?.uidValidity !== inbox.uidValidity) {
        this.#sink?.log("email: INBOX was renumbered (its UIDVALIDITY changed); reading the email of the last day again");
        const ids = Object.fromEntries(Object.entries(this.#kept.ids).map(([id, [conversation]]) => [id, [conversation] as [string]]));
        this.#write({ ...this.#kept, ids, renumbered: { uidValidity: inbox.uidValidity, uid: Math.max(0, inbox.uidNext - 1) } });
        this.#done.clear();
      }
      const end = this.#kept.renumbered!.uid;
      const again = (await inbox.uidsSince((this.#kept.at ?? Date.now()) - 24 * 60 * 60_000)).filter((uid) => uid <= end);
      for (let i = 0; i < again.length; i += BATCH) {
        for await (const message of inbox.fetch(again.slice(i, i + BATCH))) await this.#take(message, inbox.uidValidity, true);
        this.#write(this.#kept);
      }
      const { renumbered: _, ...rest } = this.#kept;
      this.#write({ ...rest, uidValidity: inbox.uidValidity, uid: end });
    }
    const uids = (await inbox.uidsFrom((this.#kept.uid ?? 0) + 1)).filter((uid) => !this.#done.has(uid));
    let held = false;
    for (let i = 0; i < uids.length; i += BATCH) {
      let next = this.#kept;
      for await (const message of inbox.fetch(uids.slice(i, i + BATCH))) {
        const outcome = await this.#take(message, inbox.uidValidity);
        if (outcome === "held") held = true;
        else if (!held) next = { ...this.#kept, uid: message.uid, at: Math.max(next.at ?? 0, message.at) };
      }
      this.#write(held ? this.#kept : { ...this.#kept, uid: next.uid ?? this.#kept.uid, at: next.at ?? this.#kept.at });
      // What is below the cursor is not read again; only what came after a held email is remembered as done.
      for (const uid of this.#done) if (uid <= (this.#kept.uid ?? 0)) this.#done.delete(uid);
    }
  }

  /** Store one email from INBOX, unless it waits for DNS. again: read after INBOX was renumbered, below the cursor. */
  async #take(fetched: Fetched, uidValidity: number, again = false): Promise<"stored" | "held"> {
    const key = fetched.uid;
    // Of an email too large to read, only its header came.
    const { mail, temporary } = fetched.large ? { mail: await readLarge(fetched.source, fetched.at, fetched.large), temporary: false } : await readMail(fetched.source, fetched.at, this.#resolver);
    if (temporary && !again) {
      const first = this.#tries.get(key) ?? Date.now();
      this.#tries.set(key, first);
      if (Date.now() - first < HOLD_MS) {
        this.#sink?.log("email: a DKIM key could not be looked up; the email waits and is read again", { uid: fetched.uid });
        return "held";
      }
    }
    const conversation = this.#conversationOf(mail);
    // Stored already: AgentMail's WebSocket told of it, or it is the bot's own, copied to the bot. Only its UID is new,
    // and it does not become the conversation's newest again.
    const known = this.#kept.ids[mail.id] !== undefined;
    if (!known) {
      const trim = mail.inReplyTo !== undefined && this.#kept.ids[mail.inReplyTo] !== undefined;
      const raw: Raw = { source: "inbox", uidValidity, uid: fetched.uid, conversation, ...(trim ? { trim } : {}), mail };
      await this.#sink!.receive(`message:${mail.id}`, raw);
    }
    this.#remember(mail.id, conversation, fetched.uid, !known);
    if (!again) this.#done.add(key);
    this.#tries.delete(key);
    return "stored";
  }

  /**
   * The conversation an email belongs to: its own, when the channel saw it before; else its parent's (In-Reply-To),
   * else that of the newest earlier email it names (References); else a new one, named after the first email of the
   * chain it names, so replies that come before their parent still meet.
   */
  #conversationOf(mail: Mail): string {
    const known = (id: string | undefined) => (id === undefined ? undefined : this.#kept.ids[id]?.[0]);
    return (
      known(mail.id) ??
      known(mail.inReplyTo) ??
      [...mail.references].reverse().map(known).find((conversation) => conversation !== undefined) ??
      conversationKey(mail.references[0] ?? mail.inReplyTo ?? mail.id)
    );
  }

  /** Note an email's conversation and its UID in INBOX (a UID known before stays), and that it is the conversation's newest. */
  #remember(id: string, conversation: string, uid?: number, newest = true): void {
    const ids = { ...this.#kept.ids };
    const before = ids[id]?.[1];
    delete ids[id];
    ids[id] = (uid ?? before) === undefined ? [conversation] : [conversation, (uid ?? before)!];
    const keys = Object.keys(ids);
    if (keys.length > MAX_IDS) for (const old of keys.slice(0, keys.length - MAX_IDS + 1_000)) delete ids[old];
    const last = { ...this.#kept.last };
    if (newest) {
      delete last[conversation];
      last[conversation] = id;
    }
    for (const [each, head] of Object.entries(last)) if (!ids[head]) delete last[each];
    this.#state = { ...this.#kept, ids, last };
  }

  #write(state: State): void {
    writeState(this.#stateFile, state);
    this.#state = state;
  }

  // ---- Addresses ----

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "conversation" in parsed ? this.place(parsed.conversation) : undefined;
  }

  place(conversation: string): Address {
    return `${this.id}:#${conversation}`;
  }

  message(conversation: string, messageId: string): Address {
    return `${this.id}:#${conversation}/${bare(messageId)}`;
  }

  person(address: string, verified = true): Address {
    return `${this.id}:${verified ? "@" : "unverified:"}${address.toLowerCase()}`;
  }

  #parse(address: Address): { conversation: string; message?: string } | { email: string } {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#([0-9a-f]{16})(?:\/(.+))?$/.exec(rest);
    if (place) return { conversation: place[1]!, ...(place[2] ? { message: `<${place[2]}>` } : {}) };
    const person = /^(?:@|unverified:)([^@\s]+@[^@\s]+)$/.exec(rest);
    if (person) return { email: person[1]!.toLowerCase() };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  /** The bot's own address, also with a "+tag" after its local part. */
  #isMe(address: string | undefined): boolean {
    if (!address) return false;
    const [local, domain] = address.toLowerCase().split("@");
    const [myLocal, myDomain] = this.#settings.address.split("@");
    return domain === myDomain && (local === myLocal || local?.startsWith(`${myLocal}+`) === true);
  }

  // ---- Translate ----

  async translate(value: unknown): Promise<Happening[]> {
    const raw = value as Raw;
    const m = raw.mail;
    // Only what the bot sent: anyone can write the bot's address in From.
    const fromMe = raw.source === "sent";
    const others = new Set([m.from, ...(m.replyTo ?? []), ...m.to, ...m.cc].flatMap((each) => (each && !this.#isMe(each.address) ? [each.address] : [])));
    const person: PersonInfo = fromMe
      ? this.me
      : {
          address: this.person(m.from?.address ?? "unknown@invalid", this.#verified(m)),
          ...(m.from?.name ? { name: m.from.name, realName: m.from.name } : {}),
          ...(m.automatic ? { bot: true } : {}),
        };
    const head = [`Subject: ${m.subject}`];
    if (m.to.length) head.push(`To: ${people(m.to)}`);
    if (m.cc.length) head.push(`Cc: ${people(m.cc)}`);
    if (m.bcc?.length) head.push(`Bcc: ${people(m.bcc)}`);
    if (m.replyTo?.length && !(m.replyTo.length === 1 && m.replyTo[0]!.address === m.from?.address)) head.push(`Reply-To: ${people(m.replyTo)}`);
    if (m.automatic) head.push(m.automatic);
    const trimmed = raw.source !== "sent" && raw.trim ? withoutQuote(m.text) : { text: m.text };
    // An email with only an HTML part: the bot opens the part, a file of the message, when it wants to read it.
    let body = !trimmed.text.trim() && m.files.some((file) => file.index === "html") ? `(This email has no plain text part; its HTML part is the file ${HTML_FILE}.)` : trimmed.text;
    if (trimmed.quote) body += "\n\n(The quoted earlier email of this conversation is left out.)";
    if (m.cut) body += `\n\n(Cut here: the email's text has ${m.cut} characters.)`;
    if (m.refused?.length) body += `\n\n(The SMTP server refused this email for ${m.refused.join(", ")}; the others got it.)`;
    const files: FileInfo[] = m.files.map((file) => ({
      ...(file.name ? { name: file.name } : {}),
      ...(file.type ? { type: file.type } : {}),
      size: file.size,
      ...(raw.source === "inbox"
        ? { url: `imaps://${this.#settings.imap.host}/INBOX;UIDVALIDITY=${raw.uidValidity};UID=${raw.uid}#${file.index}` }
        : raw.source === "agentmail" && this.#agentmail
          ? { url: `${this.#agentmail.messageUrl(m.id)}/raw#${file.index}` }
          : {}),
    }));
    const { text: _text, ...kept } = m;
    const name = conversationName(m.subject);
    return [
      {
        kind: "message",
        at: m.at,
        place: { address: this.place(raw.conversation), kind: others.size <= 1 ? "dm" : "group" },
        ...(name ? { placeName: name } : {}),
        message: this.message(raw.conversation, m.id),
        ...(m.inReplyTo ? { replyTo: this.message(raw.conversation, m.inReplyTo) } : {}),
        person,
        fromMe,
        mentionsMe: !fromMe && m.to.some((each) => this.#isMe(each.address)),
        text: `${head.join("\n")}\n\n${body}`,
        ...(files.length ? { files } : {}),
        ...(raw.source === "sent" && raw.sendId ? { sendId: raw.sendId } : {}),
        raw: { ...kept, ...(raw.source === "inbox" ? { uidValidity: raw.uidValidity, uid: raw.uid } : {}) },
      },
    ];
  }

  /**
   * Whether the email is from who its From says: a DKIM signature that passed, of From's own domain (DMARC's
   * alignment), that covers From and the header that names the bot (To or Cc). So no one can write as someone else,
   * nor send the bot a signed email that person sent to others, or to the bot in Bcc.
   */
  #verified(m: Mail): boolean {
    if (m.repeated) return false;
    const headers = [...(m.to.some((each) => this.#isMe(each.address)) ? ["to"] : []), ...(m.cc.some((each) => this.#isMe(each.address)) ? ["cc"] : [])];
    return (m.signatures ?? []).some(
      (signature) => signature.result === "pass" && signature.aligned && signature.signed.includes("from") && headers.some((header) => signature.signed.includes(header)),
    );
  }

  // ---- Send ----

  checkText(_to: Address, text: string): string | undefined {
    return text.trim() ? undefined : "An email needs some text.";
  }

  /**
   * A send to a conversation answers its newest email, and one to a message answers that email, to all: to its sender
   * (or Reply-To), with everyone else it was to and copied to, in the same conversation. A send to a person starts a
   * new email to them, whose subject is the text's first line.
   */
  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const target = this.#parse(to);
    const ownId = this.#ownId(sendId);
    if ("email" in target) {
      const lines = text.trim().split("\n");
      const subject = lines[0]!.replace(/^#+\s*|^subject\s*[:：]\s*/i, "").trim();
      const rest = lines.slice(1).join("\n").trim();
      return this.#deliver({ to: [{ address: target.email }], cc: [], subject, text: rest || text.trim(), messageId: ownId, sendId, conversation: conversationKey(ownId) });
    }
    const head = await this.#head(target.conversation, target.message);
    const { to: recipients, cc } = this.#replyAll(head);
    return this.#deliver({
      to: recipients,
      cc,
      subject: replySubject(head.subject),
      text,
      messageId: ownId,
      sendId,
      conversation: target.conversation,
      inReplyTo: head.id,
      references: [...head.references.filter((id) => id !== head.id).slice(-30), head.id],
    });
  }

  /** The Message-ID of the email of a send ID: the same for the send again after a crash. */
  #ownId(sendId: string): string {
    return `<${createHash("sha256").update(sendId).digest("hex").slice(0, 24)}.pots@${this.#settings.address.split("@")[1]}>`;
  }

  /** The email a reply in this conversation answers: this one, or the conversation's newest (the channel's, else the log's). */
  async #head(conversation: string, messageId?: string): Promise<Mail> {
    let address = messageId ? this.message(conversation, messageId) : this.#kept.last[conversation] ? this.message(conversation, this.#kept.last[conversation]!) : undefined;
    address ??= await this.#sink?.newestMessage(this.place(conversation)).catch(() => undefined);
    if (!address) throw new Error(`The channel knows no email of the conversation ${this.place(conversation)}; answer one of its messages, or send to the person.`);
    const id = (this.#parse(address) as { message?: string }).message ?? "";
    const raws = (await this.#sink?.logged(address).catch(() => [])) ?? [];
    const logged = raws.find((raw): raw is Mail => typeof raw === "object" && raw !== null && (raw as Mail).id === id);
    if (logged) return logged;
    // Not in the log (an email the log keeps no text of): its header, from INBOX by its UID, if it is still that email.
    const entry = this.#kept.ids[id];
    // While INBOX is read again after a renumbering, the UIDs kept are the new ones.
    const uidValidity = this.#kept.renumbered?.uidValidity ?? this.#kept.uidValidity;
    if (entry?.[1] !== undefined && uidValidity !== undefined && this.#imap) {
      const header = await this.#imap.header(uidValidity, entry[1]);
      if (header && messageIdOf(header) === id) return readHead(header, Date.now());
    }
    throw new Error(`The channel cannot find the email ${id}: it is not in the log, nor in INBOX by its UID.`);
  }

  /** To and Cc of an answer to all, as email clients make them. */
  #replyAll(head: Mail): { to: Mailbox[]; cc: Mailbox[] } {
    const notMe = (list: readonly Mailbox[]) => list.filter((each) => !this.#isMe(each.address));
    let to: Mailbox[];
    let cc: Mailbox[];
    if (head.from && this.#isMe(head.from.address)) {
      to = notMe(head.to);
      cc = notMe(head.cc);
    } else {
      to = notMe(head.replyTo?.length ? head.replyTo : head.from ? [head.from] : []);
      const taken = new Set(to.map((each) => each.address));
      cc = notMe([...head.to, ...head.cc]).filter((each) => !taken.has(each.address) && taken.add(each.address));
    }
    if (to.length === 0) [to, cc] = [cc, []];
    if (to.length === 0) throw new Error(`The email ${head.id} names no one but the bot to answer.`);
    return { to, cc };
  }

  /**
   * Build the email with nodemailer's composer and send it through SMTP. The channel never writes to the mailbox:
   * findSent finds the email in Sent only where the server keeps a copy there. The bot's signature goes under the text,
   * after "-- ", unless the text ends with it already.
   */
  async #deliver(out: {
    to: Mailbox[];
    cc: Mailbox[];
    bcc?: Mailbox[];
    subject: string;
    text: string;
    html?: string;
    messageId: string;
    sendId?: string;
    conversation: string;
    inReplyTo?: string;
    references?: string[];
    replyTo?: Mailbox[];
    headers?: Record<string, string>;
    attachments?: Record<string, unknown>[];
    signature?: boolean;
  }): Promise<SentMessage> {
    const settings = this.#settings;
    const signature = out.signature === false || !settings.signature || out.text.trimEnd().endsWith(settings.signature) ? undefined : settings.signature;
    const from = { address: settings.address, name: settings.name ?? this.#env.botName };
    const composer = new MailComposer({
      from,
      to: out.to,
      cc: out.cc,
      ...(out.bcc?.length ? { bcc: out.bcc } : {}),
      ...(out.replyTo?.length ? { replyTo: out.replyTo } : {}),
      subject: out.subject,
      text: plainOf(out.text, signature),
      html: out.html ?? htmlOf(out.text, signature),
      messageId: out.messageId,
      ...(out.inReplyTo ? { inReplyTo: out.inReplyTo } : {}),
      ...(out.references?.length ? { references: out.references } : {}),
      headers: { ...out.headers, ...(out.sendId ? { "X-Pots-Send-Id": out.sendId } : {}) },
      ...(out.attachments?.length ? { attachments: out.attachments } : {}),
      date: new Date(),
    } as ConstructorParameters<typeof MailComposer>[0]);
    const source = await composer.compile().build();
    if (!this.#imap || !this.#smtp) throw new Error(`channel ${this.id} is not started`);
    await this.#sink?.sending(this.place(out.conversation));
    const recipients = [...out.to, ...out.cc, ...(out.bcc ?? [])].map((each) => each.address);
    const { serverId, refused } = await this.#imap.send(this.#smtp, source, { from: settings.address, to: recipients });
    if (refused.length) this.#sink?.log("email: the SMTP server refused some recipients", { refused: refused.length });
    const id = serverId ?? out.messageId;
    this.#remember(out.messageId, out.conversation);
    if (id !== out.messageId) this.#remember(id, out.conversation);
    this.#write(this.#kept);
    const mail: Mail = {
      id,
      at: Date.now(),
      from: { address: settings.address, name: from.name },
      to: out.to,
      cc: out.cc,
      ...(out.bcc?.length ? { bcc: out.bcc } : {}),
      ...(out.replyTo?.length ? { replyTo: out.replyTo } : {}),
      subject: out.subject,
      ...(out.inReplyTo ? { inReplyTo: out.inReplyTo } : {}),
      references: out.references ?? [],
      text: plainOf(out.text, signature),
      files: (out.attachments ?? []).map((file, index) => ({
        index,
        ...(typeof file.filename === "string" ? { name: file.filename } : typeof file.path === "string" ? { name: file.path.split(/[\\/]/).pop()! } : {}),
        ...(typeof file.contentType === "string" ? { type: file.contentType } : {}),
        size: typeof file.path === "string" && existsSync(file.path) ? readFileSync(file.path).length : typeof file.content === "string" ? Buffer.byteLength(file.content) : 0,
      })),
      ...(refused.length ? { refused } : {}),
    };
    return { message: this.message(out.conversation, id), place: this.place(out.conversation), raw: { source: "sent", ...(out.sendId ? { sendId: out.sendId } : {}), conversation: out.conversation, mail } satisfies Raw };
  }

  /** The email with this send ID in Sent, sent since `since`: what a send that a crash cut off did, as Sent keeps it. */
  async findSent(to: Address, sendId: string, since: number): Promise<SentMessage | undefined> {
    if (!this.#imap) throw new Error(`channel ${this.id} is not started`);
    const ownId = this.#ownId(sendId);
    const source = await this.#imap.findSent(sendId, ownId, since);
    if (!source) return undefined;
    const { mail: found } = await readMail(source, Date.now(), this.#resolver, true);
    const target = this.#parse(to);
    const conversation = "conversation" in target ? target.conversation : conversationKey(ownId);
    this.#remember(ownId, conversation);
    if (found.id !== ownId) this.#remember(found.id, conversation);
    this.#write(this.#kept);
    const { signatures: _signatures, ...mail } = found;
    return { message: this.message(conversation, mail.id), place: this.place(conversation), raw: { source: "sent", sendId, conversation, mail } satisfies Raw };
  }

  async react(): Promise<void> {
    throw new Error("Email has no reactions.");
  }

  /**
   * call("send", params): an email with nodemailer's message fields: to, cc, bcc (addresses, or this channel's person
   * addresses), subject, text (Markdown, also made the HTML part), html, attachments ({ path } of a local file, or
   * { filename, content }), replyTo, headers; inReplyTo, a message address or Message-ID, makes it an answer to that
   * email, by default to all of it. It is logged as the bot's own.
   */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method !== "send") throw new Error(`The email channel's call takes "send", with nodemailer's message fields (to, cc, bcc, subject, text, html, attachments, inReplyTo, replyTo, headers); not ${JSON.stringify(method)}.`);
    const mailboxes = (value: unknown, field: string): Mailbox[] => {
      const entries = value === undefined ? [] : Array.isArray(value) ? value : [value];
      return entries.flatMap((entry): Mailbox[] => {
        if (typeof entry === "object" && entry !== null && typeof (entry as Mailbox).address === "string") {
          return [{ address: (entry as Mailbox).address.toLowerCase(), ...((entry as Mailbox).name ? { name: (entry as Mailbox).name! } : {}) }];
        }
        if (typeof entry !== "string") throw new Error(`"${field}" takes addresses`);
        return entry
          .split(",")
          .map((each) => each.trim())
          .filter(Boolean)
          .map((each) => {
            if (this.owns(each)) {
              const parsed = this.#parse(each);
              if ("email" in parsed) return { address: parsed.email };
              throw new Error(`"${field}": ${each} is not a person`);
            }
            const named = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(each);
            if (named) return { address: named[2]!.toLowerCase(), ...(named[1]!.replace(/^"|"$/g, "").trim() ? { name: named[1]!.replace(/^"|"$/g, "").trim() } : {}) };
            if (!/^[^@\s]+@[^@\s]+$/.test(each)) throw new Error(`"${field}": ${JSON.stringify(each)} is not an email address`);
            return { address: each.toLowerCase() };
          });
      });
    };
    let to = mailboxes(params.to, "to");
    let cc = mailboxes(params.cc, "cc");
    const bcc = mailboxes(params.bcc, "bcc");
    const text = typeof params.text === "string" ? params.text : "";
    const html = typeof params.html === "string" ? params.html : undefined;
    if (!text.trim() && !html) throw new Error('call("send") needs "text" (Markdown) or "html"');
    const messageId = `<${randomBytes(12).toString("hex")}.pots@${this.#settings.address.split("@")[1]}>`;
    let conversation = conversationKey(messageId);
    let subject = typeof params.subject === "string" ? params.subject : undefined;
    let inReplyTo: string | undefined;
    let references: string[] | undefined;
    if (params.inReplyTo !== undefined) {
      if (typeof params.inReplyTo !== "string") throw new Error('"inReplyTo" takes a message address or a Message-ID');
      let id = params.inReplyTo.trim();
      if (this.owns(id)) {
        const parsed = this.#parse(id);
        if (!("conversation" in parsed)) throw new Error('"inReplyTo" takes a message, not a person');
        conversation = parsed.conversation;
        id = parsed.message ?? "";
      } else {
        id = id.startsWith("<") ? id : `<${id}>`;
        conversation = this.#kept.ids[id]?.[0] ?? conversationKey(id);
      }
      const head = await this.#head(conversation, id || undefined);
      inReplyTo = head.id;
      references = [...head.references.filter((each) => each !== head.id).slice(-30), head.id];
      subject ??= replySubject(head.subject);
      if (to.length === 0 && cc.length === 0 && bcc.length === 0) ({ to, cc } = this.#replyAll(head));
    }
    if (to.length + cc.length + bcc.length === 0) throw new Error('call("send") needs "to" (or "cc" or "bcc"), or "inReplyTo" to answer all of an email');
    if (subject === undefined) throw new Error('call("send") needs "subject" for a new email');
    const attachments = (Array.isArray(params.attachments) ? params.attachments : params.attachments === undefined ? [] : [params.attachments]).map((file) => {
      if (typeof file !== "object" || file === null) throw new Error('"attachments" takes { "path": "/full/path" } or { "filename": "…", "content": "…" }');
      const entry = { ...(file as Record<string, unknown>) };
      if (typeof entry.path === "string") {
        const path = expandHome(entry.path);
        if (!isAbsolute(path) || !existsSync(path)) throw new Error(`attachment ${JSON.stringify(entry.path)}: no such file (give a full local path)`);
        entry.path = path;
      }
      return entry;
    });
    const headers = typeof params.headers === "object" && params.headers !== null ? (params.headers as Record<string, string>) : undefined;
    const sent = await this.#deliver({
      to,
      cc,
      bcc,
      subject,
      text: text || html!.replace(/<[^>]+>/g, " "),
      ...(html ? { html } : {}),
      messageId,
      conversation,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references ? { references } : {}),
      ...(params.replyTo !== undefined ? { replyTo: mailboxes(params.replyTo, "replyTo") } : {}),
      ...(headers ? { headers } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(params.signature === false ? { signature: false } : {}),
    });
    const mail = (sent.raw as Raw).mail;
    await this.#sink?.receive(`call:${mail.id}`, sent.raw).catch((error: unknown) => this.#sink?.log("email: sent email not stored", { error: errorText(error) }));
    return {
      message: sent.message,
      place: sent.place,
      messageId: mail.id,
      to: mail.to,
      cc: mail.cc,
      ...(mail.bcc ? { bcc: mail.bcc } : {}),
      subject: mail.subject,
      ...(mail.refused ? { refused: mail.refused, note: "The SMTP server refused the email for these recipients; the others got it." } : {}),
    };
  }

  /**
   * A file of an email (an attachment, or its HTML part), by the URL translate gave it: the email is read again, from
   * INBOX by its UID (imaps://…), or through AgentMail's API (…/raw), and the file taken from it. The files of one
   * email, also asked for at once, read and parse it once.
   */
  async fetchFile(file: FileInfo, signal?: AbortSignal): Promise<Uint8Array> {
    const url = file.url ?? "";
    const imap = /^imaps:\/\/[^/]+\/INBOX;UIDVALIDITY=(\d+);UID=(\d+)#(\d+|html)$/.exec(url);
    const agentmail = this.#agentmail && url.startsWith(this.#agentmail.messageUrl("")) ? /^(.*)\/raw#(\d+|html)$/.exec(url) : null;
    if (!imap && !agentmail) throw new Error(`not a file of this mailbox's email: ${url}`);
    const key = imap ? `${imap[1]}:${imap[2]}` : agentmail![1]!;
    if (this.#lastSource?.key !== key) {
      if (imap && !this.#imap) throw new Error(`channel ${this.id} is not started`);
      const source = imap
        ? this.#imap!.source(Number(imap[1]), Number(imap[2]))
        : this.#agentmail!.source(decodeURIComponent(agentmail![1]!.slice(this.#agentmail!.messageUrl("").length)), signal);
      const entry = { key, parsed: source.then(parse) };
      // A read or parse that failed is not kept: the next try reads again.
      entry.parsed.catch(() => {
        if (this.#lastSource === entry) this.#lastSource = undefined;
      });
      this.#lastSource = entry;
    }
    const index = imap ? imap[3]! : agentmail![2]!;
    return fileOf(await this.#lastSource.parsed, index === "html" ? index : Number(index));
  }
}

function people(list: readonly Mailbox[]): string {
  return list.map((each) => (each.name ? `${each.name} <${each.address}>` : each.address)).join(", ");
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const response = (error as { responseText?: string; response?: string }).responseText ?? (error as { response?: string }).response;
  return response && !error.message.includes(response) ? `${error.message} (${response})` : error.message;
}

/** The state file, or undefined when there is none; one that cannot be read fails, so no downtime email is skipped. */
function readState(file: string): State | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    return {
      ...(typeof value.mailbox === "string" ? { mailbox: value.mailbox } : {}),
      ...(typeof value.uidValidity === "number" ? { uidValidity: value.uidValidity } : {}),
      ...(typeof value.uid === "number" ? { uid: value.uid } : {}),
      ...(typeof value.at === "number" ? { at: value.at } : {}),
      ...(typeof value.renumbered?.uidValidity === "number" && typeof value.renumbered.uid === "number" ? { renumbered: { uidValidity: value.renumbered.uidValidity, uid: value.renumbered.uid } } : {}),
      ids: value.ids && typeof value.ids === "object" ? value.ids : {},
      last: value.last && typeof value.last === "object" ? value.last : {},
    };
  } catch (error) {
    throw new Error(`email: cannot read ${file} (${error instanceof Error ? error.message : String(error)}); fix or delete it (deleting it skips the email that came while the bot was down)`, { cause: error });
  }
}

/** Written whole, to a part file first, so a crash leaves the old file or the new one. Only this user reads it. */
function writeState(file: string, state: State): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const part = `${file}.${randomBytes(6).toString("hex")}.part`;
  try {
    writeFileSync(part, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}
