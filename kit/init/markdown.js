import { copyButton, h, outLink } from "./ui.js";

// A small Markdown reader for messages. Unknown syntax (including HTML and
// images) stays text. No remote resources, even for a valid Markdown image.
function inline(node, text, depth = 0) {
  if (depth > 6) return node.append(text);
  const token = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(\*\*|__)(.+?)\4|\*([^*\n]+)\*|~~(?!~)(.+?)~~|https?:\/\/[^\s<>"'，。！？、）]+/gi;
  let start = 0;
  for (const match of text.matchAll(token)) {
    const [all, code, label, href, bold, strong, em, struck] = match;
    node.append(text.slice(start, match.index));
    if (code) node.append(h("code", {}, code));
    else if (href) node.append(outLink(href, label));
    else if (bold || em || struck) {
      const child = h(bold ? "strong" : em ? "em" : "del");
      inline(child, strong || em || struck, depth + 1);
      node.append(child);
    } else {
      const url = all.replace(/[.,;:!?)]+$/, "");
      node.append(outLink(url, url), all.slice(url.length));
    }
    start = match.index + all.length;
  }
  node.append(text.slice(start));
}

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((s) => s.trim());
const listItem = /^\s*(\d+[.)]|[-*+])\s+(.+)$/;
const title = /^#{1,6}\s+(.+)$/;
const fence = /^\s*(```|~~~)/;
const header = (rows, i) => rows[i]?.includes("|") && rows[i + 1]?.includes("|") && cells(rows[i + 1]).every((s) => /^:?-{3,}:?$/.test(s));

export function markdown(text) {
  const content = document.createDocumentFragment();
  const rows = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  function formatted(tag, value) {
    const node = h(tag);
    inline(node, value);
    return node;
  }
  while (i < rows.length) {
    const row = rows[i];
    const marker = row.match(fence)?.[1];
    if (!row.trim()) i++;
    else if (marker) {
      const lines = [];
      i++;
      while (i < rows.length && rows[i].trim() !== marker) lines.push(rows[i++]);
      i++;
      const code = h("code", {}, lines.join("\n"));
      content.append(h("div.snippet", {}, copyButton(code), h("pre", { tabindex: 0 }, code)));
    } else if (header(rows, i)) {
      const table = h(
        "table",
        {},
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            cells(row).map((s) => formatted("th", s)),
          ),
        ),
      );
      const body = h("tbody");
      i += 2;
      while (rows[i]?.includes("|"))
        body.append(
          h(
            "tr",
            {},
            cells(rows[i++]).map((s) => formatted("td", s)),
          ),
        );
      table.append(body);
      content.append(h("div.scroll", { tabindex: 0 }, table));
    } else if (listItem.test(row)) {
      const ordered = /^\s*\d/.test(row);
      const list = h(ordered ? "ol" : "ul");
      if (ordered) list.start = parseInt(row, 10) || 1;
      while (i < rows.length && listItem.test(rows[i]) && ordered === /^\s*\d/.test(rows[i])) {
        list.append(formatted("li", rows[i++].match(listItem)[2]));
      }
      content.append(list);
    } else if (title.test(row)) {
      content.append(formatted("h2", rows[i++].match(title)[1]));
    } else if (row.startsWith("> ")) {
      content.append(formatted("blockquote", rows[i++].slice(2)));
    } else {
      const lines = [rows[i++]];
      while (rows[i]?.trim() && !fence.test(rows[i]) && !listItem.test(rows[i]) && !title.test(rows[i]) && !header(rows, i) && !rows[i].startsWith("> ")) {
        lines.push(rows[i++]);
      }
      content.append(formatted("p", lines.join("\n")));
    }
  }
  return content;
}
