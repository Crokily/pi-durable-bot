import { type Language, language } from "./language.ts";

// What pots init, pots login and pots chat say to people, in the languages Pots speaks, chosen by the language of this
// computer. Each language says the same things in its own words, written to ASD-STE100 (Simplified Technical English,
// and the same rules in Chinese and Portuguese): short sentences, one thing in each, the reader's own words. Names of
// products and commands stay as they are. What only a coding agent or a script reads, such as the errors of flags and
// pots login --list, is English.

export interface Words {
  /** The language, in English, for a new bot's first instructions. */
  name: string;
  intro: string;
  gitBashMissing: string;
  permission: (user: string) => string;
  yes: string;
  no: string;
  otherBots: (ids: readonly string[]) => string;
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
  signInAgain: string;
  cancelled: string;
  addingAgy: (source: string) => string;
  added: string;
  addedRunning: string;
  agyNoProvider: (provider: string) => string;
  nothingForLogin: string;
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
  /** What a new bot asks once its setup is done, to learn what the person wants it to do. */
  firstQuestion: string;
  you: string;
  edited: string;
  reacted: (name: string, emoji: string) => string;
  deleted: (name: string) => string;
  notRunning: (name: string) => string;
  talking: (name: string) => string;
  working: (name: string) => string;
  couldNotWork: (name: string, error: string) => string;
  asksForSecrets: (name: string, keys: string, file: string) => string;
  couldNotSave: (error: string) => string;
  /** What the setup page of pots init --browser says beyond the words above. {name}-style fields are filled in on the page. */
  page: PageWords;
}

interface PageWords {
  title: string;
  setUp: string;
  go: string;
  lead: string;
  yourSubscription: string;
  ready: string;
  more: string;
  back: string;
  cancel: string;
  tryAgain: string;
  search: string;
  noMatch: string;
  keyNote: string;
  signIn: string;
  key: string;
  openSignIn: string;
  signInHint: string;
  enterCode: string;
  copy: string;
  copied: string;
  copyFailed: string;
  open: string;
  notOffered: string;
  worksHere: string;
  pasteHint: string;
  pastePlaceholder: string;
  continue: string;
  empty: string;
  waiting: string;
  looking: string;
  modelNote: string;
  findModels: string;
  addAndTry: string;
  giveModelId: string;
  thinkingWith: string;
  bring: string;
  waking: string;
  making: string;
  done: string;
  ended: string;
  endedText: string;
  noScript: string;
  /** In the terminal: how to open the page from another computer. */
  forward: (port: number, user: string) => string;
}

const en: Words = {
  name: "English",
  intro: "Pots: an AI coworker that lives on your computer.",
  gitBashMissing: "On Windows, Pots runs commands with Git Bash. Install Git for Windows (https://git-scm.com/download/win). Then run pots init again.",
  permission: (user) =>
    `Pots uses the account that you are logged in with (${user}). It gets full control of this computer. It runs commands, installs software and uses the screen, mouse and keyboard. It does not ask you first. A computer or VM of its own is best. Continue?`,
  yes: "yes",
  no: "no",
  otherBots: (ids) => `You already have ${ids.length === 1 ? "a bot" : `${ids.length} bots`} (${ids.join(", ")}). This makes one more.`,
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
  signInAgain: "Sign in again.",
  cancelled: "Cancelled.",
  addingAgy: (source) => `Adding pi-agy (${source}) to the extensions of Pots…`,
  added: "Added.",
  addedRunning: "Added. The gateway that runs loads it in a few seconds.",
  agyNoProvider: (provider) => `pi-agy is in settings.json now, but it gave no "${provider}" provider.`,
  nothingForLogin: "Signed in, but this login has no model or decision model that Pots can use.",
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
  serverKey: 'API key (keep "none" if it needs no key)',
  modelId: "Which model?",
  noModelList: (url) => `There is no model list at ${url}. Type the model ID`,
  contextWindow: "Its context window in tokens (Pots needs 32768 or more)",
  addedTo: (model, file) => `Added ${model} to ${file}.`,
  notFoundIn: (model, file) => `pi does not find ${model} in ${file}.`,
  doesNotAnswer: (model, error) => `${model} does not answer: ${error}`,
  tryAgain: "Try again? For example, when the server runs.",
  staysIn: (model, file) => `${model} does not answer. It stays in ${file}.`,
  whatName: "What is its name?",
  created: (dir) => `Created ${dir}`,
  noService: (name) => `Start the gateway with pots start. Then ${name} says hello. Talk to it with pots chat.`,
  gatewayRuns: (name) => `The gateway runs. It starts ${name} in a few seconds.`,
  startingGateway: (kind) => `Starting the gateway (${kind}).`,
  installingService: (kind) => `Starting the gateway as a background service (${kind}). It starts again when you log in.`,
  setupLeft: (name) =>
    `${name} is running. Setup has 2 more steps: screen access and your chat app. ${name} helps you with them below. It does all the work that it can do. It asks you only for the work that it cannot do.`,
  leave: "To leave, press Ctrl+C. To continue later, type pots chat.",
  running: (name) => `${name} is running. Talk to it with pots chat. It helps you finish the setup there.`,
  firstQuestion: "Let's talk a little: what do you want me to do for you?",
  you: "you",
  edited: "(edited)",
  reacted: (name, emoji) => `${name} reacted :${emoji}:`,
  deleted: (name) => `${name} deleted a message`,
  notRunning: (name) => `${name} is not running. Your messages wait until it starts (pots service install, or pots start).`,
  talking: (name) => `You are talking to ${name}. To leave, press Ctrl+C.`,
  working: (name) => `${name} is working…`,
  couldNotWork: (name, error) => `${name} could not work: ${error}`,
  asksForSecrets: (name, keys, file) => `${name} asks for ${keys}. What you type does not show. It goes only to ${file}, and ${name} does not see it. Press Enter on an empty line to skip one.`,
  couldNotSave: (error) => `It was not saved: ${error}`,
  page: {
    title: "Set up Pots",
    setUp: "Let’s set you up.",
    go: "OK, continue",
    lead: "Sign in with a subscription that you pay for, use an API key, or use a model on your own computer.",
    yourSubscription: "Your subscription",
    ready: "ready",
    more: "More subscriptions",
    back: "Back",
    cancel: "Cancel",
    tryAgain: "Try again",
    search: "Search providers",
    noMatch: "No provider matches.",
    keyNote: "The key stays on this computer. The bot does not see it.",
    signIn: "Sign in: {name}",
    key: "Your {name} API key",
    openSignIn: "Open the sign-in page",
    signInHint: "Sign in on the page of the provider. Then come back here.",
    enterCode: "Go to {host}. Type this code:",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Select it and copy it",
    open: "Open {host}",
    notOffered: "Not here: {ways}. For these, run pots login in a terminal.",
    worksHere: "works from here",
    pasteHint: "Did you sign in on another device? Then the provider shows a code, or the browser stops on a page that does not load (its address starts with http://localhost). Paste that code, or the full address of that page.",
    pastePlaceholder: "The code, or the full address of the page",
    continue: "Continue",
    empty: "It cannot be empty.",
    waiting: "Waiting…",
    looking: "Looking…",
    modelNote: "Pots tries the model that you choose first.",
    findModels: "Find its models",
    addAndTry: "Add it and try it",
    giveModelId: "Type the model ID.",
    thinkingWith: "It thinks with {model}",
    bring: "Bring it to life",
    waking: "Starting {name}…",
    making: "Pots makes its folder and starts it. The first time, this can take a minute.",
    done: "All done! You can close this window now.",
    ended: "This setup has ended",
    endedText: "For a new one, run pots init --browser again.",
    noScript: "This page needs JavaScript. Or run pots init in a terminal.",
    forward: (port, user) => `On another computer? First forward the port: ssh -L ${port}:127.0.0.1:${port} ${user}@<this computer>. Then open the address there.`,
  },
};

const zh: Words = {
  name: "Simplified Chinese",
  intro: "Pots：一个住在你电脑上的 AI 同事。",
  gitBashMissing: "在 Windows 上，Pots 用 Git Bash 跑命令。请先装 Git for Windows（https://git-scm.com/download/win），再运行 pots init。",
  permission: (user) => `Pots 会用你现在登录的电脑账户（${user}），完全接管这台电脑。它会跑命令、装软件、用屏幕、鼠标和键盘，事先不问你。最好给它一台单独的电脑或虚拟机。继续吗？`,
  yes: "是",
  no: "否",
  otherBots: (ids) => `你已经有 ${ids.length} 个 bot（${ids.join("、")}）。这会再建一个。`,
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
  signInAgain: "重新登录。",
  cancelled: "已取消。",
  addingAgy: (source) => `正在把 pi-agy（${source}）加进 Pots 的扩展…`,
  added: "加好了。",
  addedRunning: "加好了。运行中的网关几秒内会载入它。",
  agyNoProvider: (provider) => `pi-agy 已经写进 settings.json，但没有带来 "${provider}"。`,
  nothingForLogin: "已登录，但这个登录没有 Pots 能用的模型或决策模型。",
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
  serverKey: "API key（不需要的话，保留 none）",
  modelId: "哪个模型？",
  noModelList: (url) => `${url} 没有模型列表。输入模型 ID`,
  contextWindow: "它的上下文长度，单位 token（Pots 要 32768 以上）",
  addedTo: (model, file) => `已把 ${model} 加进 ${file}。`,
  notFoundIn: (model, file) => `pi 在 ${file} 里找不到 ${model}。`,
  doesNotAnswer: (model, error) => `${model} 没有回应：${error}`,
  tryAgain: "再试一次吗？比如等服务器跑起来以后。",
  staysIn: (model, file) => `${model} 没有回应。它还留在 ${file} 里。`,
  whatName: "叫它什么？",
  created: (dir) => `已创建 ${dir}`,
  noService: (name) => `用 pots start 启动网关，${name} 就会打招呼。用 pots chat 和它聊。`,
  gatewayRuns: (name) => `网关在运行，几秒内会启动 ${name}。`,
  startingGateway: (kind) => `正在启动网关（${kind}）。`,
  installingService: (kind) => `正在把网关装成后台服务（${kind}）。以后你登录电脑，它会自己启动。`,
  setupLeft: (name) => `${name} 启动了。设置还剩 2 步：开屏幕权限、连聊天软件。${name} 在下面带你做完。它能做的，它自己做；做不了的，才找你。`,
  leave: "要走开，按 Ctrl+C。回来时输入 pots chat，接着做。",
  running: (name) => `${name} 启动了。用 pots chat 和它聊，它会带你做完设置。`,
  firstQuestion: "我们简单聊聊吧：你希望我帮你做些什么？",
  you: "你",
  edited: "（改过）",
  reacted: (name, emoji) => `${name} 回应了 :${emoji}:`,
  deleted: (name) => `${name} 删了一条消息`,
  notRunning: (name) => `${name} 没在运行。你的消息会等它启动（pots service install 或 pots start）。`,
  talking: (name) => `你在和 ${name} 聊天。要走开，按 Ctrl+C。`,
  working: (name) => `${name} 正在干活…`,
  couldNotWork: (name, error) => `${name} 没法干活：${error}`,
  asksForSecrets: (name, keys, file) => `${name} 要 ${keys}。你输入的内容不显示，只写进 ${file}，${name} 看不到。直接按回车，就跳过这一项。`,
  couldNotSave: (error) => `没存上：${error}`,
  page: {
    title: "设置 Pots",
    setUp: "开始设置吧。",
    go: "好的，继续",
    lead: "用你已经付费的订阅登录，或者用 API key，或者用你自己电脑上的模型。",
    yourSubscription: "你的订阅",
    ready: "可用",
    more: "更多订阅",
    back: "返回",
    cancel: "取消",
    tryAgain: "再试一次",
    search: "搜索服务商",
    noMatch: "没有匹配的服务商。",
    keyNote: "key 只存在这台电脑上，bot 看不到它。",
    signIn: "登录：{name}",
    key: "你的 {name} API key",
    openSignIn: "打开登录页面",
    signInHint: "在服务商的页面上登录，然后回到这里。",
    enterCode: "打开 {host}，输入这个码：",
    copy: "复制",
    copied: "已复制",
    copyFailed: "请选中后复制",
    open: "打开 {host}",
    notOffered: "这里不提供：{ways}。这些请在终端里运行 pots login。",
    worksHere: "在这里能用",
    pasteHint: "在另一台设备上登录了？服务商会显示一个码，或者浏览器停在一个打不开的页面（地址以 http://localhost 开头）。把那个码，或那个页面的完整地址，粘贴到这里。",
    pastePlaceholder: "那个码，或页面的完整地址",
    continue: "继续",
    empty: "不能为空。",
    waiting: "等待中…",
    looking: "查找中…",
    modelNote: "Pots 会先试一下你选的模型。",
    findModels: "查找它的模型",
    addAndTry: "添加并试一下",
    giveModelId: "请输入模型 ID。",
    thinkingWith: "它用 {model} 思考",
    bring: "让它醒来",
    waking: "正在启动 {name}…",
    making: "Pots 正在建它的文件夹并启动它。第一次可能要一分钟。",
    done: "全部完成！现在可以关掉这个窗口了。",
    ended: "这次设置已经结束",
    endedText: "要重新设置，请再运行 pots init --browser。",
    noScript: "这个页面需要 JavaScript。也可以在终端里运行 pots init。",
    forward: (port, user) => `在另一台电脑上？先转发端口：ssh -L ${port}:127.0.0.1:${port} ${user}@<这台电脑>，再在那里打开这个地址。`,
  },
};

const pt: Words = {
  name: "Brazilian Portuguese",
  intro: "Pots: um colega de trabalho com IA que vive no seu computador.",
  gitBashMissing: "No Windows, o Pots usa o Git Bash para executar comandos. Instale o Git for Windows (https://git-scm.com/download/win). Depois, execute pots init de novo.",
  permission: (user) =>
    `O Pots usa a conta com que você entrou neste computador (${user}). Ele recebe controle total deste computador. Ele executa comandos, instala programas e usa a tela, o mouse e o teclado. Ele não pergunta antes. O melhor é um computador ou uma VM só para ele. Continuar?`,
  yes: "sim",
  no: "não",
  otherBots: (ids) => `Você já tem ${ids.length === 1 ? "um bot" : `${ids.length} bots`} (${ids.join(", ")}). Isto cria mais um.`,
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
  signInAgain: "Entre de novo.",
  cancelled: "Cancelado.",
  addingAgy: (source) => `Adicionando o pi-agy (${source}) às extensões do Pots…`,
  added: "Adicionado.",
  addedRunning: "Adicionado. O gateway em execução carrega o pi-agy em alguns segundos.",
  agyNoProvider: (provider) => `O pi-agy está no settings.json agora, mas não trouxe o provedor "${provider}".`,
  nothingForLogin: "Conectado, mas esta conta não tem modelo nem modelo de decisão que o Pots possa usar.",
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
  serverKey: 'Chave de API (deixe "none" se ele não precisa de chave)',
  modelId: "Qual modelo?",
  noModelList: (url) => `Não há lista de modelos em ${url}. Digite o ID do modelo`,
  contextWindow: "A janela de contexto, em tokens (o Pots precisa de 32768 ou mais)",
  addedTo: (model, file) => `${model} foi adicionado a ${file}.`,
  notFoundIn: (model, file) => `O pi não encontra ${model} em ${file}.`,
  doesNotAnswer: (model, error) => `${model} não responde: ${error}`,
  tryAgain: "Tentar de novo? Por exemplo, quando o servidor estiver rodando.",
  staysIn: (model, file) => `${model} não responde. Ele continua em ${file}.`,
  whatName: "Qual é o nome do seu bot?",
  created: (dir) => `Criado: ${dir}`,
  noService: (name) => `Inicie o gateway com pots start. Depois, ${name} diz oi. Fale com ele com pots chat.`,
  gatewayRuns: (name) => `O gateway está rodando. Ele inicia ${name} em alguns segundos.`,
  startingGateway: (kind) => `Iniciando o gateway (${kind}).`,
  installingService: (kind) => `Iniciando o gateway como serviço em segundo plano (${kind}). Ele inicia de novo quando você entra no computador.`,
  setupLeft: (name) =>
    `${name} está rodando. A configuração tem mais 2 passos: o acesso à tela e o seu app de chat. ${name} ajuda você com eles aqui embaixo. Ele faz tudo o que pode fazer. Ele pede a você só o que ele não pode fazer.`,
  leave: "Para sair, aperte Ctrl+C. Para continuar depois, digite pots chat.",
  running: (name) => `${name} está rodando. Fale com ele com pots chat. Lá, ele ajuda você a terminar a configuração.`,
  firstQuestion: "Vamos conversar um pouco: o que você quer que eu faça por você?",
  you: "você",
  edited: "(editada)",
  reacted: (name, emoji) => `${name} reagiu :${emoji}:`,
  deleted: (name) => `${name} apagou uma mensagem`,
  notRunning: (name) => `${name} não está rodando. Suas mensagens esperam até ele iniciar (pots service install ou pots start).`,
  talking: (name) => `Você está falando com ${name}. Para sair, aperte Ctrl+C.`,
  working: (name) => `${name} está trabalhando…`,
  couldNotWork: (name, error) => `${name} não conseguiu trabalhar: ${error}`,
  asksForSecrets: (name, keys, file) => `${name} pede ${keys}. O que você digita não aparece. Vai só para ${file}, e ${name} não vê. Aperte Enter numa linha vazia para pular um.`,
  couldNotSave: (error) => `Não foi salvo: ${error}`,
  page: {
    title: "Configurar o Pots",
    setUp: "Vamos configurar.",
    go: "Certo, continuar",
    lead: "Entre com uma assinatura que você já paga, use uma chave de API ou use um modelo no seu próprio computador.",
    yourSubscription: "Sua assinatura",
    ready: "pronto",
    more: "Mais assinaturas",
    back: "Voltar",
    cancel: "Cancelar",
    tryAgain: "Tentar de novo",
    search: "Buscar provedores",
    noMatch: "Nenhum provedor encontrado.",
    keyNote: "A chave fica neste computador. O bot não a vê.",
    signIn: "Entrar: {name}",
    key: "Sua chave de API de {name}",
    openSignIn: "Abrir a página de entrada",
    signInHint: "Entre na página do provedor. Depois, volte aqui.",
    enterCode: "Acesse {host}. Digite este código:",
    copy: "Copiar",
    copied: "Copiado",
    copyFailed: "Selecione e copie",
    open: "Abrir {host}",
    notOffered: "Não disponível aqui: {ways}. Para estes, execute pots login em um terminal.",
    worksHere: "funciona daqui",
    pasteHint: "Entrou em outro aparelho? O provedor mostra um código, ou o navegador para em uma página que não carrega (o endereço começa com http://localhost). Cole esse código ou o endereço completo dessa página.",
    pastePlaceholder: "O código, ou o endereço completo da página",
    continue: "Continuar",
    empty: "Não pode ficar vazio.",
    waiting: "Aguardando…",
    looking: "Procurando…",
    modelNote: "O Pots testa primeiro o modelo que você escolher.",
    findModels: "Encontrar os modelos",
    addAndTry: "Adicionar e testar",
    giveModelId: "Digite o ID do modelo.",
    thinkingWith: "Ele pensa com {model}",
    bring: "Dar vida a ele",
    waking: "Iniciando {name}…",
    making: "O Pots cria a pasta dele e o inicia. Na primeira vez, isto pode levar um minuto.",
    done: "Tudo pronto! Você já pode fechar esta janela.",
    ended: "Esta configuração terminou",
    endedText: "Para uma nova, execute pots init --browser de novo.",
    noScript: "Esta página precisa de JavaScript. Ou execute pots init em um terminal.",
    forward: (port, user) => `Em outro computador? Primeiro encaminhe a porta: ssh -L ${port}:127.0.0.1:${port} ${user}@<este computador>. Depois, abra o endereço lá.`,
  },
};

export const WORDS: Record<Language, Words> = { en, zh, pt };

/** The words in the language of this computer. */
export const words = (): Words => WORDS[language()];
