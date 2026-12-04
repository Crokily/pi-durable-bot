// Markdown helpers that more than one channel uses.
import { parseMarkdown } from "chat";

interface MarkdownNode {
  type: string;
  url?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
}

/** How a bare URL touches the text around it. */
export interface UrlTouch {
  /** A character outside ASCII comes right before the URL (past * _ ~), such as "：" in "链接：https://…". */
  before: boolean;
  /**
   * After the URL comes text outside ASCII that an app which ends a URL only at a space or < would take into it, such
   * as "，看看" in "https://…，看看".
   */
  after: boolean;
  /** The character right after the URL, or "" at the end of the text. */
  next: string;
}

/**
 * Markdown with each bare http(s) URL that touches other text written as `write` gives it, such as an explicit link,
 * so that a chat app does not read its ends wrong: many apps link a bare URL only after a space, and end it only at a
 * space, so "链接：https://…，看看" is no link, or a link to "https://…，看看". A URL ends where GitHub's Markdown ends
 * it, and also at punctuation, a symbol or a space outside ASCII, such as "，", "。", "）" or "、"; letters stay in
 * it, as in https://ja.wikipedia.org/wiki/東京, and so do the middle dots and hyphens of names (·, ・, ‐). `write` gives
 * the URL's new text, or undefined to leave it as it is. URLs in code, in links, next to HTML or with a backslash stay
 * as they are, and so does everything else in the text. A URL whose new text would not read as one link stays too.
 */
export function linkBareUrls(markdown: string, write: (url: string, touch: UrlTouch) => string | undefined): string {
  if (!/https?:\/\//i.test(markdown)) return markdown;
  // Where each bare URL ends that GitHub's Markdown would go on with.
  const cuts: number[] = [];
  bareUrls(markdown, (from, to) => {
    for (let i = markdown.indexOf("//", from) + 2; i < to; ) {
      if (endsUrl(markdown, i)) cuts.push(i);
      i += markdown.codePointAt(i)! > 0xffff ? 2 : 1;
    }
  });
  // The text as GitHub's Markdown reads it with a space at each of those ends: its URLs, and the emphasis around them.
  let probe = "";
  let at = 0;
  for (const cut of cuts) {
    probe += `${markdown.slice(at, cut)} `;
    at = cut;
  }
  probe += markdown.slice(at);
  const original = (offset: number) => offset - cuts.filter((cut, k) => cut + k < offset).length;
  const edits: { from: number; to: number; text: string }[] = [];
  bareUrls(probe, (start, stop, parent) => {
    const from = original(start);
    let end = original(stop);
    // GitHub's Markdown leaves a *, _ or ~ at the end out of a URL. It is the URL's, as in "?key=abc_", unless it
    // closes emphasis, as in "**https://…**".
    const marks = /^[*_~]+/.exec(markdown.slice(end))?.[0];
    const closes = /^(emphasis|strong|delete)$/.test(parent.type) && /^[*_~]+$/.test(probe.slice(stop, parent.position?.end.offset));
    if (marks && !closes) end += marks.length;
    // A spoiler's || (Discord, Telegram) is not the URL's either.
    while (markdown[end - 1] === "|") end--;
    const url = markdown.slice(from, end);
    let previous = from - 1;
    while (previous >= 0 && "*_~".includes(markdown[previous]!)) previous--;
    const touch = {
      before: previous >= 0 && markdown.charCodeAt(previous) > 0x7f,
      after: /^[^\s<]*[^\s\x00-\x7f]/.test(markdown.slice(end)),
      next: [...markdown.slice(end, end + 2)][0] ?? "",
    };
    const text = write(url, touch);
    if (text !== undefined && text !== url) edits.push({ from, to: end, text });
  });
  // Each new text must read as one link, in its place; one that does not stays as it was.
  for (let tries = 0; edits.length && tries < 3; tries++) {
    let out = "";
    at = 0;
    const spans: [number, number][] = [];
    for (const edit of edits) {
      out += markdown.slice(at, edit.from);
      spans.push([out.length, out.length + edit.text.length]);
      out += edit.text;
      at = edit.to;
    }
    out += markdown.slice(at);
    const links = new Set<string>();
    const collect = (node: MarkdownNode) => {
      if (node.type === "link") links.add(`${node.position?.start.offset}-${node.position?.end.offset}`);
      node.children?.forEach(collect);
    };
    collect(parseMarkdown(out) as MarkdownNode);
    const kept = edits.filter((_, i) => links.has(`${spans[i]![0]}-${spans[i]![1]}`));
    if (kept.length === edits.length) return out;
    edits.splice(0, edits.length, ...kept);
  }
  return markdown;
}

/**
 * Each bare http(s) URL of the Markdown, in order: where it is, and the node it is in. Not those in links, next to
 * inline HTML (which keeps the text between its tags, as in <code>…</code>), or with a backslash.
 */
function bareUrls(markdown: string, each: (from: number, to: number, parent: MarkdownNode) => void): void {
  const visit = (node: MarkdownNode) => {
    if (node.type === "link" || node.type === "linkReference") return;
    if (!FLOW.has(node.type) && node.children?.some((child) => child.type === "html")) return;
    for (const child of node.children ?? []) {
      if (child.type !== "link") {
        visit(child);
        continue;
      }
      const from = child.position?.start.offset;
      const to = child.position?.end.offset;
      if (from === undefined || to === undefined) continue;
      const written = markdown.slice(from, to);
      // A URL written as it is (not <url> or [text](url)): its text is its address.
      if (written === child.url && /^https?:\/\//i.test(written) && !written.includes("\\")) each(from, to, node);
    }
  };
  visit(parseMarkdown(markdown) as MarkdownNode);
}

/** Markdown nodes that hold blocks, not text: HTML in them is a block of its own. */
const FLOW = new Set(["root", "blockquote", "list", "listItem", "footnoteDefinition", "table", "tableRow"]);

/**
 * Whether the character at `i` ends a URL that GitHub's Markdown would go on with: punctuation, a symbol or a space
 * outside ASCII, but not the middle dot or hyphen inside a name (·, ・, ･, ‐, ‑), nor a dash between ASCII letters or
 * digits, as in https://en.wikipedia.org/wiki/2024–25_NBA_season.
 */
function endsUrl(text: string, i: number): boolean {
  const c = text.codePointAt(i)!;
  if (c <= 0x7f || c === 0xb7 || c === 0x30fb || c === 0xff65 || c === 0x2010 || c === 0x2011) return false;
  const char = String.fromCodePoint(c);
  if (/\p{Pd}/u.test(char) && /[A-Za-z0-9]/.test(text[i - 1] ?? "") && /[A-Za-z0-9]/.test(text[i + char.length] ?? "")) return false;
  return /[\p{P}\p{S}\p{Z}]/u.test(char);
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
