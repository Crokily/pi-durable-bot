import type { Language } from "../core/language.ts";
import type { LoginView } from "./login.ts";
import { endedPage, escape, fill, type PageOptions, shell, warning } from "./setup-page.ts";
import { SETUP_WORDS } from "./setup-words.ts";

export function renderLoginPage(
  view: LoginView,
  botName: string,
  options: PageOptions & { minutes: number; providerName?: string },
): string {
  const w = SETUP_WORDS[options.lang];
  const title = fill(w.loginTitle, { bot: botName });
  const asks = fill(view.provider ? w.asksProvider : w.asks, { bot: botName, provider: options.providerName ?? view.provider ?? "" });
  return shell(
    options,
    title,
    `<section class="scene center">
  <div class="welcome" aria-hidden="true"></div>
  <h1 tabindex="-1">${escape(asks)}</h1>
  <div class="panel stack">
    ${view.text ? `<div class="ask">${escape(view.text)}</div>` : ""}
    <p>${w.scope}</p>
    <p>${escape(fill(w.privacy, { bot: botName }))}</p>
    <p class="note">${w.privateLink}</p>
    ${warning(options)}
  </div>
  <p class="note" id="expires">${fill(w.minutes, { n: String(options.minutes) })}</p>
  <div role="alert"></div>
  <button class="btn primary" id="go" disabled>${w.start}</button>
</section>`,
    "login/login",
    { bot: botName, provider: view.provider, minutes: options.minutes },
  );
}

export function renderLoginEnded(state: "done" | "expired" | "revoked" | "restarted" | "missing", botName: string, lang: Language, signedIn = true): string {
  const w = SETUP_WORDS[lang];
  const title = { done: signedIn ? w.loginDone : w.loginClosed, expired: w.ended, revoked: w.revoked, restarted: w.restarted, missing: w.missing }[state];
  const bot = botName || "Pots";
  return endedPage(lang, fill(title, { bot }), state === "done" ? w.close : fill(w.newLogin, { bot }), state === "done");
}
