import type { Language } from "../core/language.ts";
import { desktopHeaders } from "./desktop-page.ts";
import type { SetupState, SetupView } from "./setup.ts";
import { SETUP_WORDS, type SetupWords } from "./setup-words.ts";

// The shell of the setup page (/i/<token>/) and of its ended page: server-rendered, with the page's facts and words as
// JSON, so a failed request never shows a word's key. The page's script and look are in the kit (kit/init/).

/** The kit's folder, relative to a setup link's page (/i/<token>/), which keeps any path a proxy puts in front. */
const KIT = "../../__pots/kit/init/";

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const htmlLang = (lang: Language) => (lang === "zh" ? "zh-CN" : lang === "pt" ? "pt-BR" : "en");

/** The language of the page: the first of the browser's that Pots speaks, else the computer's. */
export function pickLanguage(acceptLanguage: string | undefined, fallback: Language): Language {
  const ranges = (acceptLanguage ?? "")
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().toLowerCase().split(";");
      const q = Number(params.find((param) => param.trim().startsWith("q="))?.trim().slice(2) ?? 1);
      return { tag: tag ?? "", q: Number.isFinite(q) ? q : 0 };
    })
    .filter((range) => range.tag && range.q > 0)
    .sort((a, b) => b.q - a.q);
  for (const { tag } of ranges) {
    for (const lang of ["zh", "pt", "en"] as const) if (tag === lang || tag.startsWith(`${lang}-`)) return lang;
  }
  return fallback;
}

/**
 * The headers of the setup and chat pages: those of the login and desktop pages, and the page's own fonts. Pictures
 * the person adds to a message are shown from blob: URLs, which that CSP allows already.
 */
export function setupHeaders(hosts: readonly (string | undefined)[]): Record<string, string> {
  const headers = desktopHeaders(hosts);
  return { ...headers, "content-security-policy": `${headers["content-security-policy"]}; font-src 'self'` };
}

/** What the setup page's script needs, as JSON in the page. */
interface SetupFacts {
  lang: Language;
  /** The page is opened on this computer. */
  local: boolean;
  /** The page goes through a Cloudflare Quick Tunnel. */
  quickTunnel: boolean;
  /** The page is reached over the local network, by plain HTTP. */
  lan: boolean;
  /** Who sets up: the user of this computer that Pots runs as. */
  user: string;
  /** The bots this computer has already. */
  others: string[];
  words: SetupWords;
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
<link rel="stylesheet" href="${KIT}init.css">
${head}</head>
<body>
${body}
</body>
</html>
`;
}

/** JSON in a script element that does not run: "<" is escaped so the text cannot end the element. */
export const factsScript = (facts: unknown) => `<script type="application/json" id="pots-facts">${JSON.stringify(facts).replace(/</g, "\\u003c")}</script>`;

/** The page of a link that is open or started: the shell, and the script that does the rest. */
export function renderSetupPage(view: SetupView, options: { lang: Language; quickTunnel: boolean; lan: boolean; others: readonly string[] }): string {
  const words = SETUP_WORDS[options.lang];
  const facts: SetupFacts = { lang: options.lang, local: view.local, quickTunnel: options.quickTunnel, lan: options.lan, user: view.person, others: [...options.others], words };
  return page(
    options.lang,
    words.title,
    `${factsScript(facts)}
<main id="app"><h1>${escape(words.setUp)}</h1><noscript><p>${escape(words.noScript)}</p></noscript></main>`,
    `<script type="module" src="${KIT}init.js"></script>\n`,
  );
}

/** The page of a setup link that ended, or of none. chat: the chat link's path, for the browser that made the bot. */
export function renderSetupEnded(state: Exclude<SetupState, "open" | "started"> | "missing", lang: Language, options: { chat?: string } = {}): string {
  const words = SETUP_WORDS[lang];
  const title = state === "made" ? words.done : words.ended;
  return page(
    lang,
    title,
    `${factsScript({ lang, state, ...(options.chat ? { chat: options.chat } : {}), words })}
<main class="ended"><h1>${escape(title)}</h1>${state === "made" && options.chat ? `<p><a href="${escape(options.chat)}">${escape(words.continue)}</a></p>` : `<p>${escape(words.endedText)}</p>`}</main>`,
  );
}
