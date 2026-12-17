// A language change waits across screens, including a POST begun by the
// previous one's caller (create -> chat Start). Long polls never hold it up.
const posts = new Set();
export async function waitForPosts() {
  while (posts.size) await Promise.allSettled(posts);
}

// A GET can finish between location.reload() and unload. Its answer must
// not start another action or change the screen the new page will resume.
let leaving = false;
export function stopRequests() {
  leaving = true;
}

// The only wire adapter. A scope belongs to one screen. Requests with the same key
// supersede one another, including after fetch resolves but before the body arrives.
export function requests(prefix = "") {
  const life = new AbortController();
  const pending = new Map();
  let sequence = 0;

  function cancel(key) {
    pending.get(key)?.controller.abort();
    pending.delete(key);
  }

  function call(path, body, key = path) {
    const request = send(path, body, key);
    if (body === undefined) return request;
    const post = request.finally(() => posts.delete(post));
    posts.add(post);
    return post;
  }

  async function send(path, body, key) {
    if (leaving) return;
    cancel(key);
    const action = { id: ++sequence, controller: new AbortController() };
    pending.set(key, action);
    const signal = AbortSignal.any([life.signal, action.controller.signal, AbortSignal.timeout(path.startsWith("state") ? 35000 : 120000)]);
    const file = body instanceof File;
    let result;
    try {
      // Keep fetch's default mode: with no-referrer, mode "same-origin" makes Firefox and WebKit send Origin: null on POST.
      const response = await fetch(prefix + path, {
        signal,
        cache: "no-store",
        redirect: "error",
        method: body === undefined ? "GET" : "POST",
        headers: file
          ? { "x-file-name": encodeURIComponent(body.name), "content-type": body.type || "application/octet-stream" }
          : body === undefined
            ? undefined
            : { "content-type": "application/json" },
        body: file ? body : JSON.stringify(body),
      });
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
      const ok = response.ok && data.ok !== false;
      // Do not advance a screen or a poll cursor on an incomplete reply.
      if (ok) {
        if (body !== undefined && data.ok !== true) throw new Error();
        if (
          key === "state" &&
          typeof data.state !== "string" &&
          !(typeof data.cursor === "string" && data.status && Array.isArray(data.lines) && Array.isArray(data.open))
        )
          throw new Error();
        if (path === "ais" && !["ready", "subscriptions", "more", "apiKey", "local"].every((name) => Array.isArray(data[name]))) throw new Error();
        if ((path.startsWith("models?") || (path === "local" && !body.model)) && !Array.isArray(data.models)) throw new Error();
        if ((path === "try" || (path === "local" && body.model)) && !data.model) throw new Error();
        if (path === "send" && !data.message) throw new Error();
        if (path === "create") {
          if (!data.bot?.name) throw new Error();
          // Keep the same shape as state.bot when resuming a hand-off.
          data.bot = { ...data.bot, chat: data.chat, handoff: data.handoff };
        }
      }
      result = { ...data, ok, http: response.status };
      if (!ok) {
        result.code ??= response.status === 404 ? "missing" : response.status === 410 ? "ended" : "failed";
      }
    } catch {
      result = { ok: false, code: "offline" };
    }
    if (leaving || life.signal.aborted || pending.get(key)?.id !== action.id) return;
    pending.delete(key);
    return result;
  }

  return {
    signal: life.signal,
    dispose: () => life.abort(),
    cancel,
    state: (after) => call(after == null ? "state" : "state?after=" + encodeURIComponent(after), undefined, "state"),
    start: (handoff) => call("start", { handoff }),
    decline: () => call("cancel", {}),
    ais: () => call("ais"),
    fresh: () => call("login", {}),
    addAgy: () => call("agy", {}),
    models: (provider) => call("models?provider=" + encodeURIComponent(provider)),
    tryModel: (model) => call("try", { model }),
    local: (settings) => call("local", settings),
    create: (name, model, language) => call("create", { name, model, language }),
    handoff: () => call("handoff", {}),
    begin: (provider, way, replace) => call("login", { provider, way, replace }),
    answer: (question, value) => call("answer", { question, value }, question),
    send: (id, text, files) => call("send", { id, text, files }),
    upload: (file, key) => call("upload", file, key),
    secret: (message, values) => call("secret", { message, values }, "secret:" + message),
    done: () => call("done", {}),
  };
}

export const loginPath = (token) => `../../g/${encodeURIComponent(token)}/`;
export const chatPath = (path) => (/^\.\.\/\.\.\/c\/[a-zA-Z0-9_-]+\/$/.test(path) ? path : null);

// One outstanding poll. Do not redraw the question or log on a quiet timeout.
export async function follow(api, after, receive, onFailure) {
  let failures = 0;
  while (!api.signal.aborted) {
    const start = Date.now();
    const state = await api.state(after);
    if (!state) return;
    let delay = 0;
    if (!state.ok) {
      if (onFailure(state, ++failures) === false) return;
      delay = Math.min(5000, failures * 700);
    } else {
      const next = state.cursor ?? state.version ?? state.v;
      if (receive(state, failures) === false) return;
      if (after === next && Date.now() - start < 500) delay = 1000;
      after = next;
      failures = 0;
    }
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

// Only a real end is final: a link that still lives (open, started) comes back, whatever the answer was.
export const ended = (result) => {
  const code = result.code ?? result.state;
  if (code === "open" || code === "started") return false;
  return result.http === 410 || ["missing", "ended", "expired", "cancelled", "revoked", "restarted", "done"].includes(code);
};
