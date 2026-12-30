import type { Language } from "../core/language.ts";
import type { DesktopView } from "./desktop.ts";
import { escape, HTML_LANG } from "./html.ts";

const en = {
  title: "{bots} desktop",
  asks: "{bot} needs you for one step",
  linkUntil: "The link works until {time}",
  afterStart: "{n} minutes after Start",
  whatTitle: "What this link can do",
  what: "It controls the whole desktop of {bots} computer, with every site signed in there. Nothing shows before you press Start, and only the first device that presses Start can use the link.",
  tunnel: "The picture goes through Cloudflare's free tunnel: Cloudflare can see the screen and what you type.",
  start: "Start",
  continue: "Continue",
  fineResize: "When you start, {bots} desktop takes the shape of your screen if it can, and goes back when you hand it back.",
  fineWhole: "The link controls the whole desktop. You can zoom in on any part of it.",
  fineArea: "Start at the spot {bot} marked. You can still use the whole desktop.",
  elsewhere: "This link is open on another device. Only the device that pressed Start first can use it.",
  busy: "Someone is using this desktop through another link right now. Try again when they are done.",
  unreachable: "Pots could not reach {bots} desktop, and has told {bot}. Try again in a moment.",
  network: "No connection to {bot}. Check your network and try again.",
  noscript: "This page needs JavaScript.",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  task: "What to do",
  fold: "Fold",
  hintMeta: "The link ends at {time} · only this device can use it",
  gestures: "Drag the controls to any edge. Open More to choose a screen or switch to trackpad mode. Tap to click. Slide to move the picture. To drag an item, hold until the ring appears, then move. With two fingers, tap to right-click, slide to scroll or pinch to zoom.",
  direct: "Touch",
  screens: "Screens",
  screen: "Screen {n}",
  chooseScreen: "Choose a screen",
  pick: "Tap to zoom here. This won't click the desktop.",
  back: "Back to step",
  reset: "Reset view",
  close: "Close",
  keyboard: "Keyboard",
  more: "More",
  done: "Done",
  typeInto: "To {bot}:",
  hideTyped: "Hide what I type",
  enter: "Enter",
  closeKeyboard: "Close the keyboard",
  upright: "Turn upright to see more.",
  hintPassword: "Tap the password field on the screen, then the keyboard button.",
  hintCode: "Tap the code field on the screen, then the keyboard button.",
  hintText: "Tap the field on the screen, then the keyboard button.",
  esc: "Esc",
  tab: "Tab",
  backspace: "Delete",
  selectAll: "Select all",
  paste: "Paste",
  reconnect: "Reconnect",
  trackpad: "Trackpad",
  trackpadNote: "In trackpad mode, slide to move the pointer and tap to click there.",
  picture: "Picture",
  fitPhone: "Fit phone",
  fitWindow: "Fit window",
  whole: "Whole",
  actual: "1:1",
  cannotRow: "I can't do it, hand back",
  handBackTitle: "Hand back to {bot}?",
  handBackNote: "{bot} will check this step with a screenshot, then carry on.",
  notePlaceholder: "Anything for {bot}? (optional) For example: the code went to my email",
  handBackDone: "✓ Done, hand back",
  handBackCannot: "I can't do it, hand back ({bot} will try another way)",
  keepGoing: "Keep going",
  fullscreen: "Full screen",
  typeClipboard: "Type my clipboard",
  keys: "Send keys",
  keysHintMac: "The keyboard types straight in · ⌘C and ⌘V become Ctrl+C and Ctrl+V · ⌘⇧V types your clipboard",
  keysHint: "The keyboard types straight in",
  oneMinute: "1 minute left",
  noResize: "This desktop keeps its own size. Pinch to zoom in and out.",
  clipboardEmpty: "The clipboard is empty.",
  clipboardDenied: "The browser did not let the page read the clipboard.",
  typed: "Typed {n} characters",
  failed: "Could not do that: {reason}",
  endedDone: "Handed back to {bot}",
  endedDoneText: "You can close this page. {bot} will tell you in the chat how it went.",
  endedCannot: "Handed back to {bot}",
  endedCannotText: "{bot} knows you could not do this step, and will try another way. You can close this page.",
  restored: "The desktop has its own size again.",
  endedExpired: "This link has ended",
  endedExpiredText: "Ask {bot} for a new link if you still need the desktop.",
  endedRevoked: "{bot} took this link back",
  endedRevokedText: "Ask {bot} for a new link if you still need the desktop.",
  notFound: "This link does not work",
  notFoundText: "It may have ended, or been taken back.",
  notRunning: "{bot} isn't running",
  notRunningText: "This page goes on by itself once {bot} runs again.",
};

type Words = typeof en;

const zh: Words = {
  title: "{bot} 的桌面",
  asks: "{bot} 需要你帮一步",
  linkUntil: "链接 {time} 后失效",
  afterStart: "开始后有 {n} 分钟",
  whatTitle: "这个链接能做什么",
  what: "能操作 {bot} 电脑的整个桌面，包括上面已登录的网站。按「开始」前不显示任何画面；只有第一个按「开始」的设备能用。",
  tunnel: "画面经过 Cloudflare 的免费通道，Cloudflare 能看到画面和你打的字。",
  start: "开始",
  continue: "继续",
  fineResize: "开始后，{bot} 的桌面会尽量改成你屏幕的形状，交还时改回来",
  fineWhole: "能操作整个桌面，想看哪里都可以放大。",
  fineArea: "先看 {bot} 标的地方。仍能操作整个桌面。",
  elsewhere: "这个链接已经在另一台设备上打开了。只有第一个按「开始」的设备能用。",
  busy: "现在有人在用另一个链接操作这台桌面，等他们用完再试。",
  unreachable: "Pots 连不上 {bot} 的桌面，已经告诉 {bot} 了。稍后再试。",
  network: "连不上 {bot}，检查网络后再试。",
  noscript: "这个页面需要 JavaScript。",
  connecting: "正在连接…",
  reconnecting: "正在重连…",
  task: "要做什么",
  fold: "收起",
  hintMeta: "链接 {time} 后失效 · 只有这台设备能用",
  gestures: "按住悬浮按钮拖到任一边。点「更多」可以选屏幕或切换到触控板。轻点是点击，滑动挪画面。想拖动电脑上的东西，长按到出现圆环再拖。双指轻点是右键，滑动是滚轮，捏合能缩放。",
  direct: "直点",
  screens: "屏幕",
  screen: "屏幕 {n}",
  chooseScreen: "选一块屏幕",
  pick: "点哪里就放大哪里，不会点到电脑。",
  back: "回到这步",
  reset: "还原画面",
  close: "关闭",
  keyboard: "键盘",
  more: "更多",
  done: "完成",
  typeInto: "打进 {bot}：",
  hideTyped: "遮住我打的字",
  enter: "回车",
  closeKeyboard: "收起键盘",
  upright: "转回竖屏看全输入框",
  hintPassword: "先点画面里的密码框，再点键盘按钮。",
  hintCode: "先点画面里的验证码框，再点键盘按钮。",
  hintText: "先点画面里的输入框，再点键盘按钮。",
  esc: "Esc",
  tab: "Tab",
  backspace: "删除",
  selectAll: "全选",
  paste: "粘贴",
  reconnect: "重连",
  trackpad: "触控板",
  trackpadNote: "触控板模式下，滑动移指针，轻点按下。",
  picture: "画面",
  fitPhone: "匹配手机",
  fitWindow: "匹配窗口",
  whole: "整屏",
  actual: "1:1",
  cannotRow: "我做不了，交还",
  handBackTitle: "交还给 {bot}？",
  handBackNote: "{bot} 会截图检查这一步，然后接着做。",
  notePlaceholder: "想告诉 {bot} 的话（可不填），比如「验证码发到了我邮箱」",
  handBackDone: "✓ 做完了，交还",
  handBackCannot: "做不了，交还（{bot} 会换别的办法）",
  keepGoing: "再看看",
  fullscreen: "全屏",
  typeClipboard: "把我的剪贴板打进去",
  keys: "发送组合键",
  keysHintMac: "键盘直接打进去 · ⌘C / ⌘V 自动换成 Ctrl+C / Ctrl+V · ⌘⇧V 打出你的剪贴板",
  keysHint: "键盘直接打进去",
  oneMinute: "还剩 1 分钟",
  noResize: "这台桌面不能改大小。双指捏合可以放大缩小。",
  clipboardEmpty: "剪贴板是空的。",
  clipboardDenied: "浏览器不让这个页面读剪贴板。",
  typed: "已打 {n} 个字",
  failed: "没做成：{reason}",
  endedDone: "已交还给 {bot}",
  endedDoneText: "可以关掉这个页面了。{bot} 会在聊天里告诉你结果。",
  endedCannot: "已交还给 {bot}",
  endedCannotText: "{bot} 知道你做不了这一步，会换别的办法。可以关掉这个页面了。",
  restored: "桌面已改回原来的大小。",
  endedExpired: "这个链接已失效",
  endedExpiredText: "还需要的话，请 {bot} 再发一个链接。",
  endedRevoked: "{bot} 收回了这个链接",
  endedRevokedText: "还需要的话，请 {bot} 再发一个链接。",
  notFound: "这个链接不能用",
  notFoundText: "它可能已经失效，或者被收回了。",
  notRunning: "{bot} 没有在运行",
  notRunningText: "{bot} 恢复运行后，这个页面会自动继续。",
};

const pt: Words = {
  title: "Área de trabalho de {bot}",
  asks: "{bot} precisa de você em uma etapa",
  linkUntil: "O link expira às {time}",
  afterStart: "{n} minutos depois de começar",
  whatTitle: "O que este link pode fazer",
  what: "Ele controla toda a área de trabalho do computador de {bot}, incluindo os sites em que já há login. Nada aparece antes de você apertar Começar, e só o primeiro dispositivo que apertar Começar pode usar o link.",
  tunnel: "A imagem passa pelo túnel gratuito da Cloudflare: a Cloudflare pode ver a tela e o que você digita.",
  start: "Começar",
  continue: "Continuar",
  fineResize: "Ao começar, a área de trabalho de {bot} se ajusta ao formato da sua tela, se puder, e volta ao normal quando você devolver.",
  fineWhole: "O link controla toda a área de trabalho. Você pode ampliar qualquer parte dela.",
  fineArea: "Você começa no ponto que {bot} marcou. Ainda pode usar toda a área de trabalho.",
  elsewhere: "Este link está aberto em outro dispositivo. Só o dispositivo que apertou Começar primeiro pode usá-lo.",
  busy: "Alguém está usando esta área de trabalho por outro link agora. Tente de novo quando a pessoa terminar.",
  unreachable: "O Pots não conseguiu acessar a área de trabalho de {bot} e já avisou {bot}. Tente de novo daqui a pouco.",
  network: "Sem conexão com {bot}. Verifique a rede e tente de novo.",
  noscript: "Esta página precisa de JavaScript.",
  connecting: "Conectando…",
  reconnecting: "Reconectando…",
  task: "O que fazer",
  fold: "Recolher",
  hintMeta: "O link expira às {time} · só este dispositivo pode usá-lo",
  gestures: "Arraste os controles para qualquer borda. Abra Mais para escolher uma tela ou mudar para o modo trackpad. Toque para clicar. Deslize para mover a imagem. Para arrastar um item, segure até aparecer o anel e depois mova. Com dois dedos, toque para clicar com o botão direito, deslize para rolar ou faça o movimento de pinça para dar zoom.",
  direct: "Toque",
  screens: "Telas",
  screen: "Tela {n}",
  chooseScreen: "Escolha uma tela",
  pick: "Toque para ampliar aqui. Isso não clica na área de trabalho.",
  back: "Voltar à etapa",
  reset: "Restaurar visualização",
  close: "Fechar",
  keyboard: "Teclado",
  more: "Mais",
  done: "Concluir",
  typeInto: "Para {bot}:",
  hideTyped: "Ocultar o que eu digito",
  enter: "Enter",
  closeKeyboard: "Fechar o teclado",
  upright: "Gire para a vertical para ver mais.",
  hintPassword: "Toque no campo de senha na tela e depois no botão do teclado.",
  hintCode: "Toque no campo do código na tela e depois no botão do teclado.",
  hintText: "Toque no campo na tela e depois no botão do teclado.",
  esc: "Esc",
  tab: "Tab",
  backspace: "Apagar",
  selectAll: "Selecionar tudo",
  paste: "Colar",
  reconnect: "Reconectar",
  trackpad: "Trackpad",
  trackpadNote: "No modo trackpad, deslize para mover o ponteiro e toque para clicar onde ele está.",
  picture: "Imagem",
  fitPhone: "Ajustar ao celular",
  fitWindow: "Ajustar à janela",
  whole: "Inteira",
  actual: "1:1",
  cannotRow: "Não consigo, devolver",
  handBackTitle: "Devolver para {bot}?",
  handBackNote: "{bot} vai conferir esta etapa com uma captura de tela e depois continuar.",
  notePlaceholder: "Algo para {bot}? (opcional) Por exemplo: o código foi para o meu e-mail",
  handBackDone: "✓ Pronto, devolver",
  handBackCannot: "Não consigo, devolver ({bot} vai tentar de outro jeito)",
  keepGoing: "Continuar usando",
  fullscreen: "Tela cheia",
  typeClipboard: "Digitar o que eu copiei",
  keys: "Enviar teclas",
  keysHintMac: "O teclado digita direto · ⌘C e ⌘V viram Ctrl+C e Ctrl+V · ⌘⇧V digita o que você copiou",
  keysHint: "O teclado digita direto",
  oneMinute: "Falta 1 minuto",
  noResize: "Esta área de trabalho mantém o próprio tamanho. Faça o movimento de pinça para ampliar e reduzir.",
  clipboardEmpty: "A área de transferência está vazia.",
  clipboardDenied: "O navegador não deixou a página ler a área de transferência.",
  typed: "{n} caracteres digitados",
  failed: "Não deu certo: {reason}",
  endedDone: "Devolvido para {bot}",
  endedDoneText: "Pode fechar esta página. {bot} vai contar no chat como foi.",
  endedCannot: "Devolvido para {bot}",
  endedCannotText: "{bot} sabe que você não conseguiu fazer esta etapa e vai tentar de outro jeito. Pode fechar esta página.",
  restored: "A área de trabalho voltou ao tamanho original.",
  endedExpired: "Este link expirou",
  endedExpiredText: "Peça um novo link a {bot} se ainda precisar da área de trabalho.",
  endedRevoked: "{bot} revogou este link",
  endedRevokedText: "Peça um novo link a {bot} se ainda precisar da área de trabalho.",
  notFound: "Este link não funciona",
  notFoundText: "Ele pode ter expirado ou sido revogado.",
  notRunning: "{bot} não está rodando",
  notRunningText: "Esta página continua sozinha quando {bot} voltar a rodar.",
};

const WORDS: Record<Language, Words> = { en, zh, pt };

const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);

export const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

// 'self' matches ws: and wss: only from CSP Level 3 on: https://www.w3.org/TR/CSP3/#changes-from-level-2
export function desktopHeaders(hosts: readonly (string | undefined)[]): Record<string, string> {
  const socket = [...new Set(hosts.filter((host): host is string => !!host && /^[A-Za-z0-9.:[\]-]+$/.test(host)))].map((host) => ` wss://${host} ws://${host}`).join("");
  return {
    "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'${socket}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cache-control": "no-store",
    "x-robots-tag": "noindex, nofollow",
  };
}

interface DesktopFacts {
  bot: string;
  lang: Language;
  text: string;
  input: string | null;
  area: readonly number[] | null;
  minutes: number;
  remote: string;
  words: Omit<Words, "tunnel">;
}

const STEP = /^\s*(\d{1,2}[.)、）:：](?!\d)|[(（]\d{1,2}[)）]|[\u2460-\u2473\u2776-\u2793]|[-*•·–](?=\s))\s*(\S.*)$/;

export function textHtml(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .split("\n")
    .map((line) => {
      const step = STEP.exec(line);
      if (step) return `<p class="step"><span class="n">${escape(step[1]!)}</span><span>${escape(step[2]!)}</span></p>`;
      return line.trim() ? `<p>${escape(line.trimEnd())}</p>` : `<p class="gap"></p>`;
    })
    .join("");
}

export function isLongText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.includes("\n")) return true;
  let width = 0;
  for (const char of trimmed) width += /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(char) ? 2 : 1;
  return width > 90;
}

const KIT = "../../__pots/kit/desktop/";
const WAIT_SCRIPT = "../../__pots/kit/init/wait.js";

function page(lang: Language, title: string, body: string, head = ""): string {
  return `<!doctype html>
<html lang="${HTML_LANG[lang]}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-visual">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${escape(title)}</title>
<link rel="stylesheet" href="${KIT}desktop.css">
${head}</head>
<body>
${body}
</body>
</html>
`;
}

export function renderDesktopPage(view: DesktopView, botName: string, options: { lang: Language; quickTunnel: boolean; remote: string }): string {
  const words = Object.fromEntries(Object.entries(WORDS[options.lang]).map(([key, text]) => [key, fill(text, { bot: botName, bots: possessive(botName) })])) as Words;
  const { tunnel, ...scriptWords } = words;
  const facts: DesktopFacts = {
    bot: botName,
    lang: options.lang,
    text: view.text,
    input: view.input,
    area: view.area,
    minutes: view.minutes,
    remote: options.remote,
    words: scriptWords,
  };
  // "</script" in the text would end the element: https://html.spec.whatwg.org/multipage/scripting.html#restrictions-for-contents-of-script-elements
  const json = JSON.stringify(facts).replace(/</g, "\\u003c");
  const initial = escape(botName.trim().charAt(0).toUpperCase() || "P");
  return page(
    options.lang,
    words.title,
    `<script type="application/json" id="pots-facts">${json}</script>
<main id="start" class="page">
  <div class="who"><span class="ava" aria-hidden="true">${initial}</span><span>${escape(words.asks)}</span></div>
  <div class="ask words${isLongText(view.text) ? " long" : ""}" id="ask">${textHtml(view.text)}</div>
  <div class="meta" id="start-meta"></div>
  <details class="fold"><summary>${escape(words.whatTitle)}</summary><p>${escape(words.what)}${options.quickTunnel ? ` ${escape(tunnel)}` : ""}</p></details>
  <noscript><p class="msg">${escape(words.noscript)}</p></noscript>
  <div class="go">
    <p class="msg" id="start-msg" role="alert"></p>
    <button type="button" class="big" id="start-button" disabled>${escape(words.start)}</button>
    <p class="fine">${escape(view.resizable ? words.fineResize : view.area ? words.fineArea : words.fineWhole)}</p>
  </div>
</main>`,
    `<link rel="modulepreload" href="${KIT}novnc.js">\n<script type="module" src="${KIT}desktop.js"></script>\n`,
  );
}

export function renderDesktopEnded(state: "done" | "cannot" | "expired" | "revoked" | "missing" | "not-running", botName: string, lang: Language): string {
  const words = WORDS[lang];
  const [title, text] =
    state === "done"
      ? [words.endedDone, words.endedDoneText]
      : state === "cannot"
        ? [words.endedCannot, words.endedCannotText]
        : state === "expired"
          ? [words.endedExpired, words.endedExpiredText]
          : state === "revoked"
            ? [words.endedRevoked, words.endedRevokedText]
            : state === "not-running"
              ? [words.notRunning, words.notRunningText]
              : [words.notFound, words.notFoundText];
  const values = { bot: botName || "the bot" };
  return page(
    lang,
    fill(title, values),
    `<main class="page ended"><div class="check ${state === "done" || state === "cannot" ? "good" : "gone"}" aria-hidden="true"></div><h1>${escape(fill(title, values))}</h1><p class="meta">${escape(fill(text, values))}</p></main>`,
    state === "not-running" ? `<script type="module" src="${WAIT_SCRIPT}"></script>\n` : "",
  );
}
