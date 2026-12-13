import type { Language } from "../core/language.ts";
import type { ChatView } from "./chat.ts";
import { factsScript } from "./setup-page.ts";
import { CHAT_WORDS, type ChatWords } from "./setup-words.ts";

// The shell of the chat page (/c/<token>/) and of its ended page: server-rendered, with the page's facts and words as
// JSON. The page's script and look are in the kit (kit/chat/).

/** The kit's folder, relative to a chat link's page (/c/<token>/), which keeps any path a proxy puts in front. */
const KIT = "../../__pots/kit/chat/";

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const htmlLang = (lang: Language) => (lang === "zh" ? "zh-CN" : lang === "pt" ? "pt-BR" : "en");
const fill = (text: string, bot: string) => text.replace(/\{bot\}/g, bot);

/** What the chat page's script needs, as JSON in the page. */
interface ChatFacts {
  bot: string;
  lang: Language;
  /** The page is opened on this computer. */
  local: boolean;
  /** The page goes through a Cloudflare Quick Tunnel: a restart of Pots changes its address. */
  quickTunnel: boolean;
  /** The setup page made the link: it starts with the hand-off code, with no button. */
  handoff: boolean;
  words: ChatWords;
}

function page(lang: Language, title: string, body: string, head = ""): string {
  return `<!doctype html>
<html lang="${htmlLang(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${escape(title)}</title>
<link rel="stylesheet" href="${KIT}chat.css">
${head}</head>
<body>
${body}
</body>
</html>
`;
}

/** The page of a link that is open or started: the shell, and the script that does the rest. */
export function renderChatPage(view: ChatView, botName: string, options: { lang: Language; local: boolean; quickTunnel: boolean }): string {
  const words = Object.fromEntries(Object.entries(CHAT_WORDS[options.lang]).map(([key, text]) => [key, fill(text, botName)])) as unknown as ChatWords;
  const facts: ChatFacts = { bot: botName, lang: options.lang, local: options.local, quickTunnel: options.quickTunnel, handoff: view.handoff, words };
  return page(
    options.lang,
    words.title,
    `${factsScript(facts)}
<main id="app"><h1>${escape(words.title)}</h1><noscript><p>${escape(words.noScript)}</p></noscript></main>`,
    `<script type="module" src="${KIT}chat.js"></script>\n`,
  );
}

/** The page of a chat link that ended, or of none. */
export function renderChatEnded(state: string, botName: string, lang: Language): string {
  const words = CHAT_WORDS[lang];
  return page(
    lang,
    words.ended,
    `${factsScript({ bot: botName, lang, state, words })}
<main class="ended"><h1>${escape(words.ended)}</h1><p>${escape(words.endedText)}</p></main>`,
  );
}
