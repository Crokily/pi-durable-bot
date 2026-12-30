import { createHash } from "node:crypto";
import type { Language } from "../core/language.ts";
import { possessive } from "./desktop-page.ts";
import { escape, HTML_LANG } from "./html.ts";
import type { SecretProblem, SecretView } from "./store.ts";

interface Words {
  title: (bot: string, keys: number) => string;
  asks: (bot: string, keys: number) => string;
  show: (key: string) => string;
  showOrHide: string;
  save: string;
  facts: (bot: string, file: string, minutes: number) => string;
  tunnel: (bot: string) => string;
  empty: string;
  control: (key: string) => string;
  saved: string;
  savedText: (keys: readonly string[], file: string, bot: string) => string;
  usedTitle: string;
  used: string;
  usedText: string;
  expiredTitle: string;
  expired: string;
  expiredText: string;
  notFound: string;
  notFoundText: string;
  notSaved: string;
  tooBig: (kb: number) => string;
  notWritten: string;
  tryAgain: string;
}

const en: Words = {
  title: (bot, keys) => `${bot} asks for ${keys === 1 ? "a secret" : "secrets"}`,
  asks: (bot, keys) => `${bot} asks for ${keys === 1 ? "a secret value" : `${keys} secret values`}`,
  show: (key) => `Show ${key}`,
  showOrHide: "Show or hide what you typed",
  save: "Save (this link works once)",
  facts: (bot, file, minutes) =>
    `What you type goes only to the file ${file} in the secrets folder on ${possessive(bot)} computer. It does not go into the chat. ${bot} is told which keys came, not their values. This link expires in about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
  tunnel: (bot) => `This page reaches ${bot} through a Cloudflare Quick Tunnel, so Cloudflare can see what you type here. For a private connection, ask ${bot} to set up Tailscale Funnel first.`,
  empty: "Fill in every value.",
  control: (key) => `The value of ${key} has a line break or another control character; paste it again.`,
  saved: "Saved",
  savedText: (keys, file, bot) => `${keys.join(", ")} ${keys.length === 1 ? "was" : "were"} written to ${file}. ${bot} was told which keys came, not their values. You can close this page.`,
  usedTitle: "Link already used",
  used: "This link was already used",
  usedText: "Each password link works once. Ask for a new link if you need to change a value.",
  expiredTitle: "Link expired",
  expired: "This link expired",
  expiredText: "A password link works for one hour. Ask for a new link.",
  notFound: "Not found",
  notFoundText: "This link does not exist, or it was taken back.",
  notSaved: "Not saved",
  tooBig: (kb) => `The form is over ${kb} KB.`,
  notWritten: "Pots could not save the values on its computer.",
  tryAgain: "Try again in a moment.",
};

const zh: Words = {
  title: (bot) => `${bot} 需要你填写密钥`,
  asks: (bot, keys) => (keys === 1 ? `${bot} 需要你填写一个密钥` : `${bot} 需要你填写 ${keys} 个密钥`),
  show: (key) => `显示 ${key}`,
  showOrHide: "显示或隐藏你输入的内容",
  save: "保存（这个链接只能用一次）",
  facts: (bot, file, minutes) => `你输入的内容只写入 ${bot} 电脑上 secrets 文件夹里的 ${file}，不会进到聊天里。${bot} 只知道收到了哪些项，看不到它们的值。这个链接大约 ${minutes} 分钟后失效。`,
  tunnel: (bot) => `这个页面经过 Cloudflare 的 Quick Tunnel 连到 ${bot}，Cloudflare 能看到你在这里输入的内容。想要私密的连接，请先让 ${bot} 设置 Tailscale Funnel。`,
  empty: "每一项都要填。",
  control: (key) => `${key} 的值里有换行或其他控制字符，请重新粘贴。`,
  saved: "已保存",
  savedText: (keys, file, bot) => `${keys.join("、")} 已写入 ${file}。${bot} 只知道收到了哪些项，看不到它们的值。可以关闭这个页面了。`,
  usedTitle: "链接已用过",
  used: "这个链接已经用过了",
  usedText: "每个密码链接只能用一次。要改某个值，请要一个新链接。",
  expiredTitle: "链接已失效",
  expired: "这个链接已失效",
  expiredText: "密码链接一小时内有效。请要一个新链接。",
  notFound: "找不到",
  notFoundText: "这个链接不存在，或者已被收回。",
  notSaved: "没有保存",
  tooBig: (kb) => `表单超过了 ${kb} KB。`,
  notWritten: "Pots 没能把这些值存到它的电脑上。",
  tryAgain: "请稍后再试。",
};

const pt: Words = {
  title: (bot, keys) => `${bot} precisa de ${keys === 1 ? "uma chave" : "chaves"}`,
  asks: (bot, keys) => `${bot} precisa de ${keys === 1 ? "um valor secreto" : `${keys} valores secretos`}`,
  show: (key) => `Mostrar ${key}`,
  showOrHide: "Mostrar ou ocultar o que você digitou",
  save: "Salvar (este link só funciona uma vez)",
  facts: (bot, file, minutes) =>
    `O que você digitar vai só para o arquivo ${file} na pasta secrets do computador de ${bot}. Não vai para o chat. ${bot} fica sabendo quais chaves chegaram, mas não os valores. Este link expira em cerca de ${minutes} minuto${minutes === 1 ? "" : "s"}.`,
  tunnel: (bot) => `Esta página chega a ${bot} por um Cloudflare Quick Tunnel, então a Cloudflare pode ver o que você digita aqui. Para uma conexão privada, peça antes a ${bot} para configurar o Tailscale Funnel.`,
  empty: "Preencha todos os valores.",
  control: (key) => `O valor de ${key} tem uma quebra de linha ou outro caractere de controle; cole de novo.`,
  saved: "Salvo",
  savedText: (keys, file, bot) => `${keys.join(", ")} ${keys.length === 1 ? "foi gravada" : "foram gravadas"} em ${file}. ${bot} ficou sabendo quais chaves chegaram, mas não os valores. Pode fechar esta página.`,
  usedTitle: "Link já usado",
  used: "Este link já foi usado",
  usedText: "Cada link de senha funciona uma vez. Peça um novo link se precisar mudar um valor.",
  expiredTitle: "Link expirado",
  expired: "Este link expirou",
  expiredText: "Um link de senha funciona por uma hora. Peça um novo link.",
  notFound: "Não encontrado",
  notFoundText: "Este link não existe, ou foi revogado.",
  notSaved: "Não salvo",
  tooBig: (kb) => `O formulário passa de ${kb} KB.`,
  notWritten: "O Pots não conseguiu salvar os valores no computador dele.",
  tryAgain: "Tente de novo daqui a pouco.",
};

const WORDS: Record<Language, Words> = { en, zh, pt };

const SCRIPT = `const show = (button, shown) => {
  document.getElementById(button.getAttribute("aria-controls")).type = shown ? "text" : "password";
  button.setAttribute("aria-pressed", String(shown));
};
for (const button of document.querySelectorAll("button.reveal")) {
  button.hidden = false;
  button.addEventListener("click", (event) => {
    show(button, button.getAttribute("aria-pressed") !== "true");
    // After a tap or a click, typing goes on in the field; from the keyboard, the focus stays, so Enter cannot send the form.
    if (event.detail > 0) document.getElementById(button.getAttribute("aria-controls")).focus();
  });
}
document.querySelector("form").addEventListener("submit", () => {
  for (const button of document.querySelectorAll("button.reveal")) show(button, false);
});`;
const SCRIPT_HASH = createHash("sha256").update(SCRIPT).digest("base64");

/** sandbox without allow-same-origin gives the page an opaque origin, so the bot's pages at the same address cannot reach it: https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox */
export const SECRET_PAGE_HEADERS = {
  "content-security-policy": `sandbox allow-forms allow-scripts; default-src 'none'; script-src 'sha256-${SCRIPT_HASH}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`,
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
} as const;

const STYLE = `
:root { color-scheme: light dark; --fg: #1d2321; --muted: #5b6662; --line: #d5dbd8; --bg: #f7f8f7; --card: #fff; --accent: #1f7a70; --warn-bg: #fff6e0; --warn-fg: #6b4a00; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8ecea; --muted: #a3aeaa; --line: #3a4441; --bg: #141917; --card: #1d2421; --accent: #4fb3a6; --warn-bg: #3a2f12; --warn-fg: #f3d58a; } }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
main { max-width: 34rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
h1 { font-size: 1.3rem; line-height: 1.3; margin: 0 0 1rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.25rem; }
.text { white-space: pre-wrap; margin: 0 0 1rem; }
label { display: block; font-weight: 600; margin: 1rem 0 0.35rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.95rem; word-break: break-all; }
.field { position: relative; }
input { width: 100%; font: inherit; padding: 0.7rem 3rem 0.7rem 0.8rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); }
input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
input::-ms-reveal { display: none; }
button { margin-top: 1.25rem; width: 100%; font: inherit; font-weight: 600; padding: 0.8rem; border: 0; border-radius: 8px; background: var(--accent); color: #fff; }
button.reveal { position: absolute; top: 0; right: 0; bottom: 0; width: 2.75rem; margin: 0; padding: 0; display: flex; align-items: center; justify-content: center; background: transparent; color: var(--muted); border-radius: 0 8px 8px 0; cursor: pointer; }
button.reveal[hidden] { display: none; }
button.reveal:hover, button.reveal:focus-visible { color: var(--fg); }
button.reveal svg { width: 1.25rem; height: 1.25rem; }
button.reveal .shown, button.reveal[aria-pressed="true"] .masked { display: none; }
button.reveal[aria-pressed="true"] .shown { display: inline; }
.facts { color: var(--muted); font-size: 0.9rem; margin: 1rem 0 0; }
.warn { background: var(--warn-bg); color: var(--warn-fg); border-radius: 8px; padding: 0.75rem 0.9rem; font-size: 0.9rem; margin: 1rem 0 0; }
.problem { color: #b3261e; font-weight: 600; margin: 0 0 0.5rem; }
`;

const EYE = `<svg class="masked" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg><svg class="shown" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path d="M3 3l18 18"/></svg>`;

function page(lang: Language, title: string, body: string, script = ""): string {
  return `<!doctype html>
<html lang="${HTML_LANG[lang]}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${escape(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main>${script ? `<script>${script}</script>` : ""}</body>
</html>
`;
}

export function renderSecretForm(link: SecretView, botName: string, options: { lang: Language; quickTunnel: boolean; now: number; problem?: SecretProblem }): string {
  const w = WORDS[options.lang];
  const minutes = Math.max(1, Math.ceil((link.expiresAt - options.now) / 60_000));
  const fields = link.keys
    .map(
      (key, index) =>
        `<label for="k${index}">${escape(key)}</label><div class="field"><input id="k${index}" name="${escape(key)}" type="password" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"><button type="button" class="reveal" aria-controls="k${index}" aria-pressed="false" aria-label="${escape(w.show(key))}" title="${escape(w.showOrHide)}" hidden>${EYE}</button></div>`,
    )
    .join("\n");
  const problem = options.problem === undefined ? undefined : options.problem === "empty" ? w.empty : w.control(options.problem.control);
  return page(
    options.lang,
    w.title(botName, link.keys.length),
    `<h1>${escape(w.asks(botName, link.keys.length))}</h1>
<div class="card">
${problem ? `<p class="problem">${escape(problem)}</p>` : ""}${link.text ? `<p class="text">${escape(link.text)}</p>` : ""}
<form method="post" action="?lang=${options.lang}" accept-charset="utf-8" autocomplete="off">
${fields}
<button type="submit">${escape(w.save)}</button>
</form>
<p class="facts">${escape(w.facts(botName, link.file, minutes))}</p>
${options.quickTunnel ? `<p class="warn">${escape(w.tunnel(botName))}</p>` : ""}
</div>`,
    SCRIPT,
  );
}

const ended = (lang: Language, title: string, heading: string, ...lines: string[]) =>
  page(lang, title, `<h1>${escape(heading)}</h1><div class="card">${lines.map((line) => `<p>${escape(line)}</p>`).join("")}</div>`);

export const renderSecretSaved = (lang: Language, link: SecretView, botName: string) => ended(lang, WORDS[lang].saved, WORDS[lang].saved, WORDS[lang].savedText(link.keys, link.file, botName));

export const renderSecretUsed = (lang: Language) => ended(lang, WORDS[lang].usedTitle, WORDS[lang].used, WORDS[lang].usedText);

export const renderSecretExpired = (lang: Language) => ended(lang, WORDS[lang].expiredTitle, WORDS[lang].expired, WORDS[lang].expiredText);

export const renderNotFound = (lang: Language) => ended(lang, WORDS[lang].notFound, WORDS[lang].notFound, WORDS[lang].notFoundText);

export const renderFailed = (lang: Language, failure: "not written" | { formOverKb: number }) =>
  ended(lang, WORDS[lang].notSaved, WORDS[lang].notSaved, failure === "not written" ? WORDS[lang].notWritten : WORDS[lang].tooBig(failure.formOverKb), WORDS[lang].tryAgain);
