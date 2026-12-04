import { describe, expect, it } from "vitest";
import { linkBareUrls, type UrlTouch } from "../src/channels/markdown.ts";

// Bare URLs that touch Chinese, Japanese or Korean text, written as explicit links for the chat apps that misread them.

/** Each bare URL that touches text outside ASCII as <url>, with what it touches. */
function angled(markdown: string): { text: string; seen: [string, UrlTouch][] } {
  const seen: [string, UrlTouch][] = [];
  const text = linkBareUrls(markdown, (url, touch) => {
    seen.push([url, touch]);
    return touch.before || touch.after || /[^\x00-\x7f]/.test(touch.next) ? `<${url}>` : undefined;
  });
  return { text, seen };
}

const link = (markdown: string) => angled(markdown).text;

describe("linkBareUrls", () => {
  it("finds a bare URL right after Chinese text or punctuation, as in Slack's real case", () => {
    expect(angled("两步都在这个链接里：https://coly.tail87b699.ts.net/d/abc/")).toEqual({
      text: "两步都在这个链接里：<https://coly.tail87b699.ts.net/d/abc/>",
      seen: [["https://coly.tail87b699.ts.net/d/abc/", { before: true, after: false, next: "" }]],
    });
    expect(link("看https://example.com/a")).toBe("看<https://example.com/a>");
    expect(link("链接\u3000https://example.com/a")).toBe("链接\u3000<https://example.com/a>");
    expect(link("👉https://example.com/a")).toBe("👉<https://example.com/a>");
  });

  it("ends a URL at punctuation, a symbol or a space outside ASCII, which GitHub's Markdown would take in", () => {
    expect(angled("链接 https://example.com/a，看看")).toEqual({ text: "链接 <https://example.com/a>，看看", seen: [["https://example.com/a", { before: false, after: true, next: "，" }]] });
    expect(link("见 https://example.com/a。")).toBe("见 <https://example.com/a>。");
    expect(link("（https://example.com/a）")).toBe("（<https://example.com/a>）");
    expect(link("「https://example.com/a」と『https://example.com/b』")).toBe("「<https://example.com/a>」と『<https://example.com/b>』");
    expect(link("“https://example.com/a”……")).toBe("“<https://example.com/a>”……");
    // An app that ends a URL at any space stops at an ideographic space; one that ends it only at an ASCII space does not.
    expect(angled("https://example.com/a\u3000看看")).toEqual({ text: "<https://example.com/a>\u3000看看", seen: [["https://example.com/a", { before: false, after: false, next: "\u3000" }]] });
    expect(link("https://example.com/a👍")).toBe("<https://example.com/a>👍");
    // Several URLs in a row: each its own link.
    expect(link("https://example.com/a、https://example.com/b、https://example.com/c")).toBe("<https://example.com/a>、<https://example.com/b>、<https://example.com/c>");
    expect(link("链接：https://example.com/a，看 https://example.com/b。")).toBe("链接：<https://example.com/a>，看 <https://example.com/b>。");
  });

  it("keeps letters, and the middle dots and hyphens of names, in the URL", () => {
    expect(link("https://en.wikipedia.org/wiki/東京 是首都")).toBe("https://en.wikipedia.org/wiki/東京 是首都");
    expect(link("见 https://ja.wikipedia.org/wiki/ジョン・レノン。")).toBe("见 <https://ja.wikipedia.org/wiki/ジョン・レノン>。");
    expect(link("见 https://zh.wikipedia.org/wiki/迈克尔·杰克逊，")).toBe("见 <https://zh.wikipedia.org/wiki/迈克尔·杰克逊>，");
    expect(link("见 https://ja.wikipedia.org/wiki/佐々木。")).toBe("见 <https://ja.wikipedia.org/wiki/佐々木>。");
    expect(link("链接：https://example.com/?q=東京&x=1，看")).toBe("链接：<https://example.com/?q=東京&x=1>，看");
    // Letters right after a URL are taken in, as every app does: there is no telling where it ends.
    expect(angled("打开 https://example.com/a查看")).toEqual({ text: "打开 https://example.com/a查看", seen: [["https://example.com/a查看", { before: false, after: false, next: "" }]] });
    // A dash between ASCII letters or digits, as in English Wikipedia's titles.
    expect(link("见 https://en.wikipedia.org/wiki/2024–25_NBA_season。")).toBe("见 <https://en.wikipedia.org/wiki/2024–25_NBA_season>。");
    expect(link("See https://en.wikipedia.org/wiki/Mexican–American_War")).toBe("See https://en.wikipedia.org/wiki/Mexican–American_War");
    expect(link("链接 https://example.com/a——看看")).toBe("链接 <https://example.com/a>——看看");
  });

  it("leaves punctuation at the end out, as GitHub's Markdown does, but keeps a _ or ~ that closes no emphasis", () => {
    expect(link("(https://example.com/a)。")).toBe("(<https://example.com/a>)。");
    expect(link("见 https://example.com/a.，")).toBe("见 <https://example.com/a>.，");
    expect(link("token: https://example.com/?key=abc_，看")).toBe("token: <https://example.com/?key=abc_>，看");
    expect(link("file_name: https://example.com/?key=abc_，看")).toBe("file_name: <https://example.com/?key=abc_>，看");
    expect(link("看**https://example.com/a**，看")).toBe("看**<https://example.com/a>**，看");
    expect(link("下载：https://example.com/?key=abc_")).toBe("下载：<https://example.com/?key=abc_>");
    expect(link("下载：**https://example.com/?key=abc**")).toBe("下载：**<https://example.com/?key=abc>**");
    expect(link("见 https://example.com/~me~，看")).toBe("见 <https://example.com/~me~>，看");
    expect(link("链接：**https://example.com/a**，看看")).toBe("链接：**<https://example.com/a>**，看看");
    expect(link("**链接：https://example.com/a**，看看")).toBe("**链接：<https://example.com/a>**，看看");
    expect(link("_见 https://example.com/a_，看")).toBe("_见 <https://example.com/a>_，看");
    expect(link("~~旧：https://example.com/a~~，看")).toBe("~~旧：<https://example.com/a>~~，看");
    expect(link("||https://example.com/a||，看")).toBe("||<https://example.com/a>||，看");
    // What came after the URL is Markdown again.
    expect(link("https://example.com/a，**重要**")).toBe("<https://example.com/a>，**重要**");
  });

  it("finds them in lists, quotes, tables and headings, and next to a link or a block of HTML", () => {
    expect(link("清单：https://example.com/a，另见[源码](https://example.com/b)。")).toBe("清单：<https://example.com/a>，另见[源码](https://example.com/b)。");
    expect(link("<br>\n\n链接：https://example.com/a，看")).toBe("<br>\n\n链接：<https://example.com/a>，看");
    expect(link("- 列表：https://example.com/a，看\n- 二：https://example.com/b")).toBe("- 列表：<https://example.com/a>，看\n- 二：<https://example.com/b>");
    expect(link("> 引用：https://example.com/a")).toBe("> 引用：<https://example.com/a>");
    expect(link("| 名 | 链接 |\n|---|---|\n| a | 见https://example.com/a，看 |")).toBe("| 名 | 链接 |\n|---|---|\n| a | 见<https://example.com/a>，看 |");
    expect(link("## 文档：https://example.com/a")).toBe("## 文档：<https://example.com/a>");
  });

  it("leaves URLs in code, in links and next to HTML as they are, and all text without a touching URL", () => {
    for (const text of [
      "`链接：https://example.com/a，看`",
      "```\n链接：https://example.com/a，看\n```",
      "    链接：https://example.com/a，看",
      "[链接：https://example.com/a，看](https://example.com/b)",
      "链接：[https://example.com/a](https://example.com/a)，看",
      "链接：<https://example.com/a>，看",
      "![图：https://example.com/a，看](https://example.com/b.png)",
      "<code>链接：https://example.com/a，看</code>",
      "链接：https://example.com/a\\_b，看",
      "see https://example.com/a. And (https://example.com/b), or https://example.com/c?x=1!",
      "链接 https://example.com/a 看看",
      "no URL here，看看",
      "链接：www.example.com",
    ]) {
      expect(link(text)).toBe(text);
    }
    // A URL that write leaves as it is.
    expect(linkBareUrls("链接：https://example.com/a，看", () => undefined)).toBe("链接：https://example.com/a，看");
  });

  it("leaves a URL as it is when its new text would not read as one link, and writes the others", () => {
    expect(linkBareUrls("链接：https://example.com/a，看", (url) => `[${url}`)).toBe("链接：https://example.com/a，看");
    expect(linkBareUrls("链接：https://example.com/a，看", (url) => `\`${url}\``)).toBe("链接：https://example.com/a，看");
    const some = (url: string) => (url.endsWith("b") ? `[${url}` : `<${url}>`);
    expect(linkBareUrls("一：https://example.com/a，二：https://example.com/b，三：https://example.com/c。", some)).toBe(
      "一：<https://example.com/a>，二：https://example.com/b，三：<https://example.com/c>。",
    );
  });
});
