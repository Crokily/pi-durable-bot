import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import MailComposer from "nodemailer/lib/mail-composer";
import type { ParsedMail } from "mailparser";
import type { Address, AutomaticLine, ChannelAdapter, ChannelConfig, ChannelEnv, ChannelSink, FileInfo, Happening, PersonInfo, SentMessage } from "../../core/channel.ts";
import { expandHome, writeState } from "../../core/env-file.ts";
import { AgentMail, type AgentMailHosts, agentMailHosts } from "./agentmail.ts";
import { Imap, type Inbox, type Fetched, type Server } from "./imap.ts";
import addressparser from "nodemailer/lib/addressparser";
import { bodyHash, conversationName, fileOf, HTML_FILE, htmlOf, type Mail, type Mailbox, parse, plainAddress, plainOf, type QuoteSource, readLarge, readMail, replySubject, type Resolver, withoutQuote } from "./mail.ts";

type Raw =
  | { source: "inbox"; uidValidity: number; uid: number; conversation: string; trim?: boolean | QuoteSource; mail: Mail }
  | { source: "agentmail"; conversation: string; trim?: boolean | QuoteSource; mail: Mail }
  | { source: "sent"; sendId?: string; conversation: string; mail: Mail };

interface State {
  mailbox?: string;
  uidValidity?: number;
  uid?: number;
  at?: number;
  renumbered?: { uidValidity: number; uid: number };
  ids: Record<string, [string, number?]>;
  key?: string;
  keyAt?: number;
}

const MAX_IDS = 10_000;
const HOLD_MS = 60 * 60_000;
const BATCH = 10;
const STARTTLS_PORTS = [143, 587, 25, 2525];

type Place = Omit<Server, "pass">;

interface Settings {
  readonly address: string;
  readonly name?: string;
  readonly signature?: string;
  readonly imap: Place;
  readonly smtp: Place;
  readonly secrets: string;
  readonly agentmail?: AgentMailHosts;
}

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
      secure: !STARTTLS_PORTS.includes(portNumber),
      user: typeof user === "string" && user.trim() ? user.trim() : address,
      ...(tls === false ? { plain: true } : {}),
    };
  };
  const signature = config.signature;
  if (signature !== undefined && typeof signature !== "string") fail('"signature" must be text (Markdown): what goes after "-- " under each email');
  const name = config.name;
  if (name !== undefined && typeof name !== "string") fail('"name" must be the name people see on the bot\'s email');
  const imap = server("imap", 993);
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

function readEnv(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

function conversationKey(messageId: string): string {
  return createHash("sha256").update(messageId.trim()).digest("hex").slice(0, 16);
}

function bare(messageId: string): string {
  return messageId.trim().replace(/^<|>$/g, "");
}

class EmailChannel implements ChannelAdapter {
  readonly id: string;
  readonly #settings: Settings;
  readonly #env: ChannelEnv;
  readonly #resolver: Resolver | undefined;
  #imap?: Imap;
  #smtp?: Server;
  #agentmail?: AgentMail;
  readonly #stateFile: string;
  #state?: State;
  #sink?: ChannelSink;
  #stopping = new AbortController();
  #watching?: Promise<void>;
  #listening?: Promise<void>;
  #heard: Promise<void> = Promise.resolve();
  readonly #storedAboveCursor = new Set<number>();
  readonly #heldSince = new Map<number, number>();
  readonly #turns = new Map<string, Promise<void>>();
  #lastSource?: { key: string; parsed: Promise<ParsedMail> };

  constructor(id: string, settings: Settings, env: ChannelEnv, resolver: Resolver | undefined) {
    this.id = id;
    this.#settings = settings;
    this.#env = env;
    this.#resolver = resolver;
    this.#stateFile = join(env.botDir, "channels", `${id}.json`);
  }

  get #kept(): State {
    if (!this.#state) throw new Error(`channel ${this.id} is not started`);
    return this.#state;
  }

  get me(): PersonInfo {
    return { address: this.person(this.#settings.address), name: this.#env.botName, bot: true };
  }

  async start(sink: ChannelSink): Promise<void> {
    const stopping = new AbortController();
    this.#stopping = stopping;
    this.#sink = sink;
    const login = logins(this.#settings);
    const mailbox = `${this.#settings.address} ${this.#settings.imap.host}`;
    const state = readState(this.#stateFile);
    const kept = state?.mailbox === mailbox ? state : { mailbox, ids: {} };
    const fresh = !kept.key;
    this.#state = fresh ? { ...kept, key: randomBytes(32).toString("hex"), keyAt: Date.now() } : kept;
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
    void this.#watching.then(() => first?.reject(new Error(`channel ${this.id} stopped while it started`)));
    try {
      await connected;
    } catch (error) {
      await this.#watching;
      throw new Error(`email: IMAP ${this.#settings.imap.host}: ${errorText(error)}`, { cause: error });
    }
    if (fresh || state?.mailbox !== mailbox) this.#write(this.#kept);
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

  async #hear(agentmail: AgentMail, messageId: string, at: number): Promise<void> {
    if (this.#kept.ids[messageId] || this.#stopping.signal.aborted) return;
    const { mail, dkimTempError } = await readMail(await agentmail.source(messageId, this.#stopping.signal), at, this.#resolver);
    if (dkimTempError || this.#kept.ids[mail.id]) return;
    const conversation = this.#conversationOf(mail);
    const trim = await this.#quoteOf(mail, conversation);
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

  async backfill(): Promise<void> {}

  async #pull(inbox: Inbox): Promise<void> {
    if (this.#kept.uidValidity === undefined) {
      this.#write({ ...this.#kept, uidValidity: inbox.uidValidity, uid: Math.max(0, inbox.uidNext - 1), at: Date.now() });
      return;
    }
    if (this.#kept.uidValidity !== inbox.uidValidity) {
      if (this.#kept.renumbered?.uidValidity !== inbox.uidValidity) {
        this.#sink?.log("email: INBOX was renumbered (its UIDVALIDITY changed); reading the email of the last day again");
        const ids = Object.fromEntries(Object.entries(this.#kept.ids).map(([id, [conversation]]) => [id, [conversation] as [string]]));
        this.#write({ ...this.#kept, ids, renumbered: { uidValidity: inbox.uidValidity, uid: Math.max(0, inbox.uidNext - 1) } });
        this.#storedAboveCursor.clear();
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
    const uids = (await inbox.uidsFrom((this.#kept.uid ?? 0) + 1)).filter((uid) => !this.#storedAboveCursor.has(uid));
    let held = false;
    for (let i = 0; i < uids.length; i += BATCH) {
      let next = this.#kept;
      for await (const message of inbox.fetch(uids.slice(i, i + BATCH))) {
        const outcome = await this.#take(message, inbox.uidValidity);
        if (outcome === "held") held = true;
        else if (!held) next = { ...this.#kept, uid: message.uid, at: Math.max(next.at ?? 0, message.at) };
      }
      this.#write(held ? this.#kept : { ...this.#kept, uid: next.uid ?? this.#kept.uid, at: next.at ?? this.#kept.at });
      for (const uid of this.#storedAboveCursor) if (uid <= (this.#kept.uid ?? 0)) this.#storedAboveCursor.delete(uid);
    }
  }

  async #take(fetched: Fetched, uidValidity: number, again = false): Promise<"stored" | "held"> {
    const key = fetched.uid;
    const { mail, dkimTempError } = fetched.large ? { mail: await readLarge(fetched.source, fetched.at, fetched.large), dkimTempError: false } : await readMail(fetched.source, fetched.at, this.#resolver);
    if (dkimTempError && !again) {
      const first = this.#heldSince.get(key) ?? Date.now();
      this.#heldSince.set(key, first);
      if (Date.now() - first < HOLD_MS) {
        this.#sink?.log("email: a DKIM key could not be looked up; the email waits and is read again", { uid: fetched.uid });
        return "held";
      }
    }
    const conversation = this.#conversationOf(mail);
    const known = this.#kept.ids[mail.id] !== undefined;
    if (!known) {
      const trim = await this.#quoteOf(mail, conversation);
      const raw: Raw = { source: "inbox", uidValidity, uid: fetched.uid, conversation, ...(trim ? { trim } : {}), mail };
      await this.#sink!.receive(`message:${mail.id}`, raw);
    }
    this.#remember(mail.id, conversation, fetched.uid);
    if (!again) this.#storedAboveCursor.add(key);
    this.#heldSince.delete(key);
    return "stored";
  }

  #conversationOf(mail: Mail): string {
    const known = (id: string | undefined) => (id === undefined ? undefined : this.#kept.ids[id]?.[0]);
    return (
      known(mail.id) ??
      known(mail.inReplyTo) ??
      [...mail.references].reverse().map(known).find((conversation) => conversation !== undefined) ??
      conversationKey(mail.references[0] ?? mail.inReplyTo ?? mail.id)
    );
  }

  #remember(id: string, conversation: string, uid?: number): void {
    const ids = { ...this.#kept.ids };
    const before = ids[id]?.[1];
    delete ids[id];
    ids[id] = (uid ?? before) === undefined ? [conversation] : [conversation, (uid ?? before)!];
    const keys = Object.keys(ids);
    if (keys.length > MAX_IDS) for (const old of keys.slice(0, keys.length - MAX_IDS + 1_000)) delete ids[old];
    this.#state = { ...this.#kept, ids };
  }

  #write(state: State): void {
    writeState(this.#stateFile, state);
    this.#state = state;
  }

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

  #isMe(address: string | undefined): boolean {
    if (!address) return false;
    const [local, domain] = address.toLowerCase().split("@");
    const [myLocal, myDomain] = this.#settings.address.split("@");
    return domain === myDomain && (local === myLocal || local?.startsWith(`${myLocal}+`) === true);
  }

  async translate(value: unknown): Promise<Happening[]> {
    const raw = value as Raw;
    const m = raw.mail;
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
    const trimmed = raw.source !== "sent" && raw.trim ? withoutQuote(m.text, raw.trim === true ? undefined : raw.trim) : { text: m.text };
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
        raw: { ...kept, bodyHash: bodyHash(m.text), ...(raw.source === "inbox" ? { uidValidity: raw.uidValidity, uid: raw.uid } : {}) },
      },
    ];
  }

  #verified(m: Mail): boolean {
    if (m.repeated) return false;
    const headers = [...(m.to.some((each) => this.#isMe(each.address)) ? ["to"] : []), ...(m.cc.some((each) => this.#isMe(each.address)) ? ["cc"] : [])];
    return (m.signatures ?? []).some(
      (signature) => signature.result === "pass" && signature.aligned && signature.signed.includes("from") && headers.some((header) => signature.signed.includes(header)),
    );
  }

  async checkText(to: Address, text: string, line?: AutomaticLine): Promise<string | undefined> {
    if (!text.trim()) return "An email needs some text.";
    const target = this.#parse(to);
    if ("email" in target) return plainAddress(target.email) ? undefined : `${to} is not one email address.`;
    if (!line) {
      return `An email goes to the people you name. Answer with call("${this.id}", "send", { inReplyTo: "<message address>", to, cc, text }); the result lists whom it went to. send to ${this.id}:@<address> starts a new email.`;
    }
    const answer = await this.#autoReplyTo(line.answering);
    return "why" in answer ? `No automatic reply to ${line.answering}: ${answer.why}.` : undefined;
  }

  async send(to: Address, text: string, sendId: string, line?: AutomaticLine): Promise<SentMessage> {
    const target = this.#parse(to);
    const ownId = this.#ownId(sendId);
    if ("email" in target) {
      const address = plainAddress(target.email);
      if (!address) throw new Error(`${to} is not one email address.`);
      const lines = text.trim().split("\n");
      const subject = lines[0]!.replace(/^#+\s*|^subject\s*[:：]\s*/i, "").trim();
      const rest = lines.slice(1).join("\n").trim();
      const conversation = conversationKey(ownId);
      return this.#inTurn(conversation, () =>
        this.#deliver({ to: [{ address }], cc: [], subject, text: rest || text.trim(), messageId: ownId, sendId, conversation }),
      );
    }
    if (!line) throw new Error((await this.checkText(to, text))!);
    return this.#inTurn(target.conversation, async () => {
      const answer = await this.#autoReplyTo(line.answering);
      if ("why" in answer) throw new Error(`No automatic reply to ${line.answering}: ${answer.why}.`);
      return this.#autoReply(answer, text, ownId, sendId);
    });
  }

  #autoReply(answer: { mail: Mail; conversation: string; returnPath: string }, text: string, ownId: string, sendId: string): Promise<SentMessage> {
    const { mail: head, conversation, returnPath } = answer;
    return this.#deliver({
      to: [{ address: returnPath }],
      cc: [],
      subject: `Auto: ${head.subject.trim()}`.trim(),
      text,
      messageId: ownId,
      sendId,
      conversation,
      inReplyTo: head.id,
      references: [...head.references.filter((id) => id !== head.id).slice(-30), head.id],
      headers: { "Auto-Submitted": "auto-replied" },
    });
  }

  #inTurn<T>(conversation: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.#turns.get(conversation) ?? Promise.resolve()).then(work);
    const ended = mine.then(
      () => {},
      () => {},
    );
    this.#turns.set(conversation, ended);
    void ended.then(() => {
      if (this.#turns.get(conversation) === ended) this.#turns.delete(conversation);
    });
    return mine;
  }

  #ownId(sendId: string): string {
    return `<${this.#mark(sendId)}.pots@${this.#settings.address.split("@")[1]}>`;
  }

  #mark(sendId: string): string {
    return createHmac("sha256", this.#kept.key ?? "").update(sendId).digest("hex").slice(0, 24);
  }

  #legacyId(sendId: string): string {
    return `<${createHash("sha256").update(sendId).digest("hex").slice(0, 24)}.pots@${this.#settings.address.split("@")[1]}>`;
  }

  async #quoteOf(mail: Mail, conversation: string): Promise<false | QuoteSource> {
    if (mail.inReplyTo === undefined) return false;
    const parent = await this.#logged(this.#kept.ids[mail.inReplyTo]?.[0] ?? conversation, mail.inReplyTo);
    if (!parent || parent.cut !== undefined || parent.unread) return false;
    return { ...(parent.bodyHash ? { hash: parent.bodyHash } : {}), ...(parent.from ? { sender: parent.from.address, ...(parent.from.name ? { name: parent.from.name } : {}) } : {}) };
  }

  async #logged(conversation: string, messageId: string): Promise<(Mail & { bodyHash?: string }) | undefined> {
    const raws = (await this.#sink?.logged(this.message(conversation, messageId)).catch(() => [])) ?? [];
    return raws.find((raw): raw is Mail => typeof raw === "object" && raw !== null && (raw as Mail).id === messageId);
  }

  /**
   * An automatic reply goes to the Return-Path (https://www.rfc-editor.org/rfc/rfc3834.html#section-4), not to email with
   * Auto-Submitted other than "no" nor to a null Return-Path (https://www.rfc-editor.org/rfc/rfc3834.html#section-2).
   */
  async #autoReplyTo(answering: Address): Promise<{ mail: Mail; conversation: string; returnPath: string } | { why: string }> {
    const parsed = this.owns(answering) ? this.#parse(answering) : undefined;
    if (!parsed || !("conversation" in parsed) || !parsed.message) return { why: "it is not an email" };
    const mail = await this.#logged(parsed.conversation, parsed.message);
    if (!mail) return { why: "the log keeps no header of it" };
    if (mail.automatic) return { why: `it is automatic email (${mail.automatic})` };
    if (mail.returnPath === undefined) return { why: "it has no Return-Path" };
    if (!mail.returnPath) return { why: "its Return-Path is null, or not one plain address" };
    if (this.#isMe(mail.returnPath) || /^(owner-|mailer-daemon@|postmaster@)|-(request|owner)@/.test(mail.returnPath)) {
      return { why: `its Return-Path ${mail.returnPath} takes no automatic replies` };
    }
    return { mail, conversation: parsed.conversation, returnPath: mail.returnPath };
  }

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
      headers: { ...out.headers, ...(out.sendId ? { "X-Pots-Send": this.#mark(out.sendId) } : {}) },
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

  async findSent(to: Address, sendId: string, since: number): Promise<SentMessage | undefined> {
    if (!this.#imap) throw new Error(`channel ${this.id} is not started`);
    const ownId = this.#ownId(sendId);
    const legacy = this.#kept.keyAt !== undefined && since < this.#kept.keyAt ? this.#legacyId(sendId) : undefined;
    let sentAs = ownId;
    let source = await this.#imap.findSent(since, { messageId: ownId, field: ["x-pots-send", this.#mark(sendId)] });
    if (!source && legacy) {
      sentAs = legacy;
      source = await this.#imap.findSent(since, { messageId: legacy, field: ["x-pots-send-id", sendId] });
    }
    if (!source) return undefined;
    const { mail: found } = await readMail(source, Date.now(), this.#resolver, true);
    const target = this.#parse(to);
    const known = this.#kept.ids[found.id]?.[0] ?? this.#kept.ids[sentAs]?.[0];
    const conversation = "conversation" in target ? target.conversation : (known ?? conversationKey(sentAs));
    this.#remember(sentAs, conversation);
    if (found.id !== sentAs) this.#remember(found.id, conversation);
    this.#write(this.#kept);
    const { signatures: _signatures, ...mail } = found;
    return { message: this.message(conversation, mail.id), place: this.place(conversation), raw: { source: "sent", sendId, conversation, mail } satisfies Raw };
  }

  async react(): Promise<void> {
    throw new Error("Email has no reactions.");
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method !== "send") throw new Error(`The email channel's call takes "send", with nodemailer's message fields (to, cc, bcc, subject, text, html, attachments, inReplyTo, replyTo, headers); not ${JSON.stringify(method)}.`);
    const mailboxes = (value: unknown, field: string): Mailbox[] => {
      const entries = value === undefined ? [] : Array.isArray(value) ? value : [value];
      const one = (address: unknown, name: unknown, written: unknown): Mailbox => {
        const plain = typeof address === "string" ? plainAddress(address) : undefined;
        if (!plain) throw new Error(`"${field}": ${JSON.stringify(written)} is not one email address`);
        return { address: plain, ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}) };
      };
      return entries.flatMap((entry): Mailbox[] => {
        if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
          const { address, name } = entry as Record<string, unknown>;
          if (name !== undefined && typeof name !== "string") throw new Error(`"${field}": the name of ${JSON.stringify(address)} must be text`);
          return [one(address, name, address)];
        }
        if (typeof entry !== "string") throw new Error(`"${field}" takes addresses`);
        const people = entry.split(",").map((each) => each.trim());
        if (people.some((each) => this.owns(each))) {
          return people.filter(Boolean).map((each) => {
            if (!this.owns(each)) return one(each, undefined, each);
            const parsed = this.#parse(each);
            if (!("email" in parsed)) throw new Error(`"${field}": ${each} is not a person`);
            return one(parsed.email, undefined, each);
          });
        }
        return addressparser(entry, { flatten: true }).map((each) => one(each.address, each.name, entry));
      });
    };
    const to = mailboxes(params.to, "to");
    const cc = mailboxes(params.cc, "cc");
    const bcc = mailboxes(params.bcc, "bcc");
    const text = typeof params.text === "string" ? params.text : "";
    const html = typeof params.html === "string" ? params.html : undefined;
    if (!text.trim() && !html) throw new Error('call("send") needs "text" (Markdown) or "html"');
    if (to.length + cc.length + bcc.length === 0) {
      throw new Error(`call("send") needs "to" (or "cc" or "bcc"): the people the email goes to${params.inReplyTo !== undefined ? '. "inReplyTo" only threads it, and names no one' : ""}`);
    }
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
        if (!id.includes("@")) throw new Error(`"inReplyTo" takes a message address or a Message-ID such as <id@example.com>, not ${JSON.stringify(params.inReplyTo)}`);
        conversation = this.#kept.ids[id]?.[0] ?? conversationKey(id);
      }
      if (!id) throw new Error('"inReplyTo" takes a message address or a Message-ID, not a conversation');
      const head = await this.#logged(conversation, id);
      inReplyTo = id;
      references = head ? [...head.references.filter((each) => each !== id).slice(-30), id] : [id];
      if (head) subject ??= replySubject(head.subject);
      else if (subject === undefined) throw new Error(`call("send") needs "subject": the log keeps no header of ${params.inReplyTo}`);
    }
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
    const replyTo = params.replyTo !== undefined ? mailboxes(params.replyTo, "replyTo") : undefined;
    const sent = await this.#inTurn(conversation, () =>
      this.#deliver({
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
        ...(replyTo ? { replyTo } : {}),
        ...(headers ? { headers } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(params.signature === false ? { signature: false } : {}),
      }),
    );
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
      ...(typeof value.key === "string" && value.key ? { key: value.key } : {}),
      ...(typeof value.keyAt === "number" ? { keyAt: value.keyAt } : {}),
    };
  } catch (error) {
    throw new Error(`email: cannot read ${file} (${error instanceof Error ? error.message : String(error)}); fix or delete it (deleting it skips the email that came while the bot was down)`, { cause: error });
  }
}

