import { createHash } from "node:crypto";
import { dkimVerify } from "mailauth";
import { type AddressObject, type HeaderValue, type ParsedMail, simpleParser } from "mailparser";
import { Marked } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import addressparser from "nodemailer/lib/addressparser";

export interface Mailbox {
  readonly address: string;
  readonly name?: string;
}

interface MailFile {
  readonly index: number | "html";
  readonly name?: string;
  readonly type?: string;
  readonly size: number;
}

interface Signature {
  readonly result: string;
  readonly domain?: string;
  readonly aligned: boolean;
  readonly signed: readonly string[];
}

export interface Mail {
  readonly id: string;
  readonly at: number;
  readonly date?: number;
  readonly from?: Mailbox;
  readonly returnPath?: string;
  readonly replyTo?: readonly Mailbox[];
  readonly to: readonly Mailbox[];
  readonly cc: readonly Mailbox[];
  readonly bcc?: readonly Mailbox[];
  readonly subject: string;
  readonly inReplyTo?: string;
  readonly references: readonly string[];
  readonly text: string;
  readonly cut?: number;
  readonly unread?: true;
  readonly files: readonly MailFile[];
  readonly automatic?: string;
  readonly signatures?: readonly Signature[];
  readonly repeated?: boolean;
  readonly refused?: readonly string[];
}

const TEXT_LIMIT = 100_000;

export const HTML_FILE = "email.html";

export type Resolver = (name: string, type: string) => Promise<unknown>;

export async function readMail(source: Buffer, at: number, resolver?: Resolver, own = false): Promise<{ mail: Mail; dkimTempError: boolean }> {
  try {
    return await read(source, at, resolver, own);
  } catch (error) {
    return { mail: unreadable(source, at, error), dkimTempError: false };
  }
}

export async function readLarge(header: Buffer, at: number, size: number): Promise<Mail> {
  try {
    const head = await readHead(header, at);
    const megabytes = Math.round(size / 1024 / 1024);
    return { ...head, id: head.id || idOf(header), text: `(This email has ${megabytes} MB, more than Pots reads; only its header was read.)`, signatures: [], unread: true };
  } catch (error) {
    return unreadable(header, at, error);
  }
}

function unreadable(source: Buffer, at: number, error: unknown): Mail {
  const why = error instanceof Error ? error.message : String(error);
  return { id: idOf(source), at, to: [], cc: [], subject: "", references: [], text: `(Pots could not read this email: ${why}.)`, files: [], unread: true };
}

async function read(source: Buffer, at: number, resolver: Resolver | undefined, own: boolean): Promise<{ mail: Mail; dkimTempError: boolean }> {
  const parsed = await simpleParser(source, PARSE);
  const html = typeof parsed.html === "string" && parsed.html.trim() && !(own && parsed.text?.trim()) ? parsed.html : undefined;
  const whole = (parsed.text ?? "").replace(/\r\n/g, "\n").trimEnd();
  const text = whole.length > TEXT_LIMIT ? whole.slice(0, TEXT_LIMIT) : whole;
  let signatures: Signature[] = [];
  let dkimTempError = false;
  try {
    const checked = await dkimVerify(source, resolver ? { resolver: resolver as never } : {});
    const authors = (checked as { headerFrom?: string[] }).headerFrom ?? [];
    const author = authors.length === 1 ? authors[0]!.toLowerCase().split("@").pop() : undefined;
    signatures = checked.results.map((result) => {
      const status = result.status as { result?: string; underSized?: number } | undefined;
      const keys = (result as { signingHeaders?: { keys?: string } }).signingHeaders?.keys ?? "";
      const domain = (result as { signingDomain?: string }).signingDomain?.toLowerCase();
      return {
        // A DKIM signature with l= covers only the start of the body, so text appended after it still passes: https://www.rfc-editor.org/rfc/rfc6376.html#section-8.2
        result: status?.underSized ? "partial" : (status?.result ?? "none"),
        ...(domain ? { domain } : {}),
        aligned: author !== undefined && domain !== undefined && (author === domain || author.endsWith(`.${domain}`)),
        signed: keys
          .split(":")
          .map((key) => key.trim().toLowerCase())
          .filter(Boolean),
      };
    });
    const own = signatures.filter((signature) => signature.aligned);
    dkimTempError = own.some((signature) => signature.result === "temperror") && !own.some((signature) => signature.result === "pass");
  } catch {
    dkimTempError = true;
  }
  const date = parsed.date?.getTime();
  const references = messageIds(fields(parsed.headerLines, "references"));
  const inReplyTo = messageIds(fields(parsed.headerLines, "in-reply-to"))[0];
  const mail: Mail = {
    id: messageIds(fields(parsed.headerLines, "message-id"))[0] ?? idOf(source),
    at,
    ...(date !== undefined && Number.isFinite(date) ? { date } : {}),
    ...(parsed.from ? { from: mailboxes(parsed.from)[0]! } : {}),
    ...returnPath(parsed),
    ...(parsed.replyTo ? { replyTo: mailboxes(parsed.replyTo) } : {}),
    to: mailboxes(parsed.to),
    cc: mailboxes(parsed.cc),
    subject: parsed.subject ?? "",
    ...(inReplyTo ? { inReplyTo } : {}),
    references,
    text,
    ...(whole.length > TEXT_LIMIT ? { cut: whole.length } : {}),
    files: [
      ...(html ? [{ index: "html" as const, name: HTML_FILE, type: "text/html; charset=utf-8", size: 3 + Buffer.byteLength(html) }] : []),
      ...parsed.attachments.flatMap((file, index) =>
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
  return { mail, dkimTempError };
}

const PARSE = { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true, keepCidLinks: true };

function idOf(source: Buffer): string {
  return `<${createHash("sha256").update(source).digest("hex").slice(0, 32)}@pots.invalid>`;
}

/** A browser takes the encoding from a byte order mark before a <meta charset>: https://html.spec.whatwg.org/multipage/parsing.html#encoding-sniffing-algorithm */
function htmlFile(html: string): Buffer {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(html, "utf8")]);
}

export function parse(source: Buffer): Promise<ParsedMail> {
  return simpleParser(source, PARSE);
}

export function fileOf(parsed: ParsedMail, index: number | "html"): Buffer {
  if (index === "html") {
    if (typeof parsed.html !== "string") throw new Error("the email has no HTML part");
    return htmlFile(parsed.html);
  }
  const file = parsed.attachments[index];
  if (!file) throw new Error(`the email has no attachment ${index}`);
  return file.content;
}

async function readHead(headers: Buffer, at: number): Promise<Mail> {
  const parsed = await simpleParser(Buffer.concat([headers, Buffer.from("\r\n")]), { skipHtmlToText: true, skipTextToHtml: true });
  const inReplyTo = messageIds(fields(parsed.headerLines, "in-reply-to"))[0];
  return {
    id: messageIds(fields(parsed.headerLines, "message-id"))[0] ?? "",
    at,
    ...(parsed.from ? { from: mailboxes(parsed.from)[0]! } : {}),
    ...returnPath(parsed),
    ...(parsed.replyTo ? { replyTo: mailboxes(parsed.replyTo) } : {}),
    to: mailboxes(parsed.to),
    cc: mailboxes(parsed.cc),
    subject: parsed.subject ?? "",
    ...(inReplyTo ? { inReplyTo } : {}),
    references: messageIds(fields(parsed.headerLines, "references")),
    text: "",
    files: [],
    ...automatic(parsed.headers, parsed.headerLines, parsed.from),
  };
}

function returnPath(parsed: ParsedMail): { returnPath?: string } {
  const value = fields(parsed.headerLines, "return-path")[0];
  if (value === undefined) return {};
  const paths = addressparser(value);
  const path = paths.length === 1 && !paths[0]!.group && !paths[0]!.name ? paths[0]!.address : undefined;
  return { returnPath: (path && plainAddress(path)) || "" };
}

export function plainAddress(address: string): string | undefined {
  const value = address.trim();
  return /^[^\s\x00-\x1f\x7f"(),:;<>@[\\\]]+@[^\s\x00-\x1f\x7f"(),:;<>@[\\\]]+$/.test(value) ? value.toLowerCase() : undefined;
}

/** mailparser keeps a header line's bytes as a Latin-1 string; header fields may be UTF-8: https://www.rfc-editor.org/rfc/rfc6532#section-3.2 */
function fields(lines: ParsedMail["headerLines"], name: string): string[] {
  return lines
    .filter((each) => each.key === name)
    .map((each) => Buffer.from(each.line, "latin1").toString("utf8"))
    .map((line) => line.slice(line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim());
}

/**
 * The msg-ids of a Message-ID, In-Reply-To or References field, each as written, and the text around them outside its
 * comments and quoted strings, which are not IDs: https://www.rfc-editor.org/rfc/rfc5322#section-3.6.4
 * Comments nest, an ID's right part may be a domain literal, and an ID may hold spaces and comments next to its dots
 * and its @, in the obsolete syntax a reader must accept: https://www.rfc-editor.org/rfc/rfc5322#section-3.2.2
 * https://www.rfc-editor.org/rfc/rfc5322#section-3.4.1 https://www.rfc-editor.org/rfc/rfc5322#section-4.5.4
 */
function scanMessageIds(value: string): { ids: string[]; rest: string } {
  const ids: string[] = [];
  let rest = "";
  let i = 0;
  const comment = () => {
    for (let depth = 0; i < value.length; i++) {
      if (value[i] === "\\") i++;
      else if (value[i] === "(") depth++;
      else if (value[i] === ")" && --depth === 0) {
        i++;
        return;
      }
    }
  };
  const enclosed = (close: string): string | undefined => {
    const start = i;
    for (i++; i < value.length; i++) {
      if (value[i] === "\\") i++;
      else if (value[i] === close) return value.slice(start, ++i);
    }
    return undefined;
  };
  const messageId = (): string | undefined => {
    const start = ++i;
    let last = "";
    let gap = false;
    let valid = true;
    while (i < value.length) {
      const c = value[i]!;
      if (c === ">") {
        const id = value.slice(start, i++).trim();
        return valid && last ? `<${id}>` : undefined;
      }
      if (c === "<") return undefined;
      if (c === "(" || /\s/.test(c)) {
        if (c === "(") comment();
        else i++;
        gap = true;
        continue;
      }
      const part = c === '"' ? enclosed('"') : c === "[" ? enclosed("]") : value[i++];
      if (part === undefined) return undefined;
      if (gap && last && !/[.@]$/.test(last) && !/^[.@]/.test(part)) valid = false;
      gap = false;
      last = part;
    }
    return undefined;
  };
  while (i < value.length) {
    const c = value[i]!;
    if (c === "(") comment();
    else if (c === '"') rest += enclosed('"') ?? "";
    else if (c === "<") {
      const id = messageId();
      if (id) ids.push(id);
    } else {
      rest += c;
      i++;
    }
  }
  return { ids, rest: rest.trim() };
}

function messageIds(values: string[]): string[] {
  const ids = values.flatMap((value) => {
    const { ids, rest } = scanMessageIds(value);
    return ids.length ? ids : /^[^\s"<>()@]+@[^\s"<>()@]+$/.test(rest) ? [`<${rest}>`] : [];
  });
  return [...new Set(ids)];
}

/** One msg-id as the agent gives it, with or without its angle brackets, with one @ outside its quoted strings, literals and comments: https://www.rfc-editor.org/rfc/rfc5322#section-3.6.4 */
export function writtenMessageId(text: string): string | undefined {
  const written = text.trim();
  const { ids, rest } = scanMessageIds(written.startsWith("<") ? written : `<${written}>`);
  const id = ids.length === 1 && !rest ? ids[0]! : undefined;
  return id !== undefined && id.replace(/"(?:[^"\\]|\\.)*"|\[(?:[^\]\\]|\\.)*\]|\((?:[^()\\]|\\.)*\)/g, "").split("@").length === 2 ? id : undefined;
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
 * An automatic reply may skip email with Auto-Submitted other than "no", a Precedence or List-* field, or a MAILER-DAEMON
 * sender: https://www.rfc-editor.org/rfc/rfc3834.html#section-2
 */
function automatic(headers: Map<string, HeaderValue>, lines: ParsedMail["headerLines"], from: AddressObject | undefined): { automatic?: string } {
  // Auto-Submitted is a keyword, then perhaps parameters and comments; only "no" marks a person's email: https://www.rfc-editor.org/rfc/rfc3834.html#section-5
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
  if (/^(mailer-daemon|postmaster)@/.test(sender) || type?.value?.toLowerCase() === "multipart/report") {
    return { automatic: `Automatic: a delivery report${type?.params?.["report-type"] ? ` (${type.params["report-type"]})` : ""}` };
  }
  return {};
}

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
  const line = lines[header]!.trim();
  const before = lines[header - 1]?.trim() ?? "";
  if (before && !said(before) && (/<$/.test(before) || /^[^<]*>/.test(line) || (/>$/.test(before) && /^\S+[:：]$/.test(line)))) header--;
  const kept = lines.slice(0, header).join("\n").trimEnd();
  if (!kept) return { text };
  return { text: kept, quote: lines.slice(header, end).join("\n") };
}

export function conversationName(subject: string): string {
  let name = subject.trim();
  for (let before = ""; before !== name; ) {
    before = name;
    name = name.replace(/^(?:re|fwd?|aw|wg|sv|vs|antw|tr|rv|回复|答复|回覆|转发|轉寄|轉發)\s*(?:\[\d+\]|\(\d+\))?\s*[:：]\s*/i, "").trim();
  }
  return name;
}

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

export function htmlOf(text: string, signature?: string): string {
  const body = markdown.parse(text, { async: false });
  const sign = signature ? `<div class="signature" style="color:#555">-- <br>${markdown.parse(signature, { async: false })}</div>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>${body}${sign}</body></html>`;
}

export function plainOf(text: string, signature?: string): string {
  return signature ? `${text}\n\n-- \n${signature}` : text;
}
