import { type Language, language } from "../core/language.ts";
import { WINDOWS_INSTALL_LINE } from "../core/version.ts";

const ended = (reason: string, mark: string): string => (/[.?!。？！]$/.test(reason.trim()) ? reason.trim() : reason.trim() + mark);

const BLOCKED: Record<Language, string> = {
  en: "A security program (antivirus) can block that, some without asking. Allow Pots in its block log, then run pots service install.",
  zh: "360、火绒这类安全软件会拦下它，有时不弹窗。请在安全软件的拦截记录里放行 Pots，再运行 pots service install。",
  pt: "Um programa de segurança (antivírus) pode bloquear isso, às vezes sem perguntar. Libere o Pots no registro de bloqueios dele e rode pots service install.",
};

const ALLOW: Record<Language, string> = {
  en: "A security program (antivirus) can turn it off: its window then names wscript.exe, but its list of startup programs names pots. Turn pots on again in that list, then run pots service install. Until then, run pots service restart after each start of the computer.",
  zh: "360 这类安全软件会关掉它：弹窗里写的是 wscript.exe，启动项列表里写的是 pots。请在启动项列表里重新启用 pots（360 里：优化加速，启动项管理，取消勾选“隐藏已禁用项”，在 pots 那行点“启动”），再运行 pots service install。在那之前，每次开机后运行 pots service restart。",
  pt: "Um programa de segurança (antivírus) pode desligá-la: a janela dele então fala de wscript.exe, mas a lista de programas de inicialização dele fala de pots. Ligue pots de novo nessa lista e rode pots service install. Até lá, rode pots service restart depois de cada início do computador.",
};

export interface Words {
  intro: string;
  countNotice: (about: string, file: string) => string;
  gitBashMissing: string;
  misreadFolder: (version: string, folder: string) => string;
  permission: (user: string) => string;
  yes: string;
  no: string;
  otherBots: (ids: readonly string[]) => string;
  systemIgnored: string;
  stepAI: string;
  stepName: string;
  whichAI: string;
  whatNext: string;
  chatgpt: string;
  chatgptImages: string;
  claude: string;
  googleAI: string;
  more: string;
  keyOrLocal: string;
  signedIn: (title: string) => string;
  setUp: (title: string) => string;
  whichOne: string;
  otherChatGPT: string;
  otherChatGPTNoImages: string;
  apiKey: string;
  apiKeyAbout: string;
  local: string;
  localAbout: string;
  done: string;
  doneAbout: string;
  whichProvider: string;
  emptyKey: string;
  openPage: (instructions?: string) => string;
  deviceCode: (url: string, code: string) => string;
  signInDone: string;
  signInFailed: (error: string) => string;
  providerRefusedKey: string;
  noConnection: (proxy: string | undefined, set: string) => string;
  proxyKept: (proxy: string, file: string) => string;
  useSystemProxy: (proxy: string) => string;
  systemProxyNotUsed: (proxy: string, set: string) => string;
  proxyNotKept: (file: string, reason: string) => string;
  proxySettingsInvalid: string;
  proxySettingsDenied: string;
  proxySettingsUnavailable: (code: string | undefined) => string;
  noProxyNotKept: (hosts: string) => string;
  proxyNeedsRestart: string;
  proxyNotUsable: (proxy: string) => string;
  signInAgain: string;
  cancelled: string;
  addingAgy: (source: string) => string;
  added: string;
  addedRunning: string;
  agyNoProvider: (provider: string) => string;
  nothingForLogin: string;
  modelsUnread: (key: boolean, error: string) => string;
  trying: (model: string) => string;
  judgeFailed: (judge: string, error: string) => string;
  judgeOnly: (judges: string) => string;
  readyModel: (model: string) => string;
  readyJudge: (judges: string, first: string) => string;
  whichModel: string;
  recommended: string;
  modelFailed: (model: string, error: string) => string;
  noModel: string;
  whichServer: string;
  baseUrl: string;
  serverKey: string;
  modelId: string;
  noModelList: (url: string) => string;
  keyRefused: (url: string) => string;
  contextWindow: string;
  addedTo: (model: string, file: string) => string;
  notFoundIn: (model: string, file: string) => string;
  doesNotAnswer: (model: string, error: string) => string;
  tryAgain: string;
  staysIn: (model: string, file: string) => string;
  whatName: string;
  created: (dir: string) => string;
  noService: (name: string) => string;
  gatewayRuns: (name: string) => string;
  startingGateway: (kind: string) => string;
  installingService: (kind: string) => string;
  setupLeft: (name: string) => string;
  leave: string;
  running: (name: string) => string;
  you: string;
  edited: string;
  reacted: (name: string, emoji: string) => string;
  deleted: (name: string) => string;
  notRunning: (name: string) => string;
  talking: (name: string) => string;
  working: (name: string) => string;
  couldNotWork: (name: string, error: string) => string;
  brokenDefinition: (name: string, error: string) => string;
  asksForSecrets: (name: string, keys: string, file: string) => string;
  couldNotSave: (error: string) => string;
  answeredElsewhere: string;
  secretsAnswered: (saved: string, skipped: string) => string;
  serviceFirst: (kind: string) => string;
  oldGateway: (version: string) => string;
  serviceStarting: string;
  serviceDidNotStart: (seconds: number) => string;
  taskRefused: (reason: string) => string;
  nothingRan: (seconds: number) => string;
  runsOnlyNow: (reason: string) => string;
  runsElevated: string;
  notAtSignIn: string;
  serviceDoesNotAnswer: (seconds: number) => string;
  gatewayGone: string;
  restartOld: string;
  noServicePage: string;
  noServiceAfter: string;
  tunnelStarting: string;
  tunnelDownloading: (progress: string) => string;
  tunnelSetupNote: string;
  tunnelChatNote: string;
  lanNote: string;
  unconfirmedNote: string;
  pageLost: (reason: string) => string;
  restartService: string;
  inTerminal: string;
  noPage: (reason: string) => string;
  whereSetUp: string;
  inBrowser: string;
  onLan: string;
  openingPage: string;
  openingChat: string;
  ifNotOpened: (url: string) => string;
  browserFailed: (browser: string, reason: string) => string;
  openOnDevice: string;
  linkFailed: (error: string) => string;
  useLan: string;
  pageWaiting: string;
  pageWaitingOpen: string;
  stopsAtLogout: (command: string) => string;
  staysOn: string;
  pageMade: (name: string) => string;
  pageEnded: string;
  chatOnDevice: string;
  waitingModel: (name: string, cause: string) => string;
  modelHeld: (name: string, model: string, why: string) => string;
  helpers: (name: string, count: number) => string;
}

const en: Words = {
  intro: "Pots: an AI coworker that lives on your computer.",
  countNotice: (about, file) => `Once a day, Pots tells pots.sh the version it runs, and nothing else (${about}). To turn this off, put "count": false in ${file}.`,
  gitBashMissing: "On Windows, Pots runs commands with Git Bash. Install Git for Windows (https://git-scm.com/download/win). Then run pots init again.",
  misreadFolder: (version, folder) => `Node.js ${version} has a fault with folders such as ${folder}: files stay that Pots deletes, or Node.js stops without a word. Run the line below in PowerShell. It gives Pots a newer Node.js of its own. Your Node.js and your bots stay as they are.\n${WINDOWS_INSTALL_LINE}`,
  permission: (user) =>
    `Pots uses the account that you are logged in with (${user}). It gets full control of this computer. It runs commands, installs software and uses the screen, mouse and keyboard. It does not ask you first. A computer or VM of its own is best. Continue?`,
  yes: "yes",
  no: "no",
  otherBots: (ids) => `You already have ${ids.length === 1 ? "a bot" : `${ids.length} bots`} (${ids.join(", ")}). This makes one more.`,
  systemIgnored: "Pots is already set up on this computer, so --system does nothing here. To make its service a system service (it needs sudo), run: pots service install --system",
  stepAI: "Connect an AI",
  stepName: "Give it a name",
  whichAI: "Which AI do you pay for?",
  whatNext: "What next?",
  chatgpt: "ChatGPT Plus or Pro",
  chatgptImages: "Pots can also make images with it",
  claude: "Claude Pro or Max",
  googleAI: "Google AI Pro or Ultra (Gemini, through Antigravity)",
  more: "GitHub Copilot, Grok, Kimi and more",
  keyOrLocal: "An API key, or a local model",
  signedIn: (title) => `${title} (already signed in)`,
  setUp: (title) => `${title} (already set up)`,
  whichOne: "Which one?",
  otherChatGPT: "ChatGPT, another way to sign in",
  otherChatGPTNoImages: "Pots cannot make images with it",
  apiKey: "An API key",
  apiKeyAbout: "From any provider that Pots supports. Also for decision models, such as Jev",
  local: "A local or OpenAI-compatible server",
  localAbout: "Ollama, LM Studio, llama.cpp, vLLM, a proxy. Your data stays on your computers",
  done: "Done",
  doneAbout: "Show the models you can use now, and stop",
  whichProvider: "Which provider?",
  emptyKey: "It cannot be empty. Paste it, or press Ctrl+C to go back.",
  openPage: (instructions) => `Open this page to sign in${instructions ? ` (${instructions})` : ""}:`,
  deviceCode: (url, code) => `Go to ${url}. Type the code ${code}.`,
  signInDone: "Signed in.",
  signInFailed: (error) => `The sign-in did not work: ${error}`,
  providerRefusedKey: "The provider refused this key. Pots did not save it.",
  noConnection: (proxy, set) =>
    proxy
      ? `this computer cannot connect to the provider through the proxy ${proxy}. Check that the proxy is on. To use another one, run ${set} here, with its address, and then this pots command again.`
      : `this computer cannot connect to the provider. If it needs a proxy, run ${set} here, with your proxy's address, and then this pots command again.`,
  proxyKept: (proxy, file) => `The address of the proxy, ${proxy}, is now kept for Pots in ${file}, which the pi command line reads too.`,
  useSystemProxy: (proxy) => `This computer's settings have a proxy, ${proxy}. Should Pots use it too?`,
  systemProxyNotUsed: (proxy, set) => `This computer's settings have a proxy, ${proxy}. Pots has not kept it. If Pots should use it, run ${set} and then this command again.`,
  proxyNotKept: (file, reason) => `Pots could not save the proxy in ${file}. ${reason} Set httpProxy where you manage pi's settings, or set https_proxy for the Pots background service.`,
  proxySettingsInvalid: "The file is not a valid JSON object. Fix the file and run this command again.",
  proxySettingsDenied: "Pots does not have permission to change the file.",
  proxySettingsUnavailable: (code) => `Pots could not read or write the file${code ? ` (${code})` : ""}.`,
  noProxyNotKept: (hosts) => `NO_PROXY of this terminal also names ${hosts}. Pots does not keep that, so in the background it can go through the proxy to those too.`,
  proxyNeedsRestart: "Restart the gateway that runs: it reads the address when it starts.",
  proxyNotUsable: (proxy) => `This terminal uses the proxy ${proxy}. In the background, Pots can use an http:// or https:// proxy, but not this one. If it needs the proxy, set https_proxy and http_proxy to such an address of it and run this command again. In a password, write % as %25 and @ as %40.`,
  signInAgain: "Sign in again.",
  cancelled: "Cancelled.",
  addingAgy: (source) => `Adding pi-agy (${source}) to the extensions of Pots…`,
  added: "Added.",
  addedRunning: "Added. The gateway that runs loads it in a few seconds.",
  agyNoProvider: (provider) => `pi-agy is in settings.json now, but it gave no "${provider}" provider.`,
  nothingForLogin: "Signed in, but this login has no model or decision model that Pots can use.",
  modelsUnread: (key, error) => `Pots saved the ${key ? "key" : "login"}, but could not read its models: ${error}`,
  trying: (model) => `Trying ${model}…`,
  judgeFailed: (judge, error) => `${judge} cannot be the decision model: ${error}`,
  judgeOnly: (judges) => `${judges} can be the decision model for group messages. Pots also needs a model to think with.`,
  readyModel: (model) => `Ready: ${model}. A new bot can think with it: pots init --model ${model}`,
  readyJudge: (judges, first) => `Ready as a decision model: ${judges}. A new bot can use it: pots init --judge ${first}`,
  whichModel: "Which model should it think with? A strong model that uses tools well is best.",
  recommended: "recommended",
  modelFailed: (model, error) => `${model} does not work with this login: ${error}`,
  noModel: "No model works with this login.",
  whichServer: "Which server?",
  baseUrl: "Its OpenAI-compatible base URL",
  serverKey: "API key (leave it empty if the server needs no key)",
  modelId: "Which model?",
  noModelList: (url) => `There is no model list at ${url}. Type the model ID`,
  keyRefused: (url) => `The server at ${url} does not accept this key.`,
  contextWindow: "Its context window in tokens (Pots needs 32768 or more)",
  addedTo: (model, file) => `Added ${model} to ${file}.`,
  notFoundIn: (model, file) => `pi does not find ${model} in ${file}.`,
  doesNotAnswer: (model, error) => `${model} does not answer: ${error}`,
  tryAgain: "Try again? For example, when the server runs.",
  staysIn: (model, file) => `${model} does not answer. It stays in ${file}.`,
  whatName: "What is its name?",
  created: (dir) => `Created ${dir}`,
  noService: (name) => `Start the gateway with pots start. Then ${name} says hello. Talk to it with pots chat, or in your browser with pots chat --browser.`,
  gatewayRuns: (name) => `The gateway runs. It starts ${name} in a few seconds.`,
  startingGateway: (kind) => `Starting the gateway (${kind}).`,
  installingService: (kind) => `Starting the gateway as a background service (${kind}). It starts again when you log in.`,
  setupLeft: (name) =>
    `${name} is running. Setup has 2 more steps: screen access and your chat app. ${name} helps you with them below (pots chat --browser shows the same chat in your browser). It does all the work that it can do. It asks you only for the work that it cannot do.`,
  leave: "To leave, press Ctrl+C. To continue later, type pots chat, or pots chat --browser for your browser.",
  running: (name) => `${name} is running. Talk to it with pots chat, or in your browser with pots chat --browser. It helps you finish the setup there.`,
  you: "you",
  edited: "(edited)",
  reacted: (name, emoji) => `${name} reacted ${emoji}`,
  deleted: (name) => `${name} deleted a message`,
  notRunning: (name) => `${name} is not running. Your messages wait until it starts (pots service install, or pots start).`,
  talking: (name) => `You are talking to ${name}. To leave, press Ctrl+C.`,
  working: (name) => `${name} is working…`,
  couldNotWork: (name, error) => `${name} could not work: ${error}`,
  brokenDefinition: (name, error) => `${name}'s bot.json has an error, so it keeps its last good settings: ${error}`,
  asksForSecrets: (name, keys, file) => `${name} asks for ${keys}. What you type does not show. It goes only to ${file}, and ${name} does not see it. Press Enter on an empty line to skip one.`,
  couldNotSave: (error) => `It was not saved: ${error}`,
  answeredElsewhere: "This request was answered on the chat page already. Nothing was saved here.",
  secretsAnswered: (saved, skipped) => [saved && `${saved} saved`, skipped && `skipped ${skipped}`].filter(Boolean).join("; "),
  serviceFirst: (kind) => `First Pots starts its background service (${kind}): it serves the setup page, and it starts again when you log in.`,
  oldGateway: (version) => `The Pots service that runs is older than this pots command (${version}). It has no setup page.`,
  serviceStarting: "The Pots service is starting. On some computers this takes a minute.",
  serviceDidNotStart: (seconds) => `the Pots service did not start within ${seconds} seconds (pots service logs shows why)`,
  taskRefused: (reason) => `Windows did not let Pots make or start its scheduled task: ${ended(reason, ".")} ${BLOCKED.en}`,
  nothingRan: (seconds) => `Windows started the Pots service, but nothing of it ran for ${seconds} seconds. ${BLOCKED.en}`,
  runsOnlyNow: (reason) => `Pots runs now, but it does not start by itself when you sign in: Windows did not let its scheduled task start, ${ended(reason, ".")} ${ALLOW.en}`,
  runsElevated: "Pots and its bots have administrator rights now, because this window has them. To run them without: restart the computer, then run pots service restart in a normal window.",
  notAtSignIn: `Pots does not start by itself when you sign in: Windows' scheduled task for it is off or missing. ${ALLOW.en}`,
  serviceDoesNotAnswer: (seconds) => `the Pots service did not answer within ${seconds} seconds (pots service logs shows why)`,
  gatewayGone: "the Pots gateway that ran has stopped (its log shows why: pots service logs, or the terminal where it ran)",
  restartOld: "the Pots service that runs is older than this pots command: run pots service restart, then pots init again",
  noServicePage: "--no-service, and no Pots service runs to serve it",
  noServiceAfter: "The Pots service could not start, as said above, so Pots does not try it again now.",
  tunnelStarting: "Starting a Cloudflare Quick Tunnel for the link: this takes up to a minute. The first time, Pots also downloads the program for it (20 to 55 MB).",
  tunnelDownloading: (progress) => `Still downloading cloudflared, the program that makes the link (${progress}). A slow connection needs some minutes for it.`,
  tunnelSetupNote:
    "This link goes through Cloudflare's free tunnel, as many websites do: Cloudflare relays what is typed on the page, such as a key, and can technically see it. If that matters to you, press Ctrl+C and set up in this terminal instead: pots init --terminal.",
  tunnelChatNote:
    "This link goes through Cloudflare's free tunnel, as many websites do: Cloudflare relays what is typed on the page, such as a key the bot asks for, and can technically see it. If that matters to you, answer such requests here with pots chat.",
  lanNote: "This link is plain HTTP on your local network: use it only on a network that you trust, such as your home's. What is typed on the page, such as an API key, is not encrypted.",
  unconfirmedNote: "This link may take a few minutes to open, so wait and try again if it does not open.",
  pageLost: (reason) => `pots init cannot follow the setup page any more (${reason}). The page itself goes on; pots status shows the bot once it is made.`,
  restartService: "Restart it now (pots service restart), then open the setup page",
  inTerminal: "Set up here in the terminal",
  noPage: (reason) => `No setup page: ${ended(reason, ".")} The setup goes on here in the terminal.`,
  whereSetUp: "Where do you want to set up your bot?",
  inBrowser: "In a browser on your phone or a computer (recommended)",
  onLan: "In a browser on this network: plain HTTP, only on a network that you trust",
  openingPage: "Opening the setup page in your browser.",
  openingChat: "Opening the chat page in your browser.",
  ifNotOpened: (url) => `If it did not open, open this address in a browser on this computer. Do not share it:\n  ${url}`,
  browserFailed: (browser, reason) => `The browser in BROWSER (${browser}) did not start: ${reason}`,
  openOnDevice: "Open this link on your phone or another computer. It works for an hour. Do not share it:",
  linkFailed: (error) => `Pots cannot make a link for another device: ${error}`,
  useLan: "Use a link on this network instead (plain HTTP: only on a network that you trust)?",
  pageWaiting: "Waiting for the setup on the page. You can close this terminal: the page does not need it.",
  pageWaitingOpen: "Waiting for the setup on the page. Keep this terminal open, and use another one for the command below.",
  stopsAtLogout: (command) => `Pots stops when you log out of this computer, as when you close SSH. To keep it on, run this once as an administrator (root):\n  ${command}`,
  staysOn: "Pots now stays on when you log out. You can close this terminal: the page does not need it.",
  pageMade: (name) => `${name} is made and runs. It talks with you on the page; pots chat shows the same chat here.`,
  pageEnded: "The setup link ended. For a new one, run pots init again.",
  chatOnDevice: "Open this link on your phone or another computer. Do not share it:",
  waitingModel: (name, cause) => `${name} waits for its model: ${cause} It tries again by itself; your messages are not lost.`,
  modelHeld: (name, model, why) => `${name} does not use ${model} now: ${why}`,
  helpers: (name, count) => `${name} has ${count} helper${count === 1 ? "" : "s"} at work.`,
};

const zh: Words = {
  intro: "Pots：一个住在你电脑上的 AI 同事。",
  countNotice: (about, file) => `Pots 每天告诉 pots.sh 一次它在跑的版本，不发别的（${about}）。要关掉，在 ${file} 里写上 "count": false。`,
  gitBashMissing: "在 Windows 上，Pots 用 Git Bash 跑命令。请先装 Git for Windows（https://git-scm.com/download/win），再运行 pots init。",
  misreadFolder: (version, folder) => `Node.js ${version} 有个毛病：在 ${folder} 这样的文件夹里，Pots 要删的文件会删不掉，Node.js 也可能自己退出。请在 PowerShell 里运行下面这行。它给 Pots 单独装一份新的 Node.js，你的 Node.js 和 bot 都不变。\n${WINDOWS_INSTALL_LINE}`,
  permission: (user) => `Pots 会用你现在登录的电脑账户（${user}），完全接管这台电脑。它会跑命令、装软件、用屏幕、鼠标和键盘，事先不问你。最好给它一台单独的电脑或虚拟机。继续吗？`,
  yes: "是",
  no: "否",
  otherBots: (ids) => `你已经有 ${ids.length} 个 bot（${ids.join("、")}）。这会再建一个。`,
  systemIgnored: "这台电脑已经装好 Pots，所以 --system 在这里不起作用。要把它的服务改成系统服务（需要 sudo），请运行：pots service install --system",
  stepAI: "接上 AI",
  stepName: "起个名字",
  whichAI: "用哪家的 AI？选你已经付费的那家就行",
  whatNext: "还要接什么？",
  chatgpt: "ChatGPT Plus / Pro",
  chatgptImages: "用它，Pots 还能生成图片",
  claude: "Claude Pro / Max",
  googleAI: "Google AI Pro / Ultra（Gemini，通过 Antigravity）",
  more: "GitHub Copilot、Grok、Kimi 等",
  keyOrLocal: "API key，或本地模型",
  signedIn: (title) => `${title}（已登录）`,
  setUp: (title) => `${title}（已设置）`,
  whichOne: "选哪一个？",
  otherChatGPT: "ChatGPT（另一种登录方式）",
  otherChatGPTNoImages: "用它，Pots 不能生成图片",
  apiKey: "API key",
  apiKeyAbout: "Pots 支持的任何一家。Jev 这类决策模型也在这里",
  local: "本地或兼容 OpenAI 的服务器",
  localAbout: "Ollama、LM Studio、llama.cpp、vLLM、代理服务。数据留在你自己的电脑上",
  done: "完成",
  doneAbout: "列出现在能用的模型，然后退出",
  whichProvider: "哪一家？",
  emptyKey: "不能为空。粘贴进来，或按 Ctrl+C 返回。",
  openPage: (instructions) => `打开这个页面登录${instructions ? `（${instructions}）` : ""}：`,
  deviceCode: (url, code) => `打开 ${url}，输入代码 ${code}。`,
  signInDone: "已登录。",
  signInFailed: (error) => `登录没成功：${error}`,
  providerRefusedKey: "服务商拒绝了这个密钥。Pots 没有保存它。",
  noConnection: (proxy, set) =>
    proxy
      ? `这台电脑通过代理 ${proxy} 连不上服务商。请确认代理已打开。要换代理，请先在这里运行 ${set}（换成新的代理地址），再运行一次这个 pots 命令。`
      : `这台电脑连不上服务商。如果它要用代理，请先在这里运行 ${set}（换成你的代理地址），再运行一次这个 pots 命令。`,
  proxyKept: (proxy, file) => `已经替 Pots 把代理地址 ${proxy} 记在 ${file} 里，pi 命令行也会读这个文件。`,
  useSystemProxy: (proxy) => `这台电脑的系统设置里开着代理 ${proxy}。要让 Pots 也用它吗？`,
  systemProxyNotUsed: (proxy, set) => `这台电脑的系统设置里开着代理 ${proxy}，没有替 Pots 记下它。要让 Pots 也用它，请运行 ${set}，再运行一次这个命令。`,
  proxyNotKept: (file, reason) => `Pots 没有把代理地址存到 ${file}。${reason}请在你管理 pi 设置的地方设定 httpProxy，或为 Pots 后台服务设定 https_proxy。`,
  proxySettingsInvalid: "文件内容不是有效的 JSON 对象。请修好文件，再运行一次这个命令。",
  proxySettingsDenied: "Pots 没有权限修改这个文件。",
  proxySettingsUnavailable: (code) => `Pots 无法读取或写入这个文件${code ? `（${code}）` : ""}。`,
  noProxyNotKept: (hosts) => `这个终端的 NO_PROXY 里还有 ${hosts}。Pots 不保存这一项，所以在后台运行时，访问它们也可能走代理。`,
  proxyNeedsRestart: "请重启正在运行的网关：它启动时才读这个地址。",
  proxyNotUsable: (proxy) => `这个终端用的是代理 ${proxy}。Pots 在后台运行时能用 http:// 或 https:// 地址的代理，用不了这一个。如果它需要代理，请把 https_proxy 和 http_proxy 都设成代理的这种地址，再运行一次这个命令。密码里的 % 要写成 %25，@ 要写成 %40。`,
  signInAgain: "重新登录。",
  cancelled: "已取消。",
  addingAgy: (source) => `正在把 pi-agy（${source}）加进 Pots 的扩展…`,
  added: "加好了。",
  addedRunning: "加好了。运行中的网关几秒内会载入它。",
  agyNoProvider: (provider) => `pi-agy 已经写进 settings.json，但没有带来 "${provider}"。`,
  nothingForLogin: "已登录，但这个登录没有 Pots 能用的模型或决策模型。",
  modelsUnread: (key, error) => `Pots 已保存这个${key ? "密钥" : "登录"}，但读不到它的模型：${error}`,
  trying: (model) => `正在试 ${model}…`,
  judgeFailed: (judge, error) => `${judge} 不能当决策模型：${error}`,
  judgeOnly: (judges) => `${judges} 可以当决策模型，判断群消息。Pots 还要一个模型来思考。`,
  readyModel: (model) => `能用了：${model}。新 bot 可以用它思考：pots init --model ${model}`,
  readyJudge: (judges, first) => `可以当决策模型了：${judges}。新 bot 可以用它：pots init --judge ${first}`,
  whichModel: "用哪个模型？选能力强、会用工具的最好。",
  recommended: "推荐",
  modelFailed: (model, error) => `${model} 用这个登录用不了：${error}`,
  noModel: "这个登录没有能用的模型。",
  whichServer: "哪种服务器？",
  baseUrl: "它的 OpenAI 兼容地址（base URL）",
  serverKey: "API key（不需要密钥就留空）",
  modelId: "哪个模型？",
  noModelList: (url) => `${url} 没有模型列表。输入模型 ID`,
  keyRefused: (url) => `${url} 的服务器不接受这个密钥。`,
  contextWindow: "它的上下文长度，单位 token（Pots 要 32768 以上）",
  addedTo: (model, file) => `已把 ${model} 加进 ${file}。`,
  notFoundIn: (model, file) => `pi 在 ${file} 里找不到 ${model}。`,
  doesNotAnswer: (model, error) => `${model} 没有回应：${error}`,
  tryAgain: "再试一次吗？比如等服务器跑起来以后。",
  staysIn: (model, file) => `${model} 没有回应。它还留在 ${file} 里。`,
  whatName: "叫它什么？",
  created: (dir) => `已创建 ${dir}`,
  noService: (name) => `用 pots start 启动网关，${name} 就会打招呼。用 pots chat 和它聊，或用 pots chat --browser 在浏览器里聊。`,
  gatewayRuns: (name) => `网关在运行，几秒内会启动 ${name}。`,
  startingGateway: (kind) => `正在启动网关（${kind}）。`,
  installingService: (kind) => `正在把网关装成后台服务（${kind}）。以后你登录电脑，它会自己启动。`,
  setupLeft: (name) => `${name} 启动了。设置还剩 2 步：开屏幕权限、连聊天软件。${name} 在下面带你做完（pots chat --browser 在浏览器里打开同一个对话）。它能做的，它自己做；做不了的，才找你。`,
  leave: "要走开，按 Ctrl+C。回来时输入 pots chat 接着做，或用 pots chat --browser 在浏览器里接着做。",
  running: (name) => `${name} 启动了。用 pots chat 和它聊，或用 pots chat --browser 在浏览器里聊，它会带你做完设置。`,
  you: "你",
  edited: "（改过）",
  reacted: (name, emoji) => `${name} 回应了 ${emoji}`,
  deleted: (name) => `${name} 删了一条消息`,
  notRunning: (name) => `${name} 没在运行。你的消息会等它启动（pots service install 或 pots start）。`,
  talking: (name) => `你在和 ${name} 聊天。要走开，按 Ctrl+C。`,
  working: (name) => `${name} 正在干活…`,
  couldNotWork: (name, error) => `${name} 没法干活：${error}`,
  brokenDefinition: (name, error) => `${name} 的 bot.json 有错，它先用上一次能用的设置：${error}`,
  asksForSecrets: (name, keys, file) => `${name} 要 ${keys}。你输入的内容不显示，只写进 ${file}，${name} 看不到。直接按回车，就跳过这一项。`,
  couldNotSave: (error) => `没存上：${error}`,
  answeredElsewhere: "这个请求已经在聊天页面上回答了。这里没有保存任何内容。",
  secretsAnswered: (saved, skipped) => [saved && `已保存 ${saved}`, skipped && `已跳过 ${skipped}`].filter(Boolean).join("；"),
  serviceFirst: (kind) => `Pots 先启动后台服务（${kind}）：设置页面由它提供。以后你登录电脑，它会自己启动。`,
  oldGateway: (version) => `正在运行的 Pots 服务比这个 pots 命令（${version}）旧，没有设置页面。`,
  serviceStarting: "Pots 后台服务正在启动，有的电脑上要一分钟左右。",
  serviceDidNotStart: (seconds) => `Pots 后台服务 ${seconds} 秒内没有启动（pots service logs 里有原因）`,
  taskRefused: (reason) => `Windows 没有让 Pots 建好或启动它的计划任务：${ended(reason, "。")}${BLOCKED.zh}`,
  nothingRan: (seconds) => `Windows 启动了 Pots 后台服务，但 ${seconds} 秒里什么都没有运行。${BLOCKED.zh}`,
  runsOnlyNow: (reason) => `Pots 现在在运行，但你登录电脑时它不会自己启动：Windows 没有让它的计划任务启动，${ended(reason, "。")}${ALLOW.zh}`,
  runsElevated: "Pots 和它的 bot 现在有管理员权限，因为这个窗口有。不想这样：重启电脑，再在普通窗口里运行 pots service restart。",
  notAtSignIn: `你登录电脑时，Pots 不会自己启动：Windows 里它的计划任务被关掉了，或者不在了。${ALLOW.zh}`,
  serviceDoesNotAnswer: (seconds) => `Pots 后台服务 ${seconds} 秒内没有应答（pots service logs 里有原因）`,
  gatewayGone: "刚才在运行的 Pots 网关停了（它的日志里有原因：pots service logs，或它运行的那个终端）",
  restartOld: "正在运行的 Pots 服务比这个 pots 命令旧：先运行 pots service restart，再运行 pots init",
  noServicePage: "用了 --no-service，也没有 Pots 服务在运行来提供它",
  noServiceAfter: "Pots 后台服务启动不了，原因在上面，所以现在不再试。",
  tunnelStarting: "正在为链接启动 Cloudflare Quick Tunnel，最多要一分钟。第一次还要下载它的程序（20 到 55 MB）。",
  tunnelDownloading: (progress) => `还在下载生成链接用的程序 cloudflared（${progress}）。网慢时要几分钟。`,
  tunnelSetupNote: "这个链接经过 Cloudflare 的免费通道，很多网站都这样用：Cloudflare 转发页面上输入的内容（比如密钥），技术上能看到。如果你在意，可以按 Ctrl+C，改在这个终端里设置：pots init --terminal。",
  tunnelChatNote: "这个链接经过 Cloudflare 的免费通道，很多网站都这样用：Cloudflare 转发页面上输入的内容（比如 bot 要的密钥），技术上能看到。如果你在意，可以在这里用 pots chat 填写这类请求。",
  lanNote: "这个链接是你局域网里的普通 HTTP：只在你信任的网络里用，比如家里的网络。页面上输入的内容（比如 API key）不加密。",
  unconfirmedNote: "这个链接可能要等几分钟才能打开，打不开时等一会儿再试。",
  pageLost: (reason) => `pots init 没法再跟进设置页面（${reason}）。页面本身照常；bot 建好后，pots status 会显示它。`,
  restartService: "现在重启它（pots service restart），然后打开设置页面",
  inTerminal: "在这个终端里设置",
  noPage: (reason) => `没法用设置页面：${ended(reason, "。")}下面在终端里接着设置。`,
  whereSetUp: "你想在哪里设置你的 bot？",
  inBrowser: "在手机或电脑的浏览器里（推荐）",
  onLan: "在这个网络里的浏览器上：普通 HTTP，只在你信任的网络里用",
  openingPage: "正在浏览器里打开设置页面。",
  openingChat: "正在浏览器里打开聊天页面。",
  ifNotOpened: (url) => `如果没打开，在这台电脑的浏览器里打开这个地址。不要分享给别人：\n  ${url}`,
  browserFailed: (browser, reason) => `BROWSER 里的浏览器（${browser}）没能启动：${reason}`,
  openOnDevice: "在手机或另一台电脑上打开这个链接。1 小时内有效。不要分享给别人：",
  linkFailed: (error) => `Pots 没法生成给其他设备用的链接：${error}`,
  useLan: "改用这个网络里的链接吗？（普通 HTTP，只在你信任的网络里用）",
  pageWaiting: "正在等你在页面上完成设置。可以关掉这个终端：页面不需要它。",
  pageWaitingOpen: "正在等你在页面上完成设置。先别关这个终端，在另一个终端里运行下面的命令。",
  stopsAtLogout: (command) => `你一退出这台电脑的登录（比如断开 SSH），Pots 就会停。要让它一直运行，请用管理员（root）身份运行一次这条命令：\n  ${command}`,
  staysOn: "现在你退出登录后，Pots 也会一直运行。可以关掉这个终端：页面不需要它。",
  pageMade: (name) => `${name} 建好了，正在运行。它在页面上和你聊；pots chat 在这里显示同一个聊天。`,
  pageEnded: "设置链接已失效。要新的，请再运行 pots init。",
  chatOnDevice: "在手机或另一台电脑上打开这个链接。不要分享给别人：",
  waitingModel: (name, cause) => `${name} 在等它的模型：${cause} 它会自己再试；你的消息不会丢。`,
  modelHeld: (name, model, why) => `${name} 现在不用 ${model}：${why}`,
  helpers: (name, count) => `${name} 有 ${count} 个助手在干活。`,
};

const pt: Words = {
  intro: "Pots: um colega de trabalho com IA que vive no seu computador.",
  countNotice: (about, file) => `Uma vez por dia, o Pots informa ao pots.sh a versão que está rodando, e nada mais (${about}). Para desligar, coloque "count": false em ${file}.`,
  gitBashMissing: "No Windows, o Pots usa o Git Bash para executar comandos. Instale o Git for Windows (https://git-scm.com/download/win). Depois, execute pots init de novo.",
  misreadFolder: (version, folder) => `O Node.js ${version} tem uma falha com pastas como ${folder}: ficam arquivos que o Pots apaga, ou o Node.js para sem aviso. Execute a linha abaixo no PowerShell. Ela dá ao Pots um Node.js próprio e mais novo. O seu Node.js e os seus bots ficam como estão.\n${WINDOWS_INSTALL_LINE}`,
  permission: (user) =>
    `O Pots usa a conta com que você entrou neste computador (${user}). Ele recebe controle total deste computador. Ele executa comandos, instala programas e usa a tela, o mouse e o teclado. Ele não pergunta antes. O melhor é um computador ou uma VM só para ele. Continuar?`,
  yes: "sim",
  no: "não",
  otherBots: (ids) => `Você já tem ${ids.length === 1 ? "um bot" : `${ids.length} bots`} (${ids.join(", ")}). Isto cria mais um.`,
  systemIgnored: "O Pots já está configurado neste computador, então --system não faz nada aqui. Para transformar o serviço dele em um serviço do sistema (precisa de sudo), rode: pots service install --system",
  stepAI: "Conecte uma IA",
  stepName: "Dê um nome",
  whichAI: "Qual IA você assina?",
  whatNext: "E agora?",
  chatgpt: "ChatGPT Plus ou Pro",
  chatgptImages: "Com ela, o Pots também cria imagens",
  claude: "Claude Pro ou Max",
  googleAI: "Google AI Pro ou Ultra (Gemini, pelo Antigravity)",
  more: "GitHub Copilot, Grok, Kimi e outras",
  keyOrLocal: "Uma chave de API ou um modelo local",
  signedIn: (title) => `${title} (já conectado)`,
  setUp: (title) => `${title} (já configurado)`,
  whichOne: "Qual delas?",
  otherChatGPT: "ChatGPT, outra forma de entrar",
  otherChatGPTNoImages: "Com ela, o Pots não cria imagens",
  apiKey: "Uma chave de API",
  apiKeyAbout: "De qualquer provedor que o Pots aceita. Também para modelos de decisão, como o Jev",
  local: "Um servidor local ou compatível com a OpenAI",
  localAbout: "Ollama, LM Studio, llama.cpp, vLLM, um proxy. Seus dados ficam nos seus computadores",
  done: "Concluir",
  doneAbout: "Mostra os modelos que você pode usar agora e sai",
  whichProvider: "Qual provedor?",
  emptyKey: "Não pode ficar vazio. Cole aqui ou aperte Ctrl+C para voltar.",
  openPage: (instructions) => `Abra esta página para entrar${instructions ? ` (${instructions})` : ""}:`,
  deviceCode: (url, code) => `Abra ${url}. Digite o código ${code}.`,
  signInDone: "Conectado.",
  signInFailed: (error) => `Não foi possível entrar: ${error}`,
  providerRefusedKey: "O provedor recusou esta chave. O Pots não a salvou.",
  noConnection: (proxy, set) =>
    proxy
      ? `este computador não consegue se conectar ao provedor pelo proxy ${proxy}. Confira se o proxy está ligado. Para usar outro, execute ${set} aqui, com o endereço dele, e depois este comando do pots de novo.`
      : `este computador não consegue se conectar ao provedor. Se ele precisa de um proxy, execute ${set} aqui, com o endereço do seu proxy, e depois este comando do pots de novo.`,
  proxyKept: (proxy, file) => `O endereço do proxy, ${proxy}, agora fica guardado para o Pots em ${file}, que o pi na linha de comando também lê.`,
  useSystemProxy: (proxy) => `As configurações deste computador têm um proxy, ${proxy}. O Pots deve usá-lo também?`,
  systemProxyNotUsed: (proxy, set) => `As configurações deste computador têm um proxy, ${proxy}. O Pots não o guardou. Para o Pots usá-lo também, execute ${set} e depois este comando de novo.`,
  proxyNotKept: (file, reason) => `O Pots não conseguiu salvar o proxy em ${file}. ${reason} Defina httpProxy onde você gerencia as configurações do pi ou defina https_proxy para o serviço do Pots em segundo plano.`,
  proxySettingsInvalid: "O arquivo não contém um objeto JSON válido. Corrija o arquivo e execute este comando de novo.",
  proxySettingsDenied: "O Pots não tem permissão para alterar o arquivo.",
  proxySettingsUnavailable: (code) => `O Pots não conseguiu ler ou gravar o arquivo${code ? ` (${code})` : ""}.`,
  noProxyNotKept: (hosts) => `O NO_PROXY deste terminal também tem ${hosts}. O Pots não guarda isso, então em segundo plano ele pode passar pelo proxy para esses também.`,
  proxyNeedsRestart: "Reinicie o gateway que está rodando: ele lê o endereço quando inicia.",
  proxyNotUsable: (proxy) => `Este terminal usa o proxy ${proxy}. Em segundo plano, o Pots pode usar um proxy http:// ou https://, mas não este. Se ele precisa do proxy, defina https_proxy e http_proxy com um endereço assim e execute este comando de novo. Na senha, escreva % como %25 e @ como %40.`,
  signInAgain: "Entre de novo.",
  cancelled: "Cancelado.",
  addingAgy: (source) => `Adicionando o pi-agy (${source}) às extensões do Pots…`,
  added: "Adicionado.",
  addedRunning: "Adicionado. O gateway em execução carrega o pi-agy em alguns segundos.",
  agyNoProvider: (provider) => `O pi-agy está no settings.json agora, mas não trouxe o provedor "${provider}".`,
  nothingForLogin: "Conectado, mas esta conta não tem modelo nem modelo de decisão que o Pots possa usar.",
  modelsUnread: (key, error) => `O Pots salvou ${key ? "a chave" : "a conta"}, mas não conseguiu ler os modelos: ${error}`,
  trying: (model) => `Testando ${model}…`,
  judgeFailed: (judge, error) => `${judge} não pode ser o modelo de decisão: ${error}`,
  judgeOnly: (judges) => `${judges} pode ser o modelo de decisão das mensagens dos grupos. O Pots também precisa de um modelo para pensar.`,
  readyModel: (model) => `Pronto: ${model}. Um novo bot pode pensar com ele: pots init --model ${model}`,
  readyJudge: (judges, first) => `Pronto como modelo de decisão: ${judges}. Um novo bot pode usar: pots init --judge ${first}`,
  whichModel: "Com qual modelo ele vai pensar? O melhor é um modelo forte que usa bem as ferramentas.",
  recommended: "recomendado",
  modelFailed: (model, error) => `${model} não funciona com esta conta: ${error}`,
  noModel: "Nenhum modelo funciona com esta conta.",
  whichServer: "Qual servidor?",
  baseUrl: "A URL base compatível com a OpenAI",
  serverKey: "Chave de API (deixe em branco se o servidor não exigir uma chave)",
  modelId: "Qual modelo?",
  noModelList: (url) => `Não há lista de modelos em ${url}. Digite o ID do modelo`,
  keyRefused: (url) => `O servidor em ${url} não aceita esta chave.`,
  contextWindow: "A janela de contexto, em tokens (o Pots precisa de 32768 ou mais)",
  addedTo: (model, file) => `${model} foi adicionado a ${file}.`,
  notFoundIn: (model, file) => `O pi não encontra ${model} em ${file}.`,
  doesNotAnswer: (model, error) => `${model} não responde: ${error}`,
  tryAgain: "Tentar de novo? Por exemplo, quando o servidor estiver rodando.",
  staysIn: (model, file) => `${model} não responde. Ele continua em ${file}.`,
  whatName: "Qual é o nome do seu bot?",
  created: (dir) => `Criado: ${dir}`,
  noService: (name) => `Inicie o gateway com pots start. Depois, ${name} diz oi. Fale com ele com pots chat, ou no navegador com pots chat --browser.`,
  gatewayRuns: (name) => `O gateway está rodando. Ele inicia ${name} em alguns segundos.`,
  startingGateway: (kind) => `Iniciando o gateway (${kind}).`,
  installingService: (kind) => `Iniciando o gateway como serviço em segundo plano (${kind}). Ele inicia de novo quando você entra no computador.`,
  setupLeft: (name) =>
    `${name} está rodando. A configuração tem mais 2 passos: o acesso à tela e o seu app de chat. ${name} ajuda você com eles aqui embaixo (pots chat --browser mostra a mesma conversa no navegador). Ele faz tudo o que pode fazer. Ele pede a você só o que ele não pode fazer.`,
  leave: "Para sair, aperte Ctrl+C. Para continuar depois, digite pots chat, ou pots chat --browser para o navegador.",
  running: (name) => `${name} está rodando. Fale com ele com pots chat, ou no navegador com pots chat --browser. Lá, ele ajuda você a terminar a configuração.`,
  you: "você",
  edited: "(editada)",
  reacted: (name, emoji) => `${name} reagiu ${emoji}`,
  deleted: (name) => `${name} apagou uma mensagem`,
  notRunning: (name) => `${name} não está rodando. Suas mensagens esperam até ele iniciar (pots service install ou pots start).`,
  talking: (name) => `Você está falando com ${name}. Para sair, aperte Ctrl+C.`,
  working: (name) => `${name} está trabalhando…`,
  couldNotWork: (name, error) => `${name} não conseguiu trabalhar: ${error}`,
  brokenDefinition: (name, error) => `O bot.json de ${name} tem um erro, então ele segue com as últimas configurações válidas: ${error}`,
  asksForSecrets: (name, keys, file) => `${name} pede ${keys}. O que você digita não aparece. Vai só para ${file}, e ${name} não vê. Aperte Enter numa linha vazia para pular um.`,
  couldNotSave: (error) => `Não foi salvo: ${error}`,
  answeredElsewhere: "Este pedido já foi respondido na página de conversa. Nada foi salvo aqui.",
  secretsAnswered: (saved, skipped) => [saved && `${saved} — salvo`, skipped && `${skipped} — ignorado`].filter(Boolean).join("; "),
  serviceFirst: (kind) => `Primeiro o Pots inicia o serviço em segundo plano (${kind}): ele serve a página de configuração e inicia de novo quando você entra no computador.`,
  oldGateway: (version) => `O serviço do Pots que está rodando é mais antigo que este comando pots (${version}). Ele não tem a página de configuração.`,
  serviceStarting: "O serviço do Pots está iniciando. Em alguns computadores isso leva um minuto.",
  serviceDidNotStart: (seconds) => `o serviço do Pots não iniciou em ${seconds} segundos (pots service logs mostra por quê)`,
  taskRefused: (reason) => `O Windows não deixou o Pots criar ou iniciar a tarefa agendada dele: ${ended(reason, ".")} ${BLOCKED.pt}`,
  nothingRan: (seconds) => `O Windows iniciou o serviço do Pots, mas nada dele rodou em ${seconds} segundos. ${BLOCKED.pt}`,
  runsOnlyNow: (reason) => `O Pots está rodando agora, mas não inicia sozinho quando você entra no computador: o Windows não deixou a tarefa agendada dele iniciar, ${ended(reason, ".")} ${ALLOW.pt}`,
  runsElevated: "O Pots e os bots dele têm direitos de administrador agora, porque esta janela tem. Para rodá-los sem isso: reinicie o computador e rode pots service restart em uma janela normal.",
  notAtSignIn: `O Pots não inicia sozinho quando você entra no computador: a tarefa agendada dele no Windows está desligada ou não existe. ${ALLOW.pt}`,
  serviceDoesNotAnswer: (seconds) => `o serviço do Pots não respondeu em ${seconds} segundos (pots service logs mostra por quê)`,
  gatewayGone: "o gateway do Pots que estava rodando parou (o log dele mostra por quê: pots service logs, ou o terminal onde ele rodava)",
  restartOld: "o serviço do Pots que está rodando é mais antigo que este comando pots: rode pots service restart e depois pots init de novo",
  noServicePage: "--no-service, e nenhum serviço do Pots roda para servi-la",
  noServiceAfter: "O serviço do Pots não pôde iniciar, como dito acima, então o Pots não tenta de novo agora.",
  tunnelStarting: "Iniciando um Cloudflare Quick Tunnel para o link: isso leva até um minuto. Na primeira vez, o Pots também baixa o programa dele (20 a 55 MB).",
  tunnelDownloading: (progress) => `Ainda baixando o cloudflared, o programa que faz o link (${progress}). Em uma conexão lenta, isso leva alguns minutos.`,
  tunnelSetupNote:
    "Este link passa pelo túnel gratuito da Cloudflare, como muitos sites: a Cloudflare repassa o que é digitado na página, como uma chave, e, tecnicamente, pode ver. Se isso importa para você, aperte Ctrl+C e configure neste terminal: pots init --terminal.",
  tunnelChatNote:
    "Este link passa pelo túnel gratuito da Cloudflare, como muitos sites: a Cloudflare repassa o que é digitado na página, como uma chave que o bot pede, e, tecnicamente, pode ver. Se isso importa para você, responda a esses pedidos aqui com pots chat.",
  lanNote: "Este link é HTTP simples na sua rede local: use só em uma rede em que você confia, como a de casa. O que é digitado na página, como uma chave de API, não é criptografado.",
  unconfirmedNote: "Este link pode levar alguns minutos para abrir, então espere um pouco e tente de novo se não abrir.",
  pageLost: (reason) => `O pots init não consegue mais acompanhar a página de configuração (${reason}). A página continua; pots status mostra o bot quando ele for criado.`,
  restartService: "Reiniciar agora (pots service restart) e abrir a página de configuração",
  inTerminal: "Configurar aqui no terminal",
  noPage: (reason) => `Sem página de configuração: ${ended(reason, ".")} A configuração continua aqui no terminal.`,
  whereSetUp: "Onde você quer configurar o seu bot?",
  inBrowser: "Em um navegador no celular ou em um computador (recomendado)",
  onLan: "Em um navegador nesta rede: HTTP simples, só em uma rede em que você confia",
  openingPage: "Abrindo a página de configuração no navegador.",
  openingChat: "Abrindo a página de conversa no navegador.",
  ifNotOpened: (url) => `Se ela não abriu, abra este endereço em um navegador neste computador. Não o compartilhe:\n  ${url}`,
  browserFailed: (browser, reason) => `O navegador em BROWSER (${browser}) não iniciou: ${reason}`,
  openOnDevice: "Abra este link no celular ou em outro computador. Ele vale por uma hora. Não o compartilhe:",
  linkFailed: (error) => `O Pots não consegue fazer um link para outro dispositivo: ${error}`,
  useLan: "Usar um link nesta rede (HTTP simples: só em uma rede em que você confia)?",
  pageWaiting: "Esperando a configuração na página. Você pode fechar este terminal: a página não precisa dele.",
  pageWaitingOpen: "Esperando a configuração na página. Deixe este terminal aberto e use outro para o comando abaixo.",
  stopsAtLogout: (command) => `O Pots para quando você sai da sua conta neste computador, como ao fechar o SSH. Para ele continuar rodando, execute isto uma vez como administrador (root):\n  ${command}`,
  staysOn: "Agora o Pots continua rodando quando você sai da sua conta. Você pode fechar este terminal: a página não precisa dele.",
  pageMade: (name) => `${name} foi criado e está rodando. Ele fala com você na página; pots chat mostra a mesma conversa aqui.`,
  pageEnded: "O link de configuração terminou. Para um novo, execute pots init de novo.",
  chatOnDevice: "Abra este link no celular ou em outro computador. Não o compartilhe:",
  waitingModel: (name, cause) => `${name} espera o modelo: ${cause} Ele tenta de novo sozinho; suas mensagens não se perdem.`,
  modelHeld: (name, model, why) => `${name} não usa ${model} agora: ${why}`,
  helpers: (name, count) => `${name} tem ${count} ajudante${count === 1 ? "" : "s"} trabalhando.`,
};

export const WORDS: Record<Language, Words> = { en, zh, pt };

export const words = (): Words => WORDS[language()];
