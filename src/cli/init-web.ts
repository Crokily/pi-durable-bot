import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { Api, AuthEvent, AuthInteraction, AuthPrompt, AuthType, Model, Models } from "@earendil-works/pi-ai";
import { literalKey, shapeOptions, showEvent } from "../pages/login.ts";
import { ADD_AGY, addLocalModel, aiChoices, LOCAL_SERVERS, serverModels } from "./ai.ts";
import { language } from "./language.ts";
import { words } from "./words.ts";

// pots init --browser: the same setup as pots init, on a page in the browser, in the language of this computer. A
// server on 127.0.0.1 only, at a one-time address, serves the page (kit/init/) and answers it: the AIs pots init offers,
// in its order, pi's own login run in this process with its questions shown on the page (as the login links do), the
// models a login gives and a try of the chosen one, a local server added to pi's models.json, and at the end the bot,
// made by the caller with the name given on the page, as in the terminal.
//   GET  /<token>/                 the page
//   GET  /kit/init/*, /kit/fonts/* its script, styles and font
//   GET  /<token>/api/state        what the page starts from
//   POST /<token>/api/login        {"provider", "way": "oauth" | "api_key"}: pi's login begins
//   GET  /<token>/api/login?after=N the running login; with after, it waits until it is newer than N
//   POST /<token>/api/answer       {"question", "value"}: the answer to pi's open question
//   POST /<token>/api/cancel       the login that runs stops
//   POST /<token>/api/models       {"provider"?}: the models pi can use, of a provider or all, the recommended first
//   POST /<token>/api/try          {"model"}: ask the model for a word; the model the bot gets when it answers
//   POST /<token>/api/local        {"server", "baseUrl", "apiKey", "modelId"?, "contextWindow"?}: list a server's
//                                  models, or add one to pi and try it
//   POST /<token>/api/create       {"name", "model"}: make the bot; the page then says it is done, and what comes next
//   GET  /kit/init/icons/<name>.svg the providers' icons (Lobe Icons, MIT)

/** What the person gave on the command line: the page asks only for the rest. */
export interface Given {
  name?: string;
  model?: string;
}

export interface WebInitOptions {
  models: Models;
  given: Given;
  user: string;
  others: readonly string[];
  /** 0: any free port. */
  port: number;
  /** Make the bot with this model: what comes next, for the page, or the reason it could not, as one line for the person. */
  create: (bot: { name: string; model: string }) => Promise<{ ok: true; id: string; next: string } | { ok: false; error: string }>;
}

export interface WebInit {
  url: string;
  port: number;
  /** Resolves once the bot is made, with its ID and name. */
  done: Promise<{ id: string; name: string }>;
  close: () => void;
}

type Shown = NonNullable<ReturnType<typeof showEvent>>;

type Question =
  | { id: string; type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
  | { id: string; type: "select"; message: string; options: { id: string; label: string; description?: string; recommended?: boolean }[]; hidden: string[] };

interface Login {
  v: number;
  provider: string;
  name: string;
  way: AuthType;
  events: Shown[];
  question?: Question & { resolve: (value: string) => void; reject: (error: Error) => void };
  status: "running" | "done" | "failed" | "cancelled";
  error?: string;
  abort: AbortController;
}

interface ModelChoice {
  ref: string;
  name: string;
  recommended?: boolean;
}

const MAX_BODY = 64 * 1024;
const MAX_SHOWN = 2_000;
const WAIT_MS = 20_000;
const clip = (text: string) => (text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text);
const KIT = fileURLToPath(new URL("../../kit/", import.meta.url));
const KIT_FILES: Record<string, string> = {
  "/kit/init/init.css": "text/css; charset=utf-8",
  "/kit/init/init.js": "text/javascript; charset=utf-8",
  "/kit/fonts/InterVariable-latin.woff2": "font/woff2",
};
const ICON_PATH = /^\/kit\/init\/icons\/[a-z0-9-]+\.svg$/;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** Only these host names: another one is a page of some site that a DNS name of its own points here. */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const piModels = () => import("../agent/models.ts");

export async function startWebInit(options: WebInitOptions): Promise<WebInit> {
  const { models } = options;
  const token = randomBytes(18).toString("base64url");
  let login: Login | undefined;
  let created: { id: string; name: string; next: string } | undefined;
  let creating = false;
  /** The model that answered a try: the only one the bot can be made with. */
  const tried = new Set<string>();
  const waiters = new Set<() => void>();
  const bump = () => {
    if (login) login.v++;
    for (const wake of waiters) wake();
    waiters.clear();
  };
  let resolveDone!: (bot: { id: string; name: string }) => void;
  const done = new Promise<{ id: string; name: string }>((resolve) => (resolveDone = resolve));

  const loginView = (current: Login) => ({
    v: current.v,
    provider: current.provider,
    name: current.name,
    way: current.way,
    events: current.events,
    status: current.status,
    ...(current.error ? { error: current.error } : {}),
    ...(current.question ? { question: Object.fromEntries(Object.entries(current.question).filter(([key]) => key !== "resolve" && key !== "reject")) } : {}),
  });

  const interaction = (current: Login): AuthInteraction => ({
    signal: current.abort.signal,
    prompt: (prompt: AuthPrompt) =>
      new Promise<string>((resolve, reject) => {
        const id = randomBytes(9).toString("base64url");
        let shown: Question;
        if (prompt.type === "select") {
          const shaped = shapeOptions(prompt.options);
          if (shaped.options.length === 0) return reject(new Error(`${shaped.hidden.join(", ")} must be set up in a terminal: run pots login.`));
          shown = { id, type: "select", message: clip(prompt.message), options: shaped.options, hidden: shaped.hidden };
        } else {
          shown = { id, type: prompt.type, message: clip(prompt.message), ...(prompt.placeholder ? { placeholder: clip(prompt.placeholder) } : {}) };
        }
        // An API key typed on the page is stored as it was typed, never read as a command or a variable.
        const literal = current.way === "api_key" && prompt.type === "secret";
        const signals = [current.abort.signal, ...(prompt.signal ? [prompt.signal] : [])];
        const withdraw = () => {
          if (current.question?.id === id) current.question = undefined;
          bump();
          reject(new Error("The question was withdrawn."));
        };
        if (signals.some((signal) => signal.aborted)) return withdraw();
        for (const signal of signals) signal.addEventListener("abort", withdraw, { once: true });
        current.question = {
          ...shown,
          resolve: (value: string) => {
            for (const signal of signals) signal.removeEventListener("abort", withdraw);
            current.question = undefined;
            bump();
            resolve(literal ? literalKey(value) : value);
          },
          reject,
        };
        bump();
      }),
    notify: (event: AuthEvent) => {
      const shown = showEvent(event, Date.now());
      if (!shown) return;
      current.events = [...current.events.filter((item) => !(shown.type === "progress" && item.type === "progress")), shown].slice(-20);
      bump();
    },
  });

  const runLogin = async (current: Login) => {
    try {
      let providerId = current.provider;
      if (providerId === ADD_AGY) {
        const { addExtension, PI_AGY } = await piModels();
        current.events = [{ type: "progress", message: w.addingAgy(PI_AGY.source) }];
        bump();
        const added = await addExtension(models, PI_AGY.source);
        if (!added.includes(PI_AGY.provider)) throw new Error(w.agyNoProvider(PI_AGY.provider));
        providerId = current.provider = PI_AGY.provider;
      }
      const deviceId = await (await piModels()).piDeviceId();
      await models.login(providerId, current.way, interaction(current), { getDeviceId: () => deviceId });
      await models.refresh({ providers: [providerId] }).catch(() => undefined);
      if (current.abort.signal.aborted) return;
      current.status = "done";
    } catch (error) {
      if (current.status !== "running") return;
      current.status = current.abort.signal.aborted ? "cancelled" : "failed";
      current.error = clip(error instanceof Error ? error.message : String(error));
    } finally {
      current.question = undefined;
      bump();
    }
  };

  const modelsOf = async (provider?: string): Promise<ModelChoice[]> => {
    const available: readonly Model<Api>[] = await models.getAvailable(provider);
    const preferred = provider ? await (await piModels()).piDefaultModel(provider) : undefined;
    const list = available.map((model) => ({ ref: `${model.provider}/${model.id}`, name: model.name, ...(model.id === preferred ? { recommended: true } : {}) }));
    return [...list.filter((item) => item.recommended), ...list.filter((item) => !item.recommended)];
  };

  const tryRef = async (ref: string): Promise<string | undefined> => {
    const slash = ref.indexOf("/");
    if (slash <= 0) return `"${ref}" is not "provider/modelId"`;
    const model = models.getModel(ref.slice(0, slash), ref.slice(slash + 1));
    if (!model || !(await models.getAvailable(model.provider)).some((item) => item.id === model.id)) return `pi cannot use ${ref} on this computer: sign in or add a key first`;
    const problem = await (await piModels()).modelProblem(models, model);
    if (problem === undefined) tried.add(ref);
    return problem === undefined ? undefined : clip(problem);
  };

  const w = words();
  /** The page's words: its own, and those of pots init that it shows too, with {fields} the page fills in. */
  const pageWords = {
    ...Object.fromEntries(Object.entries(w.page).filter(([, value]) => typeof value === "string")),
    permission: w.permission(options.user),
    otherBots: options.others.length > 0 ? w.otherBots(options.others) : "",
    whichAI: w.whichAI,
    moreAbout: w.more,
    whatName: w.whatName,
    stepName: w.stepName,
    whichOne: w.whichOne,
    whichProvider: w.whichProvider,
    apiKey: w.apiKey,
    apiKeyAbout: w.apiKeyAbout,
    local: w.local,
    localAbout: w.localAbout,
    whichServer: w.whichServer,
    baseUrl: w.baseUrl,
    serverKey: w.serverKey,
    modelId: w.modelId,
    noModelList: w.noModelList("{url}"),
    contextWindow: w.contextWindow,
    whichModel: w.whichModel,
    recommended: w.recommended,
    noModel: w.noModel,
    nothingForLogin: w.nothingForLogin,
    signInDone: w.signInDone,
    signInFailed: w.signInFailed("{error}"),
    cancelled: w.cancelled,
    trying: w.trying("{model}"),
    emptyKey: w.emptyKey,
  };

  const api = async (method: string, route: string, url: URL, body: Record<string, unknown>): Promise<[number, unknown]> => {
    const text = (key: string, max = 2_000) => {
      const value = body[key];
      return typeof value === "string" ? value.slice(0, max) : "";
    };
    switch (`${method} ${route}`) {
      case "GET state":
        return [200, { words: pageWords, given: options.given, done: created, ai: await aiChoices(models, w) }];
      case "POST login": {
        const way = body.way === "api_key" ? "api_key" : body.way === "oauth" ? "oauth" : undefined;
        const provider = text("provider", 200);
        const ai = await aiChoices(models, w);
        // A subscription, also one pi has already (to sign in again), or a provider that takes a key.
        const offered = way === "oauth" ? [...ai.subscriptions, ...ai.more, ...ai.ready.filter((item) => item.signedIn)].find((item) => item.id === provider) : way === "api_key" ? ai.apiKey.find((item) => item.id === provider) : undefined;
        if (!way || !offered) return [400, { error: "Unknown provider." }];
        if (login?.status === "running") login.abort.abort(new Error("Another sign-in began."));
        login = { v: (login?.v ?? 0) + 1, provider, name: offered.title, way, events: [], status: "running", abort: new AbortController() };
        void runLogin(login);
        return [200, loginView(login)];
      }
      case "GET login": {
        const after = Number(url.searchParams.get("after"));
        if (login && Number.isFinite(after) && login.v <= after && login.status === "running") {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, WAIT_MS);
            waiters.add(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        return login ? [200, loginView(login)] : [404, { error: "No sign-in runs." }];
      }
      case "POST answer": {
        const question = login?.question;
        if (!question || question.id !== body.question) return [409, { error: "pi moved on." }];
        const value = text("value", 8_192);
        if (question.type === "select" && !question.options.some((option) => option.id === value)) return [400, { error: "Not one of the choices." }];
        if ((question.type === "secret" || question.type === "manual_code") && value.trim() === "") return [400, { error: "It cannot be empty." }];
        question.resolve(value);
        return [200, { ok: true }];
      }
      case "POST cancel": {
        if (login?.status === "running") {
          login.status = "cancelled";
          login.abort.abort(new Error("Cancelled."));
          bump();
        }
        return [200, { ok: true }];
      }
      case "POST models": {
        const provider = text("provider", 200) || undefined;
        return [200, { models: await modelsOf(provider) }];
      }
      case "POST try": {
        const ref = text("model", 400);
        const error = await tryRef(ref);
        return [200, error === undefined ? { ok: true, model: ref } : { ok: false, error }];
      }
      case "POST local": {
        const server = LOCAL_SERVERS.find((item) => item.provider === body.server);
        const baseUrl = text("baseUrl", 500).trim();
        if (!server || !/^https?:\/\/\S+$/.test(baseUrl)) return [400, { error: "Give the server's http:// or https:// base URL." }];
        const apiKey = text("apiKey", 2_000).trim() || "none";
        const modelId = text("modelId", 400).trim();
        if (!modelId) {
          const listed = await serverModels(baseUrl, apiKey);
          return [200, { models: listed }];
        }
        const contextWindow = Math.max(8_192, Math.min(10_000_000, Math.floor(Number(body.contextWindow) || 32_768)));
        const added = await addLocalModel(models, { provider: server.provider, baseUrl, apiKey, modelId, contextWindow });
        const ref = `${server.provider}/${modelId}`;
        if (!added) return [200, { ok: false, error: `pi does not find ${ref} in its models.json.` }];
        const error = await tryRef(ref);
        return [200, error === undefined ? { ok: true, model: ref } : { ok: false, error: `${ref} does not answer: ${error}. It stays in pi's models.json; start the server and try again.` }];
      }
      case "POST create": {
        if (created) return [200, { ok: true, ...created }];
        if (creating) return [409, { error: "It is being made." }];
        const name = text("name", 80).trim();
        const model = text("model", 400);
        if (!name) return [400, { error: "Give it a name." }];
        if (!tried.has(model)) return [400, { error: "Choose a model that answers first." }];
        creating = true;
        try {
          const result = await options.create({ name, model });
          if (!result.ok) return [200, result];
          created = { id: result.id, name, next: result.next };
          resolveDone(created);
          return [200, { ok: true, ...created }];
        } finally {
          creating = false;
        }
      }
      default:
        return [404, { error: "Not found." }];
    }
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) send(response, 500, "application/json", JSON.stringify({ error: clip(error instanceof Error ? error.message : String(error)) }));
    });
  });

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const host = (request.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!LOCAL_HOSTS.has(host)) return send(response, 421, "text/plain; charset=utf-8", "Open this page at 127.0.0.1 or localhost.");
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const kit = KIT_FILES[url.pathname];
    if (kit && request.method === "GET") return send(response, 200, kit, await readFile(KIT + url.pathname.slice("/kit/".length)), "no-cache");
    if (ICON_PATH.test(url.pathname) && request.method === "GET") {
      const icon = await readFile(KIT + url.pathname.slice("/kit/".length)).catch(() => undefined);
      return icon ? send(response, 200, "image/svg+xml", icon, "max-age=86400") : send(response, 404, "text/plain; charset=utf-8", "Not found.");
    }
    const prefix = `/${token}/`;
    if (url.pathname === `/${token}`) return redirect(response, prefix);
    if (!url.pathname.startsWith(prefix)) return send(response, 404, "text/plain; charset=utf-8", "This setup link does not work. Run pots init --browser again.");
    const route = url.pathname.slice(prefix.length);
    if (route === "" && request.method === "GET") return send(response, 200, "text/html; charset=utf-8", page());
    if (!route.startsWith("api/")) return send(response, 404, "text/plain; charset=utf-8", "Not found.");
    let body: Record<string, unknown> = {};
    if (request.method === "POST") {
      // Only the page's own requests: a form of another site cannot send JSON.
      if (!(request.headers["content-type"] ?? "").startsWith("application/json")) return send(response, 415, "application/json", '{"error":"JSON only."}');
      const raw = await readBody(request);
      if (raw === undefined) return send(response, 413, "application/json", '{"error":"Too long."}');
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        return send(response, 400, "application/json", '{"error":"Bad JSON."}');
      }
    } else if (request.method !== "GET") {
      return send(response, 405, "application/json", '{"error":"GET or POST."}');
    }
    const [status, result] = await api(request.method, route.slice("api/".length), url, body);
    send(response, status, "application/json", JSON.stringify(result));
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  return {
    url: `http://127.0.0.1:${port}/${token}/`,
    port,
    done,
    close: () => {
      if (login?.status === "running") login.abort.abort(new Error("Setup ended."));
      for (const wake of waiters) wake();
      server.closeAllConnections();
      server.close();
    },
  };
}

function send(response: ServerResponse, status: number, type: string, body: string | Buffer, cache = "no-store") {
  response.writeHead(status, {
    "content-type": type,
    "cache-control": cache,
    "content-security-policy": CSP,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cross-origin-opener-policy": "same-origin",
  });
  response.end(body);
}

function redirect(response: ServerResponse, location: string) {
  response.writeHead(302, { location, "referrer-policy": "no-referrer" });
  response.end();
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(undefined);
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** The creature, as on pots.sh, for the tab. */
const ICON = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><defs><linearGradient id="g" x1="0" y1="0" x2=".2" y2="1"><stop offset="0" stop-color="#7FA8FF"/><stop offset=".6" stop-color="#C9C6FF"/><stop offset="1" stop-color="#FFD3B8"/></linearGradient></defs><rect width="200" height="200" rx="48" fill="url(#g)"/><rect x="30" y="56" width="140" height="64" rx="32" fill="#fff"/><rect x="58" y="98" width="28" height="64" rx="14" fill="#fff"/><path d="M128 102V148Q128 156 136 156" stroke="#fff" stroke-width="28" stroke-linecap="round" fill="none"/><ellipse cx="82" cy="88" rx="8.5" ry="13" fill="#142236"/><ellipse cx="118" cy="88" rx="8.5" ry="13" fill="#142236"/></svg>',
)}`;

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const LANG_TAG = { en: "en", zh: "zh-CN", pt: "pt-BR" } as const;

/** The page: a shell. kit/init/init.js draws every scene and talks to the API under the page's own path. */
const page = () => `<!doctype html>
<html lang="${LANG_TAG[language()]}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${escape(words().page.title)}</title>
<link rel="icon" href="${ICON}">
<link rel="stylesheet" href="../kit/init/init.css">
<script src="../kit/init/init.js" defer></script>
</head>
<body data-scene="hello">
<div class="wash" aria-hidden="true"></div>
<main id="app" aria-live="polite"></main>
<noscript><p class="noscript">${escape(words().page.noScript)}</p></noscript>
</body>
</html>
`;
