import { parseMarkdown } from "chat";
import type { MarkdownNode } from "../markdown.ts";

type Node = MarkdownNode & { value?: string; alt?: string };

export function plainText(markdown: string): string {
  let out = "";
  let at = 0;
  const put = (from: number, to: number, text = "") => {
    out += markdown.slice(at, from) + text;
    at = to;
  };
  const visit = (node: Node): void => {
    const { type, url = "", value = "", alt = "", children = [] } = node as Node & { children?: Node[] };
    const [from, to] = spanOf(node);
    const [first, last] = [children[0], children.at(-1)];
    const written = markdown.slice(from, to);
    if (type === "inlineCode" || type === "code") return put(from, to, value);
    if (type === "image") return put(from, to, alt ? `${alt} (${url})` : url);
    if (type === "text") return put(from, to, written.replace(/\\([^\w\s])/g, "$1"));
    const marked = /^(?:strong|emphasis|delete|heading)$/.test(type) || (type === "link" && written.startsWith("["));
    if (marked && first) put(from, spanOf(first)[0]);
    children.forEach((child, i) => {
      if (type === "table" && i === 1) put(spanOf(first!)[1], spanOf(child)[0], "\n");
      visit(child);
    });
    if (marked && last) put(spanOf(last)[1], to, type === "link" && markdown.slice(spanOf(first!)[0], spanOf(last)[1]) !== url ? ` (${url})` : "");
  };
  visit(parseMarkdown(markdown) as Node);
  return out + markdown.slice(at);
}

const spanOf = ({ position }: MarkdownNode): [number, number] => [position?.start.offset ?? 0, position?.end.offset ?? 0];
