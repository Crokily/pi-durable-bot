// Markdown helpers that more than one channel uses.
import { parseMarkdown } from "chat";

interface MarkdownNode {
  type: string;
  url?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
}

/** Where a bare URL touches other text: right before it, or right after it. */
export interface UrlTouch {
  /** A character outside ASCII comes right before the URL, such as "：" in "链接：https://…". */
  before: boolean;
  /**
   * Right after the URL comes a character outside ASCII, such as "，" in "https://…，看看", or text that a reader who
   * ends a URL only at a space would take into it.
   */
  after: boolean;
}

/**
 * Markdown with each bare http(s) URL that touches other text written as `write` gives it, such as an explicit link,
 * so that a chat app does not read its ends wrong: many apps link a bare URL only after a space, and end it only at a
 * space, so "链接：https://…，看看" is no link, or a link to "https://…，看看". A URL ends where GitHub's Markdown ends
 * it, and also at punctuation, a symbol or a space outside ASCII, such as "，", "。", "）" or "、"; letters stay in
 * it, as in https://ja.wikipedia.org/wiki/東京, and so do the middle dots and hyphens of names (·, ・, ‐). `write` gives
 * the URL's new text, or undefined to leave it as it is. URLs in code, in links, next to HTML or with a backslash stay
 * as they are, and so does everything else in the text. If a new text would not read as one link, nothing changes.
 */
export function linkBareUrls(markdown: string, write: (url: string, touch: UrlTouch) => string | undefined): string {
  if (!/https?:\/\//i.test(markdown)) return markdown;
  const edits: { from: number; to: number; text: string }[] = [];
  // A part of the text, from `offset`, with the links GitHub's Markdown reads in it.
  const scan = (source: string, offset: number) => {
    const visit = (node: MarkdownNode) => {
      if (node.type === "link" || node.type === "linkReference") return;
      // Inline HTML, such as <code>…</code>, keeps the text between its tags as Markdown text.
      if (node.children?.some((child) => child.type === "html")) return;
      for (const child of node.children ?? []) {
        if (child.type === "link") bare(child, source, offset);
        else visit(child);
      }
    };
    visit(parseMarkdown(source) as MarkdownNode);
  };
  const bare = (link: MarkdownNode, source: string, offset: number) => {
    const start = link.position?.start.offset;
    const end = link.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const written = source.slice(start, end);
    // A URL written as it is (not <url> or [text](url)), whose text is its address.
    if (written !== link.url || !/^https?:\/\//i.test(written) || written.includes("\\")) return;
    const from = offset + start;
    let url = written;
    let rest: number | undefined;
    for (let i = written.indexOf("//") + 2; i < written.length; ) {
      const c = written.codePointAt(i)!;
      if (endsUrl(c)) {
        rest = i;
        break;
      }
      i += c > 0xffff ? 2 : 1;
    }
    if (rest !== undefined) {
      // What GitHub's Markdown reads as a URL in the text before that character: without punctuation at its end.
      const before = written.slice(0, rest).replace(/\|+$/, "");
      const first = (parseMarkdown(before) as MarkdownNode).children?.[0]?.children?.[0];
      if (first?.type !== "link" || first.position?.start.offset !== 0) return;
      url = before.slice(0, first.position.end.offset);
      // A *, _ or ~ there closes emphasis only when the line has one before the URL; else it is the URL's, as in "?key=abc_".
      const line = markdown.slice(markdown.lastIndexOf("\n", from - 1) + 1, from);
      while (url.length < before.length && "*_~".includes(before[url.length]!) && !line.includes(before[url.length]!)) url = before.slice(0, url.length + 1);
    }
    let previous = from - 1;
    while (previous >= 0 && "*_~".includes(markdown[previous]!)) previous--;
    const touch = {
      before: previous >= 0 && markdown.charCodeAt(previous) > 0x7f,
      after: rest !== undefined || (from + url.length < markdown.length && markdown.charCodeAt(from + url.length) > 0x7f),
    };
    const text = write(url, touch);
    if (text === undefined || text === url) return;
    edits.push({ from, to: from + url.length, text });
    // The text after the end that this URL now has may hold more URLs.
    if (rest !== undefined) scan(written.slice(rest), from + rest);
  };
  scan(markdown, 0);
  if (!edits.length) return markdown;
  edits.sort((a, b) => a.from - b.from);
  let out = "";
  let at = 0;
  const starts: [number, number][] = [];
  for (const edit of edits) {
    out += markdown.slice(at, edit.from);
    starts.push([out.length, out.length + edit.text.length]);
    out += edit.text;
    at = edit.to;
  }
  out += markdown.slice(at);
  // Each new text must read as one link, in its place.
  const links = new Set<string>();
  const collect = (node: MarkdownNode) => {
    if (node.type === "link") links.add(`${node.position?.start.offset}-${node.position?.end.offset}`);
    node.children?.forEach(collect);
  };
  collect(parseMarkdown(out) as MarkdownNode);
  return starts.every(([from, to]) => links.has(`${from}-${to}`)) ? out : markdown;
}

/**
 * Whether a character ends a URL that GitHub's Markdown would go on with: punctuation, a symbol or a space outside
 * ASCII, but not the middle dot or hyphen inside a name (·, ・, ･, ‐, ‑).
 */
function endsUrl(c: number): boolean {
  if (c <= 0x7f || c === 0xb7 || c === 0x30fb || c === 0xff65 || c === 0x2010 || c === 0x2011) return false;
  return /[\p{P}\p{S}\p{Z}]/u.test(String.fromCodePoint(c));
}

/**
 * Markdown with each line break inside a paragraph made a hard break (two spaces before it). Telegram and Feishu read
 * Markdown as GitHub does, where a single line break is a space, so a bot's lines, one per item as people write in a
 * chat, would show as one line. Line breaks inside inline code or HTML stay as they are.
 */
export function keepLineBreaks(markdown: string): string {
  const at: number[] = [];
  const range = (node: MarkdownNode) => [node.position?.start.offset ?? 0, node.position?.end.offset ?? 0] as const;
  const visit = (node: MarkdownNode) => {
    if (node.type !== "paragraph") {
      node.children?.forEach(visit);
      return;
    }
    const skip: (readonly [number, number])[] = [];
    const inline = (child: MarkdownNode) => (child.type === "inlineCode" || child.type === "html" ? skip.push(range(child)) : child.children?.forEach(inline));
    node.children?.forEach(inline);
    const [start, end] = range(node);
    for (let i = markdown.indexOf("\n", start); i !== -1 && i < end; i = markdown.indexOf("\n", i + 1)) {
      if (skip.some(([from, to]) => i >= from && i < to)) continue;
      const lineEnd = markdown[i - 1] === "\r" ? i - 1 : i;
      let backslashes = 0;
      while (markdown[lineEnd - 1 - backslashes] === "\\") backslashes++;
      // Already a hard break: two spaces, or a backslash that is not itself escaped.
      if (!markdown.endsWith("  ", lineEnd) && backslashes % 2 === 0) at.push(lineEnd);
    }
  };
  visit(parseMarkdown(markdown) as MarkdownNode);
  let out = "";
  let from = 0;
  for (const i of at) {
    out += `${markdown.slice(from, i)}  `;
    from = i;
  }
  return out + markdown.slice(from);
}
