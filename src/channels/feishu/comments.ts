export interface DocFile {
  readonly type: string;
  readonly token: string;
}

/** One of the three, as `type` says; an answer may carry the other two empty: https://open.feishu.cn/document/server-docs/docs/CommentAPI/batch_query */
export interface CommentElement {
  readonly type?: string;
  readonly text_run?: { readonly text?: string | null };
  readonly docs_link?: { readonly url?: string | null };
  readonly person?: { readonly user_id?: string | null };
}

export interface CommentReply {
  readonly reply_id?: string;
  readonly user_id?: string;
  readonly create_time?: number;
  readonly content?: { readonly elements?: readonly CommentElement[] };
}

export interface DocComment {
  readonly comment_id?: string;
  readonly quote?: string;
  readonly has_more?: boolean;
  readonly reply_list?: { readonly replies?: readonly CommentReply[] };
}

export interface CommentRead {
  readonly quote?: string;
  readonly before: readonly CommentReply[];
  readonly reply?: CommentReply;
}

export interface CommentNotice {
  readonly file: DocFile;
  readonly comment: string;
  readonly reply?: string;
  readonly by?: string;
  readonly mentioned: boolean;
}

/** Feishu documents only the document and the people in notice_meta, and tenants also get the rest there: https://github.com/Crokily/pi-durable-bot/issues/341 */
export function commentNotice(e: any): CommentNotice | undefined {
  const all = { ...e, ...e.notice_meta };
  if (!all.file_token || !all.comment_id) return undefined;
  return {
    file: { type: all.file_type ?? "docx", token: all.file_token },
    comment: all.comment_id,
    ...(all.reply_id ? { reply: all.reply_id } : {}),
    ...(all.from_open_id ? { by: all.from_open_id } : {}),
    mentioned: all.is_mentioned === true,
  };
}

export const personsIn = (reply: CommentReply | undefined): string[] =>
  (reply?.content?.elements ?? []).flatMap((element) => (element.type === "person" && element.person?.user_id ? [element.person.user_id] : []));

export function commentText(reply: CommentReply | undefined, name: (id: string) => string | undefined): string {
  return (reply?.content?.elements ?? [])
    .map((element) => {
      if (element.type === "person") return `@${name(element.person?.user_id ?? "") ?? element.person?.user_id ?? "?"}`;
      if (element.type === "docs_link") return element.docs_link?.url ?? "";
      return (element.text_run?.text ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
    })
    .join("");
}

/** Feishu wants < and > escaped: https://github.com/larksuite/cli/blob/main/shortcuts/drive/drive_add_comment.go */
export function commentElements(text: string, mention: RegExp): CommentElement[] {
  const run = (part: string): CommentElement[] => (part ? [{ type: "text_run", text_run: { text: part.replaceAll("<", "&lt;").replaceAll(">", "&gt;") } }] : []);
  const elements: CommentElement[] = [];
  let at = 0;
  for (const found of text.matchAll(mention)) {
    elements.push(...run(text.slice(at, found.index)), { type: "person", person: { user_id: found[1]! } });
    at = found.index + found[0].length;
  }
  return [...elements, ...run(text.slice(at))];
}

/** 100 elements: https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment-reply/create. 10,000 characters in all: https://github.com/larksuite/cli/blob/main/shortcuts/drive/drive_add_comment.go */
const MAX_ELEMENTS = 100;
const MAX_CHARS = 10_000;

export function commentTooLong(elements: readonly CommentElement[]): string | undefined {
  const chars = elements.reduce((sum, element) => sum + [...commentText({ content: { elements: [element] } }, () => "")].length, 0);
  if (chars > MAX_CHARS) return `a reply in a comment holds at most ${MAX_CHARS} characters, and this one has ${chars}: send it in parts`;
  if (elements.length > MAX_ELEMENTS) return `a reply in a comment holds at most ${MAX_ELEMENTS} mentions and pieces of text between them, and this one has ${elements.length}: send it in parts`;
  return undefined;
}

export const sameWords = (a: CommentReply, b: CommentReply): boolean => {
  const words = (reply: CommentReply) => commentText(reply, () => undefined).replace(/\s+/g, " ").trim();
  return words(a) === words(b);
};
