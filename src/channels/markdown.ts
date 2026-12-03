// Markdown helpers that more than one channel uses.
import { parseMarkdown } from "chat";

interface MarkdownNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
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
