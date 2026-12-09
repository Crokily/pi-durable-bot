import { createHash } from "node:crypto";
import { convert } from "html-to-text";
import { dkimVerify } from "mailauth";
import { type AddressObject, type HeaderValue, simpleParser } from "mailparser";
import { Marked } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";

// One email, as the channel keeps it: parsed from the message's source with mailparser, its DKIM signatures checked
// with mailauth, its text read as the person wrote it. Also the text of the bot's own email, as HTML.

/** An address in a header: lower case, and the display name the sender gave it. */
export interface Mailbox {
  readonly address: string;
  readonly name?: string;
}

/** An attachment: index is its place among the message's attachments, for fetching it again. */
interface MailFile {
  readonly index: number;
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
  readonly replyTo?: readonly Mailbox[];
  readonly to: readonly Mailbox[];
  readonly cc: readonly Mailbox[];
  /** Only on the bot's own email. */
  readonly bcc?: readonly Mailbox[];
  readonly subject: string;
  readonly inReplyTo?: string;
  readonly references: readonly string[];
  /** The text as the reader sees it: the HTML part as text, else the plain text part. */
  readonly text: string;
  /** The text came from the HTML part. */
  readonly fromHtml?: boolean;
  /** The text was longer and is cut at TEXT_LIMIT characters; this was its length. */
  readonly cut?: number;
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

/** A DNS resolver as mailauth takes it, for tests. */
export type Resolver = (name: string, type: string) => Promise<unknown>;

/**
 * The email in a message's source. temporary: a DKIM key could not be looked up now (DNS failed), so the check may pass
 * later. own: the bot's own email, whose text is its plain part.
 */
export async function readMail(source: Buffer, at: number, resolver?: Resolver, own = false): Promise<{ mail: Mail; temporary: boolean }> {
  let parsed: Awaited<ReturnType<typeof simpleParser>>;
  try {
    parsed = await simpleParser(source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true, keepCidLinks: true });
  } catch (error) {
    // An email no one can read still came: it is kept, with why, and not read again and again.
    const id = `<${createHash("sha256").update(source).digest("hex").slice(0, 32)}@pots.invalid>`;
    const why = error instanceof Error ? error.message : String(error);
    return { mail: { id, at, to: [], cc: [], subject: "", references: [], text: `(Pots could not read this email: ${why}.)`, files: [] }, temporary: false };
  }
  // What the reader sees: the HTML part when there is one, without what it hides, else the plain text part. A sender's
  // plain text part can carry text its HTML part hides. Of the bot's own email, the text it wrote: the plain part.
  const html = typeof parsed.html === "string" && parsed.html.trim() && !(own && parsed.text?.trim()) ? htmlText(parsed.html) : undefined;
  const whole = (html || parsed.text || "").replace(/\r\n/g, "\n").trimEnd();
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
    id: parsed.messageId?.trim() || `<${createHash("sha256").update(source).digest("hex").slice(0, 32)}@pots.invalid>`,
    at,
    ...(date !== undefined && Number.isFinite(date) ? { date } : {}),
    ...(parsed.from ? { from: mailboxes(parsed.from)[0]! } : {}),
    ...(parsed.replyTo ? { replyTo: mailboxes(parsed.replyTo) } : {}),
    to: mailboxes(parsed.to),
    cc: mailboxes(parsed.cc),
    subject: parsed.subject ?? "",
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo.trim() } : {}),
    references,
    text,
    ...(html ? { fromHtml: true } : {}),
    ...(whole.length > TEXT_LIMIT ? { cut: whole.length } : {}),
    files: parsed.attachments.flatMap((file, index) =>
      // A tracking pixel in the HTML is no file anyone sent.
      file.contentType?.startsWith("image/") && file.contentDisposition !== "attachment" && file.size < 1024
        ? []
        : [{ index, ...(file.filename ? { name: file.filename } : {}), ...(file.contentType ? { type: file.contentType } : {}), size: file.size }],
    ),
    ...automatic(parsed.headers, parsed.from),
    signatures,
    ...(["to", "cc"].some((name) => parsed.headerLines.filter((line) => line.key === name).length > 1) ? { repeated: true } : {}),
  };
  if (!mail.from) delete (mail as { from?: Mailbox }).from;
  return { mail, temporary };
}

/** The attachment of a message's source at this index, as readMail counted them. */
export async function attachmentOf(source: Buffer, index: number): Promise<Buffer> {
  const parsed = await simpleParser(source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, keepCidLinks: true });
  const file = parsed.attachments[index];
  if (!file) throw new Error(`the email has no attachment ${index}`);
  return file.content;
}

/** The head of an email from its header lines alone, such as IMAP gives them: what a reply needs. */
export async function readHead(headers: Buffer, at: number): Promise<Mail> {
  const parsed = await simpleParser(Buffer.concat([headers, Buffer.from("\r\n")]), { skipHtmlToText: true, skipTextToHtml: true });
  return {
    id: parsed.messageId?.trim() ?? "",
    at,
    ...(parsed.from ? { from: mailboxes(parsed.from)[0]! } : {}),
    ...(parsed.replyTo ? { replyTo: mailboxes(parsed.replyTo) } : {}),
    to: mailboxes(parsed.to),
    cc: mailboxes(parsed.cc),
    subject: parsed.subject ?? "",
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo.trim() } : {}),
    references: list(parsed.references),
    text: "",
    files: [],
  };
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

/** Headers that mark email no person wrote just now: RFC 3834's Auto-Submitted, a list's, a bulk sender's, a bounce. */
function automatic(headers: Map<string, HeaderValue>, from: AddressObject | undefined): { automatic?: string } {
  const text = (name: string) => {
    const value = headers.get(name);
    if (value === undefined) return undefined;
    if (typeof value === "string") return value.trim();
    const object = value as { value?: unknown; text?: unknown };
    return String(object.value ?? object.text ?? "").trim();
  };
  const submitted = text("auto-submitted");
  if (submitted && submitted.toLowerCase() !== "no") return { automatic: `Auto-Submitted: ${submitted}` };
  const precedence = text("precedence");
  if (precedence && /^(bulk|list|junk|auto_reply)$/i.test(precedence)) return { automatic: `Precedence: ${precedence}` };
  for (const [name, written] of [
    ["x-autoreply", "X-Autoreply"],
    ["x-autorespond", "X-Autorespond"],
  ] as const) {
    if (text(name) !== undefined) return { automatic: `${written}: ${text(name)}` };
  }
  const listId = text("list-id");
  if (listId) return { automatic: `List-Id: ${listId}` };
  const sender = from?.value[0]?.address?.toLowerCase() ?? "";
  const type = headers.get("content-type") as { value?: string; params?: { "report-type"?: string } } | undefined;
  if (/^(mailer-daemon|postmaster)@/.test(sender) || type?.value === "multipart/report") {
    return { automatic: `Automatic: a delivery report${type?.params?.["report-type"] ? ` (${type.params["report-type"]})` : ""}` };
  }
  return {};
}

/** Elements a reader does not see, whose text is left out: hidden by the sender, or not content. */
const HIDDEN = [
  "head",
  "script",
  "style",
  "title",
  "template",
  "[hidden]",
  '[style*="display:none"]',
  '[style*="display: none"]',
  '[style*="visibility:hidden"]',
  '[style*="visibility: hidden"]',
];

/** An HTML part as text, as a reader sees it: links with their address, no images, nothing hidden. */
function htmlText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      ...HIDDEN.map((selector) => ({ selector, format: "skip" })),
      { selector: "img", format: "skip" },
      { selector: "a", options: { hideLinkHrefIfSameAsText: true, ignoreHref: false } },
      ...["h1", "h2", "h3", "h4", "h5", "h6"].map((selector) => ({ selector, options: { uppercase: false } })),
      { selector: "table", format: "dataTable", options: { uppercaseHeaderCells: false } },
    ],
  })
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .trim();
}

/**
 * The text without the quote of an earlier email at its end: a run of "> " lines, and the line or two before it that
 * end with a colon and say who wrote it ("On Tue, … wrote:", "…写道："). Text after the quote, or a quote with no such
 * line, stays.
 */
export function withoutQuote(text: string): { text: string; quote?: string } {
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
  // An attribution line that wrapped: "On Tue, … Colin Zheng <" / "colin@example.com> wrote:".
  if (header > 0 && lines[header - 1]!.trim() && !said(lines[header - 1]) && lines[header - 1]!.length > 40) header--;
  const kept = lines.slice(0, header).join("\n").trimEnd();
  if (!kept) return { text };
  return { text: kept, quote: lines.slice(header, end).join("\n") };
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
