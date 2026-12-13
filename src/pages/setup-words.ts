import type { Language } from "../core/language.ts";

// The words of the setup page, in the languages Pots speaks, written to ASD-STE100 as the command line's words are
// (src/cli/words.ts). The page server renders them into the page with its facts, so the page never shows a word's key.
// A {field} is filled in on the page: {user}, {bots}, {name}, {host}, {ways}, {model}, {url}, {error}. The names of the
// main subscriptions are here too: the AI list of the page names them in its language.

export interface SetupWords {
  readonly title: string;
  readonly setUp: string;
  readonly go: string;
  readonly lead: string;
  readonly yourSubscription: string;
  readonly ready: string;
  readonly more: string;
  readonly back: string;
  readonly cancel: string;
  readonly tryAgain: string;
  readonly search: string;
  readonly noMatch: string;
  readonly keyNote: string;
  readonly signIn: string;
  readonly key: string;
  readonly openSignIn: string;
  readonly signInHint: string;
  readonly enterCode: string;
  readonly copy: string;
  readonly copied: string;
  readonly copyFailed: string;
  readonly open: string;
  readonly notOffered: string;
  readonly worksHere: string;
  readonly pasteHint: string;
  readonly pastePlaceholder: string;
  readonly continue: string;
  readonly empty: string;
  readonly waiting: string;
  readonly looking: string;
  readonly modelNote: string;
  readonly findModels: string;
  readonly addAndTry: string;
  readonly giveModelId: string;
  readonly thinkingWith: string;
  readonly bring: string;
  readonly waking: string;
  readonly making: string;
  readonly done: string;
  readonly ended: string;
  readonly endedText: string;
  readonly noScript: string;
  readonly permission: string;
  readonly otherBots: string;
  readonly whichAI: string;
  readonly moreAbout: string;
  readonly whatName: string;
  readonly stepName: string;
  readonly whichOne: string;
  readonly whichProvider: string;
  readonly apiKey: string;
  readonly apiKeyAbout: string;
  readonly local: string;
  readonly localAbout: string;
  readonly whichServer: string;
  readonly baseUrl: string;
  readonly serverKey: string;
  readonly modelId: string;
  readonly noModelList: string;
  readonly keyRefused: string;
  readonly contextWindow: string;
  readonly whichModel: string;
  readonly recommended: string;
  readonly noModel: string;
  readonly nothingForLogin: string;
  readonly signInDone: string;
  readonly signInFailed: string;
  readonly cancelled: string;
  readonly trying: string;
  readonly emptyKey: string;
  readonly chatgpt: string;
  readonly chatgptImages: string;
  readonly claude: string;
  readonly googleAI: string;
  readonly otherChatGPT: string;
  readonly otherChatGPTNoImages: string;
}

const en: SetupWords = {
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
  endedText: "For a new one, run pots init again.",
  noScript: "This page needs JavaScript. Or run pots init in a terminal.",
  permission: "Pots uses the account that you are logged in with ({user}). It gets full control of this computer. It runs commands, installs software and uses the screen, mouse and keyboard. It does not ask you first. A computer or VM of its own is best. Continue?",
  otherBots: "You already have a bot ({bots}). This makes one more.",
  whichAI: "Which AI do you pay for?",
  moreAbout: "GitHub Copilot, Grok, Kimi and more",
  whatName: "What is its name?",
  stepName: "Give it a name",
  whichOne: "Which one?",
  whichProvider: "Which provider?",
  apiKey: "An API key",
  apiKeyAbout: "From any provider that Pots supports. Also for decision models, such as Jev",
  local: "A local or OpenAI-compatible server",
  localAbout: "Ollama, LM Studio, llama.cpp, vLLM, a proxy. Your data stays on your computers",
  whichServer: "Which server?",
  baseUrl: "Its OpenAI-compatible base URL",
  serverKey: "API key (keep \"none\" if it needs no key)",
  modelId: "Which model?",
  noModelList: "There is no model list at {url}. Type the model ID",
  keyRefused: "The server at {url} does not accept this key.",
  contextWindow: "Its context window in tokens (Pots needs 32768 or more)",
  whichModel: "Which model should it think with? A strong model that uses tools well is best.",
  recommended: "recommended",
  noModel: "No model works with this login.",
  nothingForLogin: "Signed in, but this login has no model or decision model that Pots can use.",
  signInDone: "Signed in.",
  signInFailed: "The sign-in did not work: {error}",
  cancelled: "Cancelled.",
  trying: "Trying {model}…",
  emptyKey: "It cannot be empty. Paste it, or press Ctrl+C to go back.",
  chatgpt: "ChatGPT Plus or Pro",
  chatgptImages: "Pots can also make images with it",
  claude: "Claude Pro or Max",
  googleAI: "Google AI Pro or Ultra (Gemini, through Antigravity)",
  otherChatGPT: "ChatGPT, another way to sign in",
  otherChatGPTNoImages: "Pots cannot make images with it",
};

const zh: SetupWords = {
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
  endedText: "要重新设置，请再运行 pots init。",
  noScript: "这个页面需要 JavaScript。也可以在终端里运行 pots init。",
  permission: "Pots 会用你现在登录的电脑账户（{user}），完全接管这台电脑。它会跑命令、装软件、用屏幕、鼠标和键盘，事先不问你。最好给它一台单独的电脑或虚拟机。继续吗？",
  otherBots: "你已经有 1 个 bot（{bots}）。这会再建一个。",
  whichAI: "用哪家的 AI？选你已经付费的那家就行",
  moreAbout: "GitHub Copilot、Grok、Kimi 等",
  whatName: "叫它什么？",
  stepName: "起个名字",
  whichOne: "选哪一个？",
  whichProvider: "哪一家？",
  apiKey: "API key",
  apiKeyAbout: "Pots 支持的任何一家。Jev 这类决策模型也在这里",
  local: "本地或兼容 OpenAI 的服务器",
  localAbout: "Ollama、LM Studio、llama.cpp、vLLM、代理服务。数据留在你自己的电脑上",
  whichServer: "哪种服务器？",
  baseUrl: "它的 OpenAI 兼容地址（base URL）",
  serverKey: "API key（不需要的话，保留 none）",
  modelId: "哪个模型？",
  noModelList: "{url} 没有模型列表。输入模型 ID",
  keyRefused: "{url} 的服务器不接受这个密钥。",
  contextWindow: "它的上下文长度，单位 token（Pots 要 32768 以上）",
  whichModel: "用哪个模型？选能力强、会用工具的最好。",
  recommended: "推荐",
  noModel: "这个登录没有能用的模型。",
  nothingForLogin: "已登录，但这个登录没有 Pots 能用的模型或决策模型。",
  signInDone: "已登录。",
  signInFailed: "登录没成功：{error}",
  cancelled: "已取消。",
  trying: "正在试 {model}…",
  emptyKey: "不能为空。粘贴进来，或按 Ctrl+C 返回。",
  chatgpt: "ChatGPT Plus / Pro",
  chatgptImages: "用它，Pots 还能生成图片",
  claude: "Claude Pro / Max",
  googleAI: "Google AI Pro / Ultra（Gemini，通过 Antigravity）",
  otherChatGPT: "ChatGPT（另一种登录方式）",
  otherChatGPTNoImages: "用它，Pots 不能生成图片",
};

const pt: SetupWords = {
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
  endedText: "Para uma nova, execute pots init de novo.",
  noScript: "Esta página precisa de JavaScript. Ou execute pots init em um terminal.",
  permission: "O Pots usa a conta com que você entrou neste computador ({user}). Ele recebe controle total deste computador. Ele executa comandos, instala programas e usa a tela, o mouse e o teclado. Ele não pergunta antes. O melhor é um computador ou uma VM só para ele. Continuar?",
  otherBots: "Você já tem um bot ({bots}). Isto cria mais um.",
  whichAI: "Qual IA você assina?",
  moreAbout: "GitHub Copilot, Grok, Kimi e outras",
  whatName: "Qual é o nome do seu bot?",
  stepName: "Dê um nome",
  whichOne: "Qual delas?",
  whichProvider: "Qual provedor?",
  apiKey: "Uma chave de API",
  apiKeyAbout: "De qualquer provedor que o Pots aceita. Também para modelos de decisão, como o Jev",
  local: "Um servidor local ou compatível com a OpenAI",
  localAbout: "Ollama, LM Studio, llama.cpp, vLLM, um proxy. Seus dados ficam nos seus computadores",
  whichServer: "Qual servidor?",
  baseUrl: "A URL base compatível com a OpenAI",
  serverKey: "Chave de API (deixe \"none\" se ele não precisa de chave)",
  modelId: "Qual modelo?",
  noModelList: "Não há lista de modelos em {url}. Digite o ID do modelo",
  keyRefused: "O servidor em {url} não aceita esta chave.",
  contextWindow: "A janela de contexto, em tokens (o Pots precisa de 32768 ou mais)",
  whichModel: "Com qual modelo ele vai pensar? O melhor é um modelo forte que usa bem as ferramentas.",
  recommended: "recomendado",
  noModel: "Nenhum modelo funciona com esta conta.",
  nothingForLogin: "Conectado, mas esta conta não tem modelo nem modelo de decisão que o Pots possa usar.",
  signInDone: "Conectado.",
  signInFailed: "Não foi possível entrar: {error}",
  cancelled: "Cancelado.",
  trying: "Testando {model}…",
  emptyKey: "Não pode ficar vazio. Cole aqui ou aperte Ctrl+C para voltar.",
  chatgpt: "ChatGPT Plus ou Pro",
  chatgptImages: "Com ela, o Pots também cria imagens",
  claude: "Claude Pro ou Max",
  googleAI: "Google AI Pro ou Ultra (Gemini, pelo Antigravity)",
  otherChatGPT: "ChatGPT, outra forma de entrar",
  otherChatGPTNoImages: "Com ela, o Pots não cria imagens",
};

export const SETUP_WORDS: Record<Language, SetupWords> = { en, zh, pt };

/** The words of the chat page, the bot's terminal DM in a browser. {bot}: the bot's name. */
export interface ChatWords {
  readonly title: string;
  readonly start: string;
  readonly ended: string;
  readonly endedText: string;
  readonly noScript: string;
}

export const CHAT_WORDS: Record<Language, ChatWords> = {
  en: {
    title: "Chat with {bot}",
    start: "Start",
    ended: "This chat link has ended",
    endedText: "For a new one, run pots chat --browser, or pots chat --link for another device. The chat stays the same.",
    noScript: "This page needs JavaScript. Or run pots chat in a terminal.",
  },
  zh: {
    title: "和 {bot} 聊天",
    start: "开始",
    ended: "这个聊天链接已失效",
    endedText: "要新的链接，运行 pots chat --browser；在别的设备上用，运行 pots chat --link。聊天记录不变。",
    noScript: "这个页面需要 JavaScript。也可以在终端里运行 pots chat。",
  },
  pt: {
    title: "Conversar com {bot}",
    start: "Começar",
    ended: "Este link de conversa terminou",
    endedText: "Para um novo, execute pots chat --browser, ou pots chat --link para outro dispositivo. A conversa continua a mesma.",
    noScript: "Esta página precisa de JavaScript. Ou execute pots chat em um terminal.",
  },
};
