import { desktopHeaders } from "./desktop-page.ts";
import { SETUP_WORDS, type PageLanguage } from "./setup-words.ts";

export const escape = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
export const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

export interface PageOptions {
  lang: PageLanguage;
  quickTunnel?: boolean;
  lan?: boolean;
  local?: boolean;
}

/** Respect the browser's language order and fall back to the computer's language. */
export function pickLanguage(acceptLanguage: string | undefined, fallback: PageLanguage): PageLanguage {
  let result = fallback;
  let best = 0;
  for (const part of (acceptLanguage ?? "").toLowerCase().split(",")) {
    const [range, ...params] = part.trim().split(";");
    const language = range.trim().split("-")[0];
    const q = Number(params.find((p) => p.trim().startsWith("q="))?.split("=")[1] ?? 1);
    if ((language === "en" || language === "zh" || language === "pt") && q > best && q <= 1) {
      best = q;
      result = language;
    }
  }
  return result;
}

/** These pages use only same-origin HTTP, without the desktop viewer's WebSocket exceptions. */
export function setupHeaders(_hosts: readonly (string | undefined)[]): Record<string, string> {
  const headers = desktopHeaders([]);
  headers["content-security-policy"] += "; font-src 'self'";
  return headers;
}

const kit = "../../__pots/kit/";

/** Only the facts needed before Start go in the shell. In particular, no link token or hand-off code. */
export function shell(options: PageOptions, title: string, body: string, script?: "init/init" | "login/login" | "init/chat", facts = {}): string {
  const { lang, quickTunnel, lan, local } = options;
  const words = SETUP_WORDS[lang];
  const json = JSON.stringify({ lang, words, quickTunnel, lan, local, ...facts }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="${lang === "zh" ? "zh-CN" : lang === "pt" ? "pt-BR" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${escape(title)}</title>
<link rel="stylesheet" href="${kit}init/base.css">
${
  script
    ? `<link rel="stylesheet" href="${kit}${script}.css">
<script type="module" src="${kit}${script}.js"></script>`
    : ""
}
</head>
<body>
${
  script
    ? `<script type="application/json" id="pots-facts">${json}</script>
<noscript>${words.noScript}</noscript><div class="vh" role="status" id="status"></div>`
    : ""
}
<main id="app">${body}</main>
</body>
</html>`;
}

export function endedPage(lang: PageLanguage, title: string, note: string, done = false): string {
  return shell(
    { lang },
    title,
    `<section class="scene center"><span class="seal" aria-hidden="true">${done ? "✓" : "π"}</span>
<h1>${escape(title)}</h1><p>${escape(note)}</p></section>`,
  );
}

export function warning(options: PageOptions) {
  const words = SETUP_WORDS[options.lang];
  const note = options.quickTunnel ? words.tunnel : options.lan ? words.lan : "";
  return note ? `<p class="notice">${note}</p>` : "";
}

export function renderSetupPage(view: { person: string; local: boolean }, options: PageOptions & { others: readonly string[] }): string {
  const w = SETUP_WORDS[options.lang];
  const account = view.person ? escape(fill(w.accountName, { user: view.person })) : w.account;
  return shell(
    { ...options, local: view.local },
    w.setup,
    `<section class="scene consent center">
  <div class="welcome" aria-hidden="true"></div>
  <div class="eyebrow">${w.setup}</div>
  <h1 tabindex="-1">${w.consent}</h1>
  <div class="panel permissions">
    <ul class="facts">
      <li data-icon="terminal">${w.commands}</li>
      <li data-icon="pointer">${w.screen}</li>
      <li data-icon="person"><span>${account}</span></li>
      <li data-icon="bolt"><strong>${w.permission}</strong></li>
    </ul>
    <p class="notice" data-icon="bulb">${w.advice}</p>
    ${options.others?.length ? `<p class="note">${w.others} · ${escape(options.others.join(", "))}</p>` : ""}
    ${warning(options)}
  </div>
  <div role="alert"></div>
  <div class="actions"><button class="btn primary" id="go" disabled>${w.go}</button><button class="quiet" id="cancel" disabled>${w.cancel}</button></div>
  <p class="fine" data-icon="lock">${w.privateLink}</p>
</section>`,
    "init/init",
    { user: view.person, others: options.others },
  );
}

export function renderSetupEnded(state: string, lang: PageLanguage, options: { chat?: string } = {}): string {
  const w = SETUP_WORDS[lang];
  if (state === "made") {
    const chat = options.chat;
    if (!chat || !/^\.\.\/\.\.\/c\/[a-zA-Z0-9_-]+\/$/.test(chat)) return endedPage(lang, w.ended, w.newChat);
    return shell(
      { lang },
      w.continueChat,
      `<section class="scene center"><h1>${w.continueChat}</h1>
<a class="btn primary" href="${escape(chat)}">${w.continue}</a></section>`,
    );
  }
  if (state === "cancelled") return endedPage(lang, w.cancelled, w.nothing);
  if (state === "elsewhere") return endedPage(lang, w.elsewhere, w.otherBrowser);
  return endedPage(lang, state === "missing" ? w.missing : w.ended, w.newSetup);
}
