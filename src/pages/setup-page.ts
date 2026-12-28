import type { Language } from "../core/language.ts";
import { setProxyCommand, shownProxy } from "../core/proxy.ts";
import { desktopHeaders } from "./desktop-page.ts";
import { SETUP_WORDS } from "./setup-words.ts";

export const escape = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
export const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

export interface PageOptions {
  lang: Language;
  quickTunnel?: boolean;
  lan?: boolean;
  local?: boolean;
  kit?: string;
}

type NotePage = "init" | "login" | "chat";

export const LANGUAGE_COOKIE = "pots_lang";

export function pickLanguage(acceptLanguage: string | undefined, fallback: Language, chosen?: string): Language {
  if (chosen === "en" || chosen === "zh" || chosen === "pt") return chosen;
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

export function setupHeaders(): Record<string, string> {
  const headers = desktopHeaders([]);
  headers["content-security-policy"] += "; font-src 'self'";
  return headers;
}

const KIT = "../../__pots/kit/";

function connectionNote(options: PageOptions, page: NotePage): string | undefined {
  const words = SETUP_WORDS[options.lang];
  if (options.quickTunnel) return [words.tunnel, words[page === "init" ? "tunnelInit" : page === "login" ? "tunnelLogin" : "tunnelChat"]].join(options.lang === "zh" ? "" : " ");
  return options.lan ? words.lan : undefined;
}

function noConnectionNote(lang: Language, run: "pots init" | "pots login"): string {
  const words = SETUP_WORDS[lang];
  const proxy = shownProxy(process.env);
  return fill(proxy ? words.noProxyConnection : words.noConnection, { proxy: proxy ?? "", set: setProxyCommand, run });
}

export function shell(options: PageOptions, title: string, body: string, script?: "init/init" | "login/login" | "init/chat" | "init/ended", facts = {}): string {
  const { lang, quickTunnel, lan, local, kit = KIT } = options;
  const words = SETUP_WORDS[lang];
  const page: NotePage | undefined = script === "init/init" ? "init" : script === "login/login" ? "login" : script === "init/chat" ? "chat" : undefined;
  const note = page ? connectionNote(options, page) : undefined;
  const noConnection = noConnectionNote(lang, page === "init" ? "pots init" : "pots login");
  const json = JSON.stringify({ lang, words, quickTunnel, lan, local, note, noConnection, ...facts }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="${lang === "zh" ? "zh-CN" : lang === "pt" ? "pt-BR" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${escape(title)}</title>
<link rel="icon" href="${kit}init/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${kit}init/base.css">
${
  script
    ? `${script === "init/ended" ? "" : `<link rel="stylesheet" href="${kit}${script}.css">\n`}<script type="module" src="${kit}${script}.js"></script>`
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

export function endedPage(lang: Language, title: string, note: string, done = false, facts = {}, kit = KIT): string {
  return shell(
    { lang, kit },
    title,
    `<section class="scene center"><div class="welcome" aria-hidden="true"${done ? ' data-pose="logo"' : ""}></div>
<h1>${escape(title)}</h1><p>${escape(note)}</p></section>`,
    "init/ended",
    facts,
  );
}

export function renderNotRunning(name: string, lang: Language, kit = KIT): string {
  const w = SETUP_WORDS[lang];
  return endedPage(lang, fill(w.notRunningTitle, { name }), fill(w.queued, { name }), false, { wait: true }, kit);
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
  </div>
  <div role="alert"></div>
  <div class="actions"><button class="btn primary" id="go" disabled>${w.go}</button><button class="quiet" id="cancel" disabled>${w.cancel}</button></div>
  <p class="fine" data-icon="lock">${w.privateLink}</p>
</section>`,
    "init/init",
    { user: view.person, others: options.others },
  );
}

export function renderSetupEnded(state: string, lang: Language, resume = false): string {
  const w = SETUP_WORDS[lang];
  if (state === "made") {
    if (!resume) return endedPage(lang, w.ended, w.newChat);
    return shell(
      { lang },
      w.continueChat,
      `<section class="scene center"><h1 tabindex="-1">${w.continueChat}</h1>
<div role="alert"></div><button class="btn primary" id="resume">${w.continue}</button></section>`,
      "init/init",
    );
  }
  if (state === "cancelled") return endedPage(lang, w.cancelled, w.nothing);
  if (state === "local") return endedPage(lang, w.localOnly, w.newSetup);
  return endedPage(lang, state === "missing" ? w.missing : w.ended, w.newSetup);
}
