import type { Language } from "../core/language.ts";
import { endedPage, escape, fill, type PageOptions, shell, warning } from "./setup-page.ts";
import { CHAT_LIMITS } from "./chat.ts";
import { SETUP_WORDS } from "./setup-words.ts";

export function renderChatPage(options: PageOptions & { name: string; mine?: boolean }): string {
  const { name, mine } = options;
  const w = SETUP_WORDS[options.lang];
  const title = fill(w.chat, { name });
  const start = `<section class="scene center">
    <div class="welcome" aria-hidden="true"></div>
    <h1 tabindex="-1">${escape(title)}</h1>
    <div class="panel stack">
      <p>${escape(fill(w.chatNote, { name }))}</p>
      <p class="note">${w.privateLink}</p>
      ${warning(options)}
    </div>
    <div role="alert"></div>
    <button class="btn primary" id="go">${w.start}</button>
  </section>`;
  return shell(options, title, mine ? "" : start, "init/chat", { name, mine, limits: CHAT_LIMITS });
}

/**
 * The page of a chat link that does not work here (now). local: the link was for this computer, where pots chat
 * --browser gives a new one; elsewhere pots chat --link does. name: the bot's, for a bot that does not run.
 */
export function renderChatEnded(state: string, lang: Language, local = false, name = ""): string {
  const w = SETUP_WORDS[lang];
  const again = local ? w.newChatHere : w.newChat;
  if (state === "elsewhere") return endedPage(lang, w.elsewhere, w.otherBrowser);
  if (state === "local") return endedPage(lang, w.localOnly, w.newChat);
  if (state === "not-running") return endedPage(lang, fill(w.notRunningTitle, { name }), w.notRunningLater);
  return endedPage(lang, state === "done" ? w.chatDone : state === "missing" ? w.missing : w.ended, again, state === "done");
}
