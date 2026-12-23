import { readFileSync } from "node:fs";
import { type FakeFeishu, type FakeRequest, Reply } from "./feishu.ts";

export interface FakeReplyElement {
  type: "text_run" | "docs_link" | "person";
  text_run?: { text: string };
  docs_link?: { url: string };
  person?: { user_id: string };
}

interface FakeCommentReply {
  reply_id: string;
  user_id: string;
  create_time: number;
  update_time: number;
  content: { elements: FakeReplyElement[] };
  extra: { image_list: string[] };
}

interface FakeComment {
  comment_id: string;
  user_id: string;
  create_time: number;
  is_solved: boolean;
  is_whole: boolean;
  quote: string;
  replies: FakeCommentReply[];
}

interface FakeDoc {
  type: string;
  title: string;
  comments: FakeComment[];
}

export const said = (text: string): FakeReplyElement => ({ type: "text_run", text_run: { text } });
export const mention = (user_id: string): FakeReplyElement => ({ type: "person", person: { user_id } });

function registeredScopes(): string[] {
  const script = readFileSync(new URL("../../skills/feishu-channel/register.mjs", import.meta.url), "utf8");
  return [.../const SCOPES = \[([^\]]*)\]/.exec(script)![1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
}

const READ = ["docs:document.comment:read", "drive:drive", "drive:drive:readonly"];
const REPLIES_WITH_THE_COMMENT = 20;

// The answers and errors are those of https://open.feishu.cn/document/server-docs/docs/CommentAPI/batch_query and the pages beside it.
export class FakeDocs {
  scopes = new Set(registeredScopes());
  readonly #fake: FakeFeishu;
  readonly #docs = new Map<string, FakeDoc>();
  readonly #reactions = new Set<string>();
  readonly typingSeen: string[] = [];
  readsBeforeNewestShows = 0;
  insteadOfNextAnswer?: () => unknown;
  #last = 7_600_000_000_000_000_000n;

  constructor(fake: FakeFeishu) {
    this.#fake = fake;
    const files = "/drive/v1/files/(\\w+)/comments";
    this.#route("GET", files, READ, (request, doc) => {
      const size = Math.min(Number(request.query.get("page_size") ?? 50), 100);
      const from = Number(request.query.get("page_token") ?? 0);
      const end = from + size;
      return { items: doc.comments.slice(from, end).map(withReplies), has_more: end < doc.comments.length, ...(end < doc.comments.length ? { page_token: String(end) } : {}) };
    });
    this.#route("POST", `${files}/batch_query`, READ, (request, doc) => {
      const items = doc.comments.filter((comment) => request.body.comment_ids.includes(comment.comment_id));
      return { items: items.map((comment) => withReplies({ ...comment, replies: this.#shown(comment) })) };
    });
    this.#route("GET", `${files}/(\\d+)/replies`, READ, (request, doc, match) => {
      const comment = doc.comments.find((each) => each.comment_id === match[2]);
      if (!comment) return new Reply(404, { code: 1069307, msg: "not exist" });
      const replies = this.#shown(comment);
      const from = Number(request.query.get("page_token") ?? 0);
      const end = from + Number(request.query.get("page_size") ?? 50);
      return { items: replies.slice(from, end), has_more: end < replies.length, ...(end < replies.length ? { page_token: String(end) } : {}) };
    });
    this.#route("POST", `${files}/(\\d+)/replies`, ["docs:document.comment:create", "docs:doc", "drive:drive"], async (request, doc, match) => {
      const comment = doc.comments.find((each) => each.comment_id === match[2]);
      if (!comment) return new Reply(404, { code: 1069307, msg: "not exist" });
      const elements = request.body.content.elements as FakeReplyElement[];
      const chars = elements.reduce((sum, element) => sum + [...(element.text_run?.text ?? "").replace(/&[lg]t;/g, "<")].length, 0);
      if (comment.is_whole || comment.is_solved || chars > 10_000 || elements.length > 100) return new Reply(400, { code: 1069302, msg: "param error" });
      const reply = this.#write(comment, fake.bot.open_id, elements);
      const instead = this.insteadOfNextAnswer;
      this.insteadOfNextAnswer = undefined;
      return instead ? await instead() : reply;
    });
    this.#route("POST", "/drive/v2/files/(\\w+)/comments/reaction", ["docs:document.comment:create", "docs:document.comment:write_only"], (request) => {
      const { action, reaction_type, reply_id } = request.body;
      if (action === "add") {
        this.#reactions.add(`${reply_id} ${reaction_type}`);
        if (reaction_type === "Typing") this.typingSeen.push(reply_id);
      } else this.#reactions.delete(`${reply_id} ${reaction_type}`);
      return {};
    });
    fake.route("POST", "/drive/v1/metas/batch_query", (request) => {
      const refused = this.#refused(["drive:drive.metadata:readonly", "drive:drive"]);
      if (refused) return refused;
      const asked = request.body.request_docs as { doc_token: string; doc_type: string }[];
      return { metas: asked.flatMap(({ doc_token, doc_type }) => (this.#docs.get(doc_token)?.type === doc_type ? [{ doc_token, doc_type, title: this.#docs.get(doc_token)!.title }] : [])), failed_list: [] };
    });
  }

  add(type: string, token: string, title: string): void {
    this.#docs.set(token, { type, title, comments: [] });
  }

  comment(token: string, by: string, quote: string, elements: FakeReplyElement[], state: { is_whole?: boolean; is_solved?: boolean } = {}): { comment: string; reply: string } {
    const comment: FakeComment = { comment_id: this.#id(), user_id: by, create_time: seconds(), is_solved: false, is_whole: false, quote, replies: [], ...state };
    this.#docs.get(token)!.comments.push(comment);
    return { comment: comment.comment_id, reply: this.#write(comment, by, elements).reply_id };
  }

  reply(token: string, comment: string, by: string, elements: FakeReplyElement[]): string {
    return this.#write(this.#comment(token, comment), by, elements).reply_id;
  }

  replies(token: string, comment: string): { by: string; text: string }[] {
    return this.#comment(token, comment).replies.map((reply) => ({ by: reply.user_id, text: reply.content.elements.map((element) => element.text_run?.text ?? `@${element.person?.user_id}`).join("") }));
  }

  reactions(reply: string): string[] {
    return [...this.#reactions].filter((each) => each.startsWith(`${reply} `)).map((each) => each.split(" ")[1]!);
  }

  // The documented shape (https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/notice/events/comment_add), and the one a tenant got (https://github.com/Crokily/pi-durable-bot/issues/341).
  notice(token: string, comment: string, reply: string, shape: "documented" | "all in notice_meta" = "documented"): { schema: string; header: Record<string, string>; event: Record<string, unknown> } {
    const all = this.#comment(token, comment).replies;
    const written = all.find((each) => each.reply_id === reply)!;
    const { bot } = this.#fake;
    const ids = { comment_id: comment, reply_id: reply, is_mentioned: written.content.elements.some((element) => element.person?.user_id === bot.open_id) };
    return {
      schema: "2.0",
      header: { event_id: `ev-comment-${reply}`, event_type: "drive.notice.comment_add_v1", create_time: String(Date.now()), token: "verification-token-not-for-the-log", app_id: this.#fake.appId, tenant_key: "tenant" },
      event: {
        ...(shape === "documented" ? ids : {}),
        notice_meta: {
          ...(shape === "documented" ? {} : ids),
          file_type: this.#docs.get(token)!.type,
          file_token: token,
          from_user_id: { open_id: written.user_id, union_id: `on_${written.user_id}`, user_id: null },
          to_user_id: { open_id: bot.open_id, union_id: "on_bot", user_id: null },
          notice_type: all[0] === written ? "add_comment" : "add_reply",
        },
      },
    };
  }

  #comment(token: string, comment: string): FakeComment {
    return this.#docs.get(token)!.comments.find((each) => each.comment_id === comment)!;
  }

  #write(comment: FakeComment, by: string, elements: FakeReplyElement[]): FakeCommentReply {
    const reply = { reply_id: this.#id(), user_id: by, create_time: seconds(), update_time: seconds(), content: { elements }, extra: { image_list: [] } };
    comment.replies.push(reply);
    return reply;
  }

  #shown(comment: FakeComment): FakeCommentReply[] {
    if (this.readsBeforeNewestShows === 0) return comment.replies;
    this.readsBeforeNewestShows--;
    return comment.replies.slice(0, -1);
  }

  #id(): string {
    return String(++this.#last);
  }

  #refused(scopes: string[]): Reply | undefined {
    if (scopes.some((scope) => this.scopes.has(scope))) return undefined;
    return new Reply(400, { code: 99991672, msg: `Access denied. One of the following scopes is required: [${scopes.join(", ")}].` });
  }

  #route(method: string, path: string, scopes: string[], answer: (request: FakeRequest, doc: FakeDoc, match: RegExpExecArray) => unknown): void {
    this.#fake.route(method, path, (request, match) => {
      const refused = this.#refused(scopes);
      if (refused) return refused;
      const doc = this.#docs.get(match[1]!);
      if (!doc) return new Reply(404, { code: 1069307, msg: "not exist" });
      if (request.query.get("file_type") !== doc.type) return new Reply(400, { code: 1069302, msg: "param error" });
      return answer(request, doc, match);
    });
  }
}

const seconds = () => Math.floor(Date.now() / 1000);

function withReplies({ replies, ...comment }: FakeComment): Record<string, unknown> {
  const more = replies.length > REPLIES_WITH_THE_COMMENT;
  return { ...comment, has_more: more, ...(more ? { page_token: String(REPLIES_WITH_THE_COMMENT) } : {}), reply_list: { replies: replies.slice(0, REPLIES_WITH_THE_COMMENT) } };
}
