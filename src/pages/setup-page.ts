import { setupWords, type PageLanguage } from "./setup-words.ts";

export const escape = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
export const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

export interface PageOptions {
  lang: PageLanguage;
  quickTunnel?: boolean;
  lan?: boolean;
  local?: boolean;
}

const kit = "../../__pots/kit/";

/** Only the facts needed before Start go in the shell. In particular, no link token or hand-off code. */
export function shell(options: PageOptions, title: string, body: string, script?: "init/init" | "login/login" | "init/chat", facts = {}): string {
  const { lang, quickTunnel, lan, local } = options;
  const words = setupWords[lang];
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
  const words = setupWords[options.lang];
  const note = options.quickTunnel ? words.tunnel : options.lan ? words.lan : "";
  return note ? `<p class="notice">${note}</p>` : "";
}

export function renderSetupPage(options: PageOptions & { account?: string; bots?: readonly string[] }): string {
  const w = setupWords[options.lang];
  const account = options.account ? ` <bdi>${escape(options.account)}</bdi>` : "";
  return shell(
    options,
    w.setup,
    `<section class="scene consent center">
  <div class="welcome" aria-hidden="true"></div>
  <div class="eyebrow">${w.setup}</div>
  <h1 tabindex="-1">${w.consent}</h1>
  <div class="panel permissions">
    <ul class="facts">
      <li data-icon="terminal">${w.commands}</li>
      <li data-icon="pointer">${w.screen}</li>
      <li data-icon="person"><span>${w.account}${account}</span></li>
      <li data-icon="bolt"><strong>${w.permission}</strong></li>
    </ul>
    <p class="notice" data-icon="bulb">${w.advice}</p>
    ${options.bots?.length ? `<p class="note">${w.others} · ${escape(options.bots.join(", "))}</p>` : ""}
    ${warning(options)}
  </div>
  <div role="alert"></div>
  <div class="actions"><button class="btn primary" id="go" disabled>${w.go}</button><button class="quiet" id="cancel" disabled>${w.cancel}</button></div>
  <p class="fine" data-icon="lock">${w.privateLink}</p>
</section>`,
    "init/init",
  );
}

export function renderSetupEnded(state: string, lang: PageLanguage): string {
  const w = setupWords[lang];
  if (state === "cancelled") return endedPage(lang, w.cancelled, w.nothing);
  if (state === "elsewhere") return endedPage(lang, w.elsewhere, w.otherBrowser);
  return endedPage(lang, state === "missing" ? w.missing : w.ended, w.newSetup);
}
