import { createHash } from "node:crypto";
import { dkimVerify } from "mailauth";
import { type AddressObject, type HeaderValue, type ParsedMail, simpleParser } from "mailparser";
import { Marked } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import addressparser from "nodemailer/lib/addressparser";

// One email, as the channel keeps it: parsed from the message's source with mailparser, its DKIM signatures checked
// with mailauth. Its text is its plain text part; its HTML part, unchanged, is a file of it. Also the text of the bot's
// own email, as HTML.

/** An address in a header: lower case, and the display name the sender gave it. */
export interface Mailbox {
  readonly address: string;
  readonly name?: string;
}

/**
 * A file of the email: an attachment, whose index is its place among the message's attachments, or "html", the email's
 * HTML part. The index is for fetching it again.
 */
interface MailFile {
  readonly index: number | "html";
  readonly name?: string;
  readonly type?: string;
  readonly size: number;
}

/** A DKIM signature of the message and its result: the signing domain, whether it is From's, and the headers it covers. */
interface Signature {
  readonly result: string;
  readonly domain?: string;
  /** The signing domain is From's domain or one above it, and the email has one author: the signature speaks for From. */
  readonly aligned: boolean;
  /** The headers the signature covers, lower case. */
  readonly signed: readonly string[];
}

/** One email. */
export interface Mail {
  /** Its Message-ID, with the angle brackets. */
  readonly id: string;
  /** When the mailbox got it (IMAP's INTERNALDATE), or when the bot sent it, in Unix ms. */
  readonly at: number;
  /** Its Date header, in Unix ms. */
  readonly date?: number;
  readonly from?: Mailbox;
  /**
   * Its Return-Path, which the receiving server adds: where the email's sender takes bounces and automatic replies
   * (RFC 3834). "" when it is null ("<>"), as a bounce's is.
   */
  readonly returnPath?: string;
  readonly replyTo?: readonly Mailbox[];
  readonly to: readonly Mailbox[];
  readonly cc: readonly Mailbox[];
  /** Only on the bot's own email. */
  readonly bcc?: readonly Mailbox[];
  readonly subject: string;
  readonly inReplyTo?: string;
  readonly references: readonly string[];
  /** The plain text part, as the sender wrote it; empty when the email has none. */
  readonly text: string;
  /** The text was longer and is cut at TEXT_LIMIT characters; this was its length. */
  readonly cut?: number;
  /** Its text could not be read: it is too large, so only its header was, or it could not be parsed. */
  readonly unread?: true;
  readonly files: readonly MailFile[];
  /** Why it is automatic email, such as an auto-reply, a list's or a delivery report: the header that says so. */
  readonly automatic?: string;
  readonly signatures?: readonly Signature[];
  /** The email has more than one To or Cc header, so a signature of "To" may not be of the one naming the bot. */
  readonly repeated?: boolean;
  /** Of the bot's own email: the recipients the SMTP server refused. */
  readonly refused?: readonly string[];
}

/** The longest text kept of one email. A longer one is cut, and says so. */
const TEXT_LIMIT = 100_000;

/** The name of the file that is an email's HTML part. */
export const HTML_FILE = "email.html";

/** A DNS resolver as mailauth takes it, for tests. */
export type Resolver = (name: string, type: string) => Promise<unknown>;

/**
 * The email in a message's source. temporary: a DKIM key could not be looked up now (DNS failed), so the check may pass
 * later. own: the bot's own email, whose text is its plain part.
 */
export async function readMail(source: Buffer, at: number, resolver?: Resolver, own = false): Promise<{ mail: Mail; temporary: boolean }> {
  try {
    return await read(source, at, resolver, own);
  } catch (error) {
    return { mail: unreadable(source, at, error), temporary: false };
  }
}

/**
 * An email too large to read, from its header alone: who sent it, to whom, its subject, and its size. No signature
 * can be checked without its body, and it has no files.
 */
export async function readLarge(header: Buffer, at: number, size: number): Promise<Mail> {
  try {
    const head = await readHead(header, at);
    const megabytes = Math.round(size / 1024 / 1024);
    return { ...head, id: head.id || idOf(header), text: `(This email has ${megabytes} MB, more than Pots reads; only its header was read.)`, signatures: [], unread: true };
  } catch (error) {
    return unreadable(header, at, error);
  }
}

/** An email no one can read still came: it is kept, with why, and not read again and again. */
function unreadable(source: Buffer, at: number, error: unknown): Mail {
  const why = error instanceof Error ? error.message : String(error);
  return { id: idOf(source), at, to: [], cc: [], subject: "", references: [], text: `(Pots could not read this email: ${why}.)`, files: [], unread: true };
}

async function read(source: Buffer, at: number, resolver: Resolver | undefined, own: boolean): Promise<{ mail: Mail; temporary: boolean }> {
  const parsed = await simpleParser(source, PARSE);
  // The text is the plain text part. The HTML part is a file, as it came: the bot reads it, or opens it in a browser,
  // when it wants to. The bot's own HTML part is only its text, made from Markdown.
  const html = typeof parsed.html === "string" && parsed.html.trim() && !(own && parsed.text?.trim()) ? parsed.html : undefined;
  const whole = (parsed.text ?? "").replace(/\r\n/g, "\n").trimEnd();
  const text = whole.length > TEXT_LIMIT ? whole.slice(0, TEXT_LIMIT) : whole;
  let signatures: Signature[] = [];
  let temporary = false;
  try {
    const checked = await dkimVerify(source, resolver ? { resolver: resolver as never } : {});
    // One author: a From with more than one address speaks for no one in particular.
    const authors = (checked as { headerFrom?: string[] }).headerFrom ?? [];
    const author = authors.length === 1 ? authors[0]!.toLowerCase().split("@").pop() : undefined;
    signatures = checked.results.map((result) => {
      const status = result.status as { result?: string; underSized?: number } | undefined;
      const keys = (result as { signingHeaders?: { keys?: string } }).signingHeaders?.keys ?? "";
      const domain = (result as { signingDomain?: string }).signingDomain?.toLowerCase();
      return {
        // A signature of only the start of the body (l=) passes with text anyone added after it.
        result: status?.underSized ? "partial" : (status?.result ?? "none"),
        ...(domain ? { domain } : {}),
        // From's own domain, or a domain above it; not a sibling's, as DMARC's relaxed alignment would allow.
        aligned: author !== undefined && domain !== undefined && (author === domain || author.endsWith(`.${domain}`)),
        signed: keys
          .split(":")
          .map((key) => key.trim().toLowerCase())
          .filter(Boolean),
      };
    });
    const own = signatures.filter((signature) => signature.aligned);
    temporary = own.some((signature) => signature.result === "temperror") && !own.some((signature) => signature.result === "pass");
  } catch {
    temporary = true;
  }
  const date = parsed.date?.getTime();
  const references = list(parsed.references);
  const mail: Mail = {
    id: parsed.messageId?.trim() || idOf(source),
    at,
    ...(date !== undefined && Number.isFinite(date) ? { date } : {}),
    ...(parsed.from ? { from: mailboxes(parsed.from)[0]! } : {}),
    ...returnPath(parsed),
    ...(parsed.replyTo ? { replyTo: mailboxes(parsed.replyTo) } : {}),
    to: mailboxes(parsed.to),
    cc: mailboxes(parsed.cc),
    subject: parsed.subject ?? "",
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo.trim() } : {}),
    references,
    text,
    ...(whole.length > TEXT_LIMIT ? { cut: whole.length } : {}),
    files: [
      ...(html ? [{ index: "html" as const, name: HTML_FILE, type: "text/html; charset=utf-8", size: 3 + Buffer.byteLength(html) }] : []),
      ...parsed.attachments.flatMap((file, index) =>
        // A tracking pixel in the HTML is no file anyone sent.
        file.contentType?.startsWith("image/") && file.contentDisposition !== "attachment" && file.size < 1024
          ? []
          : [{ index, ...(file.filename ? { name: file.filename } : {}), ...(file.contentType ? { type: file.contentType } : {}), size: file.size }],
      ),
    ],
    ...automatic(parsed.headers, parsed.headerLines, parsed.from),
    signatures,
    ...(["to", "cc"].some((name) => parsed.headerLines.filter((line) => line.key === name).length > 1) ? { repeated: true } : {}),
  };
  if (!mail.from) delete (mail as { from?: Mailbox }).from;
  return { mail, temporary };
}

/** How mailparser reads an email: nothing converted between text and HTML, links and images left as they are. */
const PARSE = { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true, keepCidLinks: true };

/** An email's ID when it has no Message-ID, or cannot be read: a hash of its source. */
function idOf(source: Buffer): string {
  return `<${createHash("sha256").update(source).digest("hex").slice(0, 32)}@pots.invalid>`;
}

/**
 * The HTML part as a file: its text in UTF-8, as mailparser decoded it from the email's charset, after a byte order
 * mark, which a browser follows before a <meta charset> in the HTML that names the charset the email was sent in.
 */
function htmlFile(html: string): Buffer {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(html, "utf8")]);
}

/** A message's source parsed, as readMail parses it, for its files. */
export function parse(source: Buffer): Promise<ParsedMail> {
  return simpleParser(source, PARSE);
}

/** A file of a parsed message, by its index as readMail gave it: an attachment, or "html", the HTML part. */
export function fileOf(parsed: ParsedMail, index: number | "html"): Buffer {
  if (index === "html") {
    if (typeof parsed.html !== "string") throw new Error("the email has no HTML part");
    return htmlFile(parsed.html);
  }
  const file = parsed.attachments[index];
  if (!file) throw new Error(`the email has no attachment ${index}`);
  return file.content;
}

/** The head of an email from its header lines alone, such as IMAP gives them. */
async function readHead(headers: Buffer, at: number): Promise<Mail> {
  const parsed = await simpleParser(Buffer.concat([headers, Buffer.from("\r\n")]), { skipHtmlToText: true, skipTextToHtml: true });
  return {
    id: parsed.messageId?.trim() ?? "",
    at,
    ...(parsed.from ? { from: mailboxes(parsed.from)[0]! } : {}),
    ...returnPath(parsed),
    ...(parsed.replyTo ? { replyTo: mailboxes(parsed.replyTo) } : {}),
    to: mailboxes(parsed.to),
    cc: mailboxes(parsed.cc),
    subject: parsed.subject ?? "",
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo.trim() } : {}),
    references: list(parsed.references),
    text: "",
    files: [],
    ...automatic(parsed.headers, parsed.headerLines, parsed.from),
  };
}

/**
 * The Return-Path the last server added: the first one, at the top of the header, parsed with nodemailer's
 * addressparser (comments and quoted strings as RFC 5322 says). "" when it is null ("<>"), or anything but one plain
 * address, so no automatic reply goes to a guess.
 */
function returnPath(parsed: ParsedMail): { returnPath?: string } {
  const value = fields(parsed.headerLines, "return-path")[0];
  if (value === undefined) return {};
  const paths = addressparser(value);
  const path = paths.length === 1 && !paths[0]!.group && !paths[0]!.name ? paths[0]!.address : undefined;
  return { returnPath: (path && plainAddress(path)) || "" };
}

/**
 * An address as it goes to SMTP, in lower case: one addr-spec of plain characters, with no quoting, comment, space,
 * comma or second "@", which every parser reads the same way. Undefined for anything else.
 */
export function plainAddress(address: string): string | undefined {
  const value = address.trim();
  return /^[^\s\x00-\x1f\x7f"(),:;<>@[\\\]]+@[^\s\x00-\x1f\x7f"(),:;<>@[\\\]]+$/.test(value) ? value.toLowerCase() : undefined;
}

/** Each header field of this name, as written (unfolded), in the order of the header. */
function fields(lines: ParsedMail["headerLines"], name: string): string[] {
  return lines.filter((each) => each.key === name).map((each) => each.line.slice(each.line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim());
}

function list(value: string | string[] | undefined): string[] {
  const all = (Array.isArray(value) ? value : value ? [value] : []).flatMap((entry) => entry.match(/<[^<>\s]+>/g) ?? []);
  return [...new Set(all)];
}

function mailboxes(value: AddressObject | AddressObject[] | undefined): Mailbox[] {
  const flat = (Array.isArray(value) ? value : value ? [value] : []).flatMap((header) => header.value.flatMap((entry) => (entry.group ? entry.group : [entry])));
  const seen = new Set<string>();
  return flat.flatMap((entry) => {
    const address = entry.address?.trim().toLowerCase();
    if (!address || seen.has(address)) return [];
    seen.add(address);
    return [{ address, ...(entry.name?.trim() ? { name: entry.name.trim() } : {}) }];
  });
}

/**
 * Headers that mark email no person wrote just now: RFC 3834's Auto-Submitted, a list's (RFC 2369 and 2919), a bulk
 * sender's, a bounce. Each field of a name counts, as written: a header may have one twice.
 */
function automatic(headers: Map<string, HeaderValue>, lines: ParsedMail["headerLines"], from: AddressObject | undefined): { automatic?: string } {
  // Auto-Submitted: a keyword, then perhaps parameters and comments; only "no" is a person's.
  for (const value of fields(lines, "auto-submitted")) {
    const keyword = value.replace(/\([^()]*\)/g, " ").split(";")[0]!.trim().toLowerCase();
    if (keyword !== "no") return { automatic: `Auto-Submitted: ${value}` };
  }
  const precedence = fields(lines, "precedence").find((value) => /^(bulk|list|junk|auto_reply)\b/i.test(value));
  if (precedence !== undefined) return { automatic: `Precedence: ${precedence}` };
  for (const written of ["X-Autoreply", "X-Autorespond", "List-Id", "List-Post", "List-Help", "List-Subscribe", "List-Unsubscribe", "List-Owner", "List-Archive"]) {
    const value = fields(lines, written.toLowerCase())[0];
    if (value !== undefined) return { automatic: `${written}: ${value}` };
  }
  const sender = from?.value[0]?.address?.toLowerCase() ?? "";
  const type = headers.get("content-type") as { value?: string; params?: { "report-type"?: string } } | undefined;
  if (/^(mailer-daemon|postmaster)@/.test(sender) || type?.value === "multipart/report") {
    return { automatic: `Automatic: a delivery report${type?.params?.["report-type"] ? ` (${type.params["report-type"]})` : ""}` };
  }
  return {};
}

/** Compare a reply's quote with the parent without keeping a second copy of the text. Mail readers rewrap lines. */
export function bodyHash(text: string): string {
  return createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex");
}

export type QuoteSource = { hash?: string; sender?: string; name?: string };

/** The end of an attribution line, after the name of who wrote the quote. */
const WROTE = /\s*(?:\bwrote|写道|寫道|\bescreveu)\s*[:：]$/i;

/**
 * The text without the quote of an earlier email at its end: a run of "> " lines, and the line or two before it that
 * end with a colon and say who wrote it ("On Tue, … wrote:", "…写道："). Text after the quote, or a quote with no such
 * line, stays.
 */
export function withoutQuote(text: string, parent?: QuoteSource): { text: string; quote?: string } {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  let start = end;
  while (start > 0 && (/^\s*>/.test(lines[start - 1]!) || (!lines[start - 1]!.trim() && start < end))) start--;
  while (start < end && !lines[start]!.trim()) start++;
  if (start === end || !/^\s*>/.test(lines[start]!)) return { text };
  let header = start;
  while (header > 0 && !lines[header - 1]!.trim()) header--;
  const said = (line: string | undefined) => line !== undefined && /[:：]\s*$/.test(line.trim());
  if (said(lines[header - 1])) header--;
  else return { text };
  // An attribution line that wrapped: "On Tue, … Colin Zheng <" / "colin@example.com> wrote:", or "… <colin@example.com>"
  // / "wrote:". A line before an attribution that stands alone is the sender's own.
  const line = lines[header]!.trim();
  const before = lines[header - 1]?.trim() ?? "";
  if (before && !said(before) && (/<$/.test(before) || /^[^<]*>/.test(line) || (/>$/.test(before) && /^\S+[:：]$/.test(line)))) header--;
  // A mail reader may quote the HTML part or omit a signature. In that case look for the parent's
  // address in the attribution, or for the name right before "wrote:", as Thunderbird and Fastmail write it. A colon
  // alone ("New requirement:") tells us nothing about the author.
  const attribution = lines.slice(header, start).join(" ").trim();
  const address = /<\s*([^<>@\s]+@[^<>@\s]+)\s*>/.exec(attribution)?.[1]?.toLowerCase();
  const named = address === undefined && !!parent?.name && WROTE.test(attribution) && attribution.replace(WROTE, "").toLowerCase().endsWith(parent.name.toLowerCase());
  const attributed = named || (parent?.sender ? address === parent.sender : address !== undefined);
  if (!attributed) {
    if (parent?.hash) {
      const quoted = lines.slice(start, end).map((part) => part.replace(/^\s*> ?/, "")).join("\n");
      if (bodyHash(quoted) !== parent.hash) return { text };
    } else if (!WROTE.test(attribution)) return { text };
  }
  const kept = lines.slice(0, header).join("\n").trimEnd();
  if (!kept) return { text };
  return { text: kept, quote: lines.slice(header, end).join("\n") };
}

/** A conversation's name as mail apps show it: the subject without the "Re:" and "Fwd:" in front. */
export function conversationName(subject: string): string {
  let name = subject.trim();
  for (let before = ""; before !== name; ) {
    before = name;
    name = name.replace(/^(?:re|fwd?|aw|wg|sv|vs|antw|tr|rv|回复|答复|回覆|转发|轉寄|轉發)\s*(?:\[\d+\]|\(\d+\))?\s*[:：]\s*/i, "").trim();
  }
  return name;
}

/** The subject of a reply: the one it answers, with "Re: " in front unless it has one. */
export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  return /^(re|aw|sv|antw|回复|答复|回覆)\s*[:：]/i.test(trimmed) ? trimmed : `Re: ${trimmed}`.trim();
}

const markdown = new Marked({ gfm: true, breaks: true }).use(markedCjkFriendly());

const STYLE = [
  "body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,'PingFang SC','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.5}",
  "table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}",
  "code{background:#f3f3f3;padding:1px 4px;border-radius:3px}pre{background:#f3f3f3;padding:8px;border-radius:4px;overflow-x:auto}pre code{padding:0}",
  "blockquote{margin:0 0 0 4px;padding-left:10px;border-left:3px solid #ccc;color:#555}",
].join("");

/** The bot's text, written in Markdown, as an email's HTML part; the signature after "-- ", as email clients know it. */
export function htmlOf(text: string, signature?: string): string {
  const body = markdown.parse(text, { async: false });
  const sign = signature ? `<div class="signature" style="color:#555">-- <br>${markdown.parse(signature, { async: false })}</div>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>${body}${sign}</body></html>`;
}

/** The plain text part: the text as the bot wrote it, then the signature after "-- ". */
export function plainOf(text: string, signature?: string): string {
  return signature ? `${text}\n\n-- \n${signature}` : text;
}
