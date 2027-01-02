<div align="center">

[English](README.md) · **简体中文** · [Português (Brasil)](README.pt-BR.md)

<img src="docs/media/logo.png" width="112" alt="Pots logo">

# pi-durable-bot (Pots)

**开源版 Grok Bot，不用装 app。**

完整的个人 AI 助理，就在你已经在用的聊天软件里，<br>
用你已经在付的 AI 订阅。

[演示](#see-it-work) · [对比](#open-and-yours) · [聊天软件](#channels) · [快速开始](#quick-start) · [它怎么决定要不要行动](#how-it-decides-to-act) · [工作原理](#how-it-works)

[![在 GitHub 上给 pi-durable-bot 点 star](https://img.shields.io/github/stars/Crokily/pi-durable-bot?style=social&label=Star)](https://github.com/Crokily/pi-durable-bot/stargazers)
[![npm](https://img.shields.io/npm/v/pi-durable-bot?style=flat-square&color=1F7A70)](https://www.npmjs.com/package/pi-durable-bot)
[![支持 macOS、Linux、Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-1F7A70?style=flat-square)](#quick-start)
[![MIT 许可证](https://img.shields.io/badge/license-MIT-1F7A70?style=flat-square)](LICENSE)
[![基于 pi-durable](https://img.shields.io/badge/built%20on-pi--durable-1F7A70?style=flat-square)](https://github.com/earendil-works/pi)
[![加入 Pots 的 Discord](https://img.shields.io/badge/Discord-join-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/xuEDHaRts3)
[![Node 24+](https://img.shields.io/badge/node-24%2B-1F7A70?style=flat-square)](https://nodejs.org)

⭐ 觉得 Pots 有用的话，点个 star，能帮更多人找到它。

</div>

> [!TIP]
> **想让 Claude Code、Codex 或 Cursor 帮你装？** 先让它读 [docs/for-agents.md](https://github.com/Crokily/pi-durable-bot/blob/main/docs/for-agents.md)。agent 会装好 Pots、建好 bot，你用 `pots login` 登录，bot 自己去连你的聊天软件。

<p align="center" id="see-it-work">
  <a href="https://x.com/PotsSh/status/2128748658393039247"><img src="docs/media/pots-film-loop.webp" width="900" alt="在 Telegram 上，有人给自己的 Pots bot Juno 发消息：鼠标刚坏了，帮我找个今晚就能买到的。Juno 在他的电脑上查了两家店，找到 10 分钟路程外一家有货的，$148，原价 $270。他回：我去买，能帮我在电脑上装好吗？Juno 装好鼠标软件，告诉他到家就能用。"></a>
</p>
<p align="center"><sub>Pots 作者 <a href="https://x.com/Crokily_">Colin</a> 的真实聊天，换成虚构的名字重新画的。<a href="https://x.com/PotsSh/status/2128748658393039247">看 42 秒完整短片（有声）</a></sub></p>

## 把事交给它

它会帮你做事，操作你的电脑，帮你做各种以前离不开你的操作，只在不得不需要你的时候来麻烦你。用手机跟它说一声就行。已经有 30+ 家公司在用它。

## 你已经在用的聊天软件

就在你 chat 里，不需要装新的 app，0 上手成本。Slack、Discord、Telegram、飞书/Lark 和微信都能用，Microsoft Teams、WhatsApp 和 iMessage 是预览版；下一个是 QQ。它还有一个自己的邮箱地址，也能参加 Google Meet 会议。[各软件能做什么](#channels)。

<p align="center"><img src="docs/media/chat-apps.webp" width="900" alt="告诉它用哪个软件，它自己去那里装好：Slack、Discord、Telegram、飞书/Lark、微信、Teams（预览）和 WhatsApp（预览）。一个 bot 可以同时在几个软件里，所有软件共用一份记忆。"></p>

## 你已经在付的 AI 订阅

用你的订阅，想用什么模型用什么模型，没有单独的额度限制。也可以用 API key，或者本地模型。[选模型](#choose-the-models)。

<p align="center"><img src="docs/media/your-ai.webp" width="900" alt="已经在付 ChatGPT 或 Claude？它就用这个跑。你的订阅：ChatGPT、Claude、Google AI Pro、GitHub Copilot、Grok、Kimi 等。或者 40 多家服务商的 API key，或任何 OpenAI 兼容的接口。或者你自己机器上的本地模型：Ollama、LM Studio、llama.cpp。用 pots login 登录一次，或者在手机上打开它发来的链接登录。"></p>

## 需要你的时候，它发你一个链接

碰到只有你能做的步骤，比如发到你手机上的验证码，或者人机验证，它会发你一个链接。打开就是它的远程桌面页，你直接在它的屏幕上操作。做完这一步，点「完成」，剩下的它接着做。密码和 API key 走单独的一次性密码页，不会出现在聊天里。

<p align="center">
  <a href="https://x.com/PotsSh/status/2128748938891309559"><img src="docs/media/screen-link-loop.webp" width="900" alt="手机上的真实录屏：Acme 要一个 6 位验证码，bot 发来一个链接。手机打开链接，看到 bot 的屏幕停在 Acme 的两步验证页。在手机上输入验证码，Acme 登录成功，点 Done 交还给 bot，bot 发来上个月的发票。"></a>
  <br><sub>Pots 0.9 在一个演示网站上的真实录屏。</sub>
</p>

## 群聊里的同事

它不是机械的聊天机器人，它能像真实同事一样在群里，会倾听并只在合适的时候发言，聪明，只做该做的事。设了 [judge](#how-it-decides-to-act) 的话，群里聊得再热闹，也几乎不占你的额度。在 Slack、Discord 和飞书/Lark 上，bot 之间也能互相听到。

<p align="center"><img src="docs/media/group-chats.webp" width="900" alt="一个 Slack 频道里有两个人和两个 bot：管开发的 Rex 和管市场的 Ivy。Maya 说手机上注册坏了：Rex 被唤醒，修好并部署。Leo 问午饭吃什么：谁也没被唤醒。Leo 要一篇更新日志的帖子：Ivy 被唤醒，写好草稿，等人点头。旁边写着：一个又小又快的模型读每条消息，只唤醒该管这件事的 bot；我们的一个 bot 一周里收到 58 条消息，有 54 条没有唤醒它。"></p>

## 比云端的个人助理更主动、更有用

你就像聘用了一个助理，它会主动了解你关心什么，并为你去做。它就在你的电脑上，比云端的更直接，最懂你想要什么；也因为在本地，它能直接帮到你，而不是只简单地帮你整理消息。它能主动把你昨天打完的游戏剪出精彩时刻，能在你休息的时候，主动为你当前的痛点准备好一个解决方案。本地的主动性，比云端更有用。

## 完善的基础架构

良好的异常处理：崩溃了，它从停下的地方接着做；断网、服务商出故障、额度用完，它会等，等能用了自己接着干，还会告诉在等它的人为什么停了。长任务交给后台的子 agent，所以它随时有空回你。所有聊天软件共用一份记忆。碰到要付钱的步骤，它会等你点头。

<p align="center"><img src="docs/media/keeps-going.webp" width="900" alt="左：bot 说：我卡住了，我的模型额度用完了，大约 15:00（GMT+11）我会自己接着做。15:00 之后它发出了周报。右：到了一笔 $5.00 的 API 充值、用尾号 4242 的 Visa 卡这一步，bot 问：可以付吗？对方说：ok, go。付款在点头之后才完成。"></p>

锁着屏的 Windows 电脑，它也能用。在 Mac 上，[经你同意](docs/computer.md)，它也能用你的登录密码解锁。

<p align="center"><img src="docs/media/windows.webp" width="900" alt="有 Windows 电脑？锁上屏出门就行。1：它用你的 PIN 解锁。2：它干活，这里是装一个应用。3：它再锁上。Windows 只在设置时要一次管理员权限，手机上看它屏幕的页面在 Windows 上也能用。"></p>

<a id="open-and-yours"></a>

## 开源，归你自己

Grok Bot、OpenAI dots、Claude Duet、Claude Tag 和 Meta Muse 都是闭源产品。它们跑在别人的电脑上，用别人的模型，待在别人选定的软件里。pi-durable-bot 用 MIT 许可证，你把它放在哪，它就在哪跑。

| | pi-durable-bot | Grok Bot（SpaceXSI） | dots（OpenAI） | Claude Duet（Anthropic） | Claude Tag（Anthropic） | Muse（Meta） |
|---|---|---|---|---|---|---|
| **源代码** | 开源，MIT | 闭源 | 闭源 | 闭源 | 闭源 | 闭源 |
| **在哪运行** | 你的服务器、你的虚拟机、你办公室里的电脑 | SpaceXSI 的云；你允许时也用你的电脑 | OpenAI 的云；可选用你的电脑 | Anthropic 的云；Mac app 能用你允许的 app | Anthropic 的云；可选自托管 runner，服务本身仍在云上 | Meta 的云；Mac app 能用你允许的内容 |
| **模型** | 任意：订阅登录、40 多家服务商，或本地模型 | SpaceXSI 按任务选，不能自己选 | OpenAI 的 | Claude | Claude | Meta 的 |
| **在哪跟它说话** | Slack、Discord、Telegram、飞书和 Lark、个人微信、邮件（它自己的地址）、Microsoft Teams、WhatsApp、iMessage 和 Google Meet 会议（预览）；下一个是 QQ（[聊天软件](#channels)） | 桌面和手机 app、Apple Watch、X、iMessage、Slack；团队 bot 还有 Teams；部分套餐有会议 | ChatGPT、Slack、邮件；短信测试中 | 自己的 app（iOS、Android、Mac）和网页 | Slack | Muse app、WhatsApp、Instagram、Messenger、Facebook |
| **你的数据** | 留在你的机器上，在每个 bot 的文件夹里 | 发给 SpaceXSI | 发给 OpenAI | 发给 Anthropic | 发给 Anthropic | 发给 Meta |
| **定制** | 想做什么都行。改代码、加工具、接你自己的系统 | 厂商允许的范围内 | 厂商允许的范围内 | 厂商允许的范围内 | 厂商允许的范围内 | 厂商允许的范围内 |

<sub>其他产品的情况按各厂商自己的公开页面，2026 年 12 月 14 日核对（Grok Bot：12 月 28 日），之后可能有变化。你的数据：agent 和 judge 都用本地模型时，模型请求不会离开你的机器；用云端模型时，请求会发给你选的服务商。Pots 每天给 pots.sh 发一次版本号，不发别的（[每日计数](#daily-count)）。Grok Bot 是 SpaceXSI（原 xAI）的产品，dots 是 OpenAI 的，Claude Duet 和 Claude Tag 是 Anthropic 的，Muse 是 Meta 的。pi-durable-bot 与它们都没有关联。</sub>

**任何模型。** 用你已经在付的订阅登录一次，或者用 [pi](https://github.com/earendil-works/pi) 支持的 40 多家服务商里任意一家的 API key，或者指向任何 OpenAI 兼容的接口（vLLM、SGLang、代理），或者用 Ollama、LM Studio、llama.cpp 跑本地模型。bot 用的是 pi 自己的模型层，pi 能用的模型，bot 都能用。agent 和 judge 都用本地模型的话，模型请求不会离开你的机器。你不会被绑在一家模型厂商上。

**任何渠道。** 核心只认五个简单的词：channel、place、thread、message、person。平台的细节都留在各平台自己的 adapter 里。Slack、Discord、Telegram、飞书和 Lark、个人微信和邮件现在都能用，Microsoft Teams、WhatsApp 和 iMessage 是预览版；加一个新平台，就是多写一个 adapter，不用重写。一个 bot 可以在很多渠道里，在哪都是同一个它。[各软件能做什么](docs/channels.md)（英文）。

**你的业务。** 给它你自己的工具、数据和工作流程。一台机器上可以跑好几个 bot，每个都有自己的名字、人设、职责和记忆。bot 甚至能改自己的定义，或者新建一个 bot。

<a id="not-a-bot-a-coworker"></a>

## 和普通聊天机器人比

大多数 AI bot 就是套了个聊天气泡的命令行：你 @ 它，它回答，然后忘掉。pi-durable-bot 的工作方式不一样。

| | 普通聊天机器人 | pi-durable-bot |
|---|---|---|
| **能看到什么** | 提到它的那条消息 | 它被拉进的地方里的消息、编辑和表情回应，还有它盯着的收件箱和网页 |
| **什么时候行动** | 你 @ 它的时候 | 它觉得该动的时候。你 @ 它，它也会回 |
| **记得什么** | 也许记得这个 thread | 横跨所有渠道的一份长期记忆，存在磁盘上 |
| **怎么干活** | 调用别人接好的工具 | 在自己的电脑上自己写代码、自己跑 |
| **之后** | 没有之后 | 给自己设提醒，到时候回来 |
| **崩溃之后** | 从头来，或者发两遍 | 从停下的地方接着做。bot 的消息绝不会发两次。聊天软件说不清消息有没有发出去时，由 bot 决定要不要再说一次（[原因](docs/status.md)，英文） |

## 它能做什么

### 📥 自己的收件箱

它被拉进的每个地方，每条消息都进同一个收件箱：没提到它的频道消息、编辑、删除、表情回应、有人加入，还有它自己发的消息。这些全都存在本地的 SQLite 日志里，需要上下文时它就用 SQL 去查。对话再长，也不会丢掉任何东西。

### 🧠 自己的判断

它有三种被唤醒的方式，和人注意到工作的方式一样：

| | 就像一个同事…… | 怎么做到 |
|---|---|---|
| **有人找它** | 收到消息，或者被 @ | 提到它或私信它，会立刻唤醒它 |
| **它注意到** | 听到跟自己工作有关的事 | 没提到它的消息也都会送到它这里，由它自己判断跟自己的工作有没有关系。你也可以设一个 judge，先读这些消息，问两个问题：*跟我有关吗？* *需要我回复或做点什么吗？* judge 能看到 bot 自己的职责清单。judge 是一个很快的分类器，比如 TypeSafe 的 Jev，也可以是本地模型，或者 bot 自己的模型 |
| **它四处看看** | 时不时主动看一看，答应的事会做到 | 每天几次，它自己的一个助手会带着它的记忆、消息日志和工具，去找你会想知道、或者想让它办的事，找到了才告诉 bot。bot 也会给自己设定时唤醒和 routine："每周一看看 Acme 的定价"、"下午 5 点跟进一下" |

被唤醒不等于要说话。每次醒来，agent 都会读日志，再决定要不要说、在哪说、什么时候说。大多数时候，对的做法是不出声。

### 💻 自己的电脑

它有一台真正的机器：shell、文件、网络，还有一块屏幕，它像人一样用鼠标和键盘操作上面的浏览器和应用。它不等插件。需要什么脚本，它就自己写、自己跑、自己修，有用的就留下来。查资料、做表格、写报告、盯一个网页、填表单，还有写代码，都在这里面。

这就是 **code mode**：agent 只拿到几个通用工具（`read`、`write`、`edit`、`bash`、`grep`、`find`、`screen`）和三个渠道动作（`send`、`react`、`call`），其余的它自己搭。还有一个工具 `task`，用来把活交给它的助手（见下）。用 `codemode`（pi 的 code mode），它会写一段 JavaScript 脚本，在沙箱里调用这些工具和 [MCP 服务器](docs/computer.md#mcp-servers)的工具；只有脚本返回的结果会回到它这里。

详见 [docs/computer.md](docs/computer.md)（英文）：`grep` 和 `find`、屏幕和谁在用它、密钥打码、Windows 的管理员命令、Windows 和 macOS 的锁屏，以及 Linux 上每条命令各自的 systemd scope。

### 👥 自己的助手

长一点的活不会耽误它说话。用 `task` 工具，bot 会启动**子 agent**（children）：在后台干活的 agent，有 `read`、`write`、`edit`、`bash`、`grep`、`find`、`screen`、`codemode` 和 `task`，没有渠道动作，按 bot 给它写的任务说明干活。bot 先回复对方，把活交给子 agent，然后空出来接下一条消息。它自己在跑一条很长的命令时，人发来的消息也能送到它那里：10 秒后，命令转到后台继续跑，跑完了 bot 会知道。

它像一个 [pi](https://github.com/earendil-works/pi) 会话那样工作：和 pi 从同样的地方读 `AGENTS.md`、加载 [Agent Skills](https://agentskills.io)，所以你给 pi 的 skill，bot 也能用。截图和照片会像在 pi 里一样，缩到适合模型的大小。

详见 [docs/helpers.md](docs/helpers.md)（英文）：子 agent 留下什么、汇报什么，子 agent 再开子 agent，`wait`，以及 bot 怎么给每个子 agent 选模型。

### 💬 自己的说话方式

它开口时，说话像个队友：在对的频道或 thread 里，用自己的话，附上文件。它可以在 thread 里回复、发一条新消息、私信某个人、加表情回应、编辑自己的消息，或者调用平台的任何其他 API。

### 🪟 自己的网页

有些东西放不进一条聊天消息。计划、报告或看板，bot 会写成网页，发一个链接。每个页面都有自己的版式和样式，根据谁来看、看完要做什么来设计。bot 会给每块信息挑最合适的形式（图表、日历、能排序和搜索的表格、计算器、地图），在电脑上用满宽度，在手机上排成一栏，发之前自己先看一遍。页面也能提问：大家可以在上面选择、评论、填写、批准或拒绝，每个回答都会立刻唤醒 bot。

- **聊天里的按钮和表单。** 在 Slack 和 Discord 上，bot 发平台自带的按钮、菜单和表单；在 Telegram 上是 inline 按钮；在 Teams 上是 Adaptive Cards；在飞书和 Lark 上是带按钮和表单的卡片。
- **密码页，用来传密钥。** bot 需要你的 API key 时，会发一个一次性链接，打开是 Pots 自己的页面。你在那里输入 key，它会存进 secrets 文件夹里的一个文件，不会进聊天、日志或 trace。
- **远程桌面页，用于只有你能做的步骤。** 登录、验证码或审批需要你时，bot 会发一个一次性链接。整个桌面都由你操作。在手机上，可以从 bot 标出的输入框开始，也可以在预览图上选一个位置。点「完成」就交还给它；bot 带着你的留言被唤醒，接着做。
- **模型登录页。** 模型登录过期了，或者你想加一个模型或 judge，bot 会发一个一次性链接。
- **不需要公网地址。** 第一个链接会启动一个 Cloudflare Quick Tunnel，所以家里路由器后面的笔记本也能用这些页面。

详见 [docs/pages.md](docs/pages.md)（英文）：在手机上用远程桌面页、登录页，以及给链接配一个固定地址。

### ⏰ 自己的日程

它说会回来，就会回来。定时唤醒（`pots wake`）在它选的时间唤醒它一次。**routine**（`pots routine`）会重复：比如每 30 分钟一次，或者按 cron 表达式、用电脑所在的时区。两者都和其他东西存在同一个数据库里，所以重启后还在。它也可以在自己的机器上加普通的 cron 任务。

详见 [docs/schedule.md](docs/schedule.md)（英文）：`pots routine` 命令、失败的运行，以及 `look` 和 `look-whole`，每个 bot 第一次启动时就有的两个 routine。

### 📓 自己的记忆

每个 bot 只有一段长对话，横跨所有渠道。**它的记忆就是消息日志**：它所在的地方的消息，它说过、做过、看过的一切，都在你磁盘上的一个文件里。接着做以前的事之前，或者要说谁想要什么之前，它先去那里读原话。日志旁边，它用普通的 markdown 文件当索引：这里的事怎么做、东西在哪里、谁是谁，放在它文件夹的 `memory/` 里。同一台电脑上的 bot 还共用一个这样的文件夹，`~/.pots/memory/`。“记住这个”、“忘掉那个”，跟它说就行；忘掉就是从这些文件里拿掉，那条消息还在日志里，和它还在你的聊天软件里一样。

上下文快满时，bot 自己决定什么时候**翻页**：开一个新的上下文，带上没办完的事的单子，一件一行，写明在哪里聊的；要做哪件，就去日志里读哪件。完整的消息日志留在磁盘上，什么都不会丢。它的 `AGENTS.md`、职责和这张单子都是它自己编辑的普通文件。

详见 [docs/memory.md](docs/memory.md)（英文）：每个文件里有什么、翻页，以及每天的整理（tidy）。

### 🛟 持久化设计

基于 [pi-durable](https://github.com/earendil-works/pi)，每一步都记进 journal。任务做到一半把进程杀掉，重启后它接着做。每个收到的事件都先写到磁盘，再确认收到。bot 发的每条消息都带一个 send ID，最多发出一次：崩溃后不知道消息有没有发出去时，平台允许查的（Slack、邮件），Pots 先查；查不到结果的，由 bot 决定（见 [Status](docs/status.md)，英文）。发到同一个地方的消息，按 bot 发出的顺序送达，前一条发好了或发送失败了才发下一条，所以分成几条的回复读起来顺序是对的；发到其他地方的消息不用等。直接发给一个人、而不是发到一个地方的消息，单独排队：在 Telegram 上，发给一个人的消息（`telegram:@123`）和发到他私聊的消息（`telegram:#123`）到达的先后不一定。

### 模型没回应的时候

断网了，服务商慢或出故障，或者额度用完了。这次运行只短时间重试：大约 8.5 分钟内试 9 次；额度用完就马上停。停下后，Pots 告诉在等的人为什么停了、什么时候自己接着干、想更快可以做什么，然后用一个极小的请求检查模型：服务商给了恢复时间就到点检查，没给就每 5 分钟一次，最多 6 小时。模型一回应，bot 就从停下的地方接着干。这期间来的消息不会丢。在 `bot.json` 的 `"fallback"` 里写上别的模型，额度用完时 bot 就换下一个接着干，不停下来，之后再换回去。停下的子 agent 标成失败、让出名额，由 bot 决定要不要让它接着做。

详见 [docs/when-the-model-cannot-answer.md](docs/when-the-model-cannot-answer.md)（英文）：运行什么时候停下、停下后为什么还要检查模型、这个检查有多小、大家会看到什么，以及 Pots 替 bot 发的那几句话，也可以换成它的用户的语言。

<a id="channels"></a>

## 聊天软件

一个 bot 可以同时在几个聊天软件里，共用一份记忆。告诉它加入哪个软件，它会自己去那里装好，只在它做不了的事情上找你。

**团队用，最适合 Slack、Discord，以及飞书和 Lark。** 在这些软件里，bot 能读到群里的每条消息，团队里谁都能跟它说话，bot 之间也能互相听到，所以几个 bot 可以在一个群里一起干活。Telegram 也能用在群里，但它的 bot 之间要打开 Telegram 的 Bot-to-Bot Communication Mode 才能互相听到。个人微信是一个人对一个 bot。WhatsApp 是一个商家号码，每个人各自跟它聊。iMessage 要经过一家叫 Photon 的公司，你指定的人各自跟它私聊；如果 bot 就在一台 Mac 上，也可以直接用那台 Mac 的“信息”，还能进群。

**邮件。** bot 有自己的邮箱地址，就像新来的同事：可以用 AgentMail 免费的，也可以用你自己域名的。把邮件转给它去办，或者跟别人约时间时抄送它，它会回复所有人。只有你允许的人发来的信，才会叫醒它。

**Google Meet**（预览）。把会议链接发给 bot，它就来参加：它能听到谁说了什么，看到会议画面，能说话、打字、发表情回应，也能共享画面做演示。[Meetings](docs/meetings.md)（英文）。

bot 也能在它那台电脑上跟你聊：在终端里（`pots chat`），或者在浏览器里（`pots chat --browser`，别的设备用 `--link`）。下一个是 QQ。想要别的软件？[提个 issue](https://github.com/Crokily/pi-durable-bot/issues/new)。每个软件就是 [`src/channels/`](src/channels) 里的一个 adapter，核心不变。

所有软件放在一起对比，每个软件做不了什么、怎么接入：[docs/channels.md](docs/channels.md)（英文）。

<a id="quick-start"></a>

## 快速开始

> [!IMPORTANT]
> bot 对它所在的电脑有完全的控制权，没有审批这一步。请给它一台单独的电脑或虚拟机。

在 macOS 或 Linux 上，打开终端，运行：

```sh
curl -fsSL https://pots.sh/install.sh | sh
```

在 Windows 上，打开 PowerShell，运行：

```powershell
irm https://pots.sh/install.ps1 | iex
```

没有 Node.js 24 或更新版本时，脚本会装一个 Node.js 24，只给 Pots 用，你自己的 Node.js 不受影响；在 Windows 上，它还会装 Git for Windows。然后它启动 `pots init`，在浏览器里打开设置页；在服务器上，它给出一个带二维码的链接，用手机打开。想先看看脚本：[install.sh](scripts/install.sh)、[install.ps1](scripts/install.ps1)。以后要更新 Pots，运行 `pots update`。Pots 每天告诉 pots.sh 一次它在跑哪个版本（[每日计数](#daily-count)）。

有问题、卡住了？来 [Discord](https://discord.gg/xuEDHaRts3) 问，里面也有一个 Pots bot 在答。

已经有 Node.js 24 或更新版本？用 `npm install -g pi-durable-bot`，再运行 `pots init`，效果一样（Windows 上还要有 [Git for Windows](https://git-scm.com/download/win)；如果你的用户文件夹名不全是英文字母，比如 `张三`，请先把 Node.js 更新到同一大版本的最新版）。

`pots init` 先把网关（gateway）作为后台服务启动（之后会自己启动：在 macOS 和 Windows 上是登录电脑时，在 Linux 上是开机时；如果 Linux 不让 Pots 打开这一项，你退出登录后 Pots 就会停，`pots init` 会给出让它一直运行的那条命令），再在浏览器里打开设置页。在没有桌面的电脑上，比如通过 SSH 连的服务器，它会问你在哪里设置：给手机或别的设备的链接（走这台电脑的公网地址或 Quick Tunnel，带二维码）、局域网里的链接（电脑在局域网里有私有地址时），或者就在这个终端里。`pots init --link` 直接给出链接；`pots init --terminal` 在终端里设置。设置页先请你确认 bot 可以完全控制这台电脑，然后问两件事，用你选的语言（中文、英文或巴西葡萄牙语）：

1. **它用什么 AI。** 用你已经付费的订阅登录：ChatGPT、Claude、Google AI Pro 或 Ultra（Gemini，通过 Antigravity）、GitHub Copilot、Grok、Kimi 等。也可以用 API key，或本地模型（Ollama、LM Studio、llama.cpp）。这台电脑上已经登录的 AI 排在最前面。
2. **它叫什么。**

然后 bot 就跑起来了，设置页变成你和它的聊天。你的 bot 在这里带你做完剩下的 2 步设置。第 1 步，屏幕：它检查能不能用这台电脑的屏幕，需要什么权限就一步步带你打开，比如 Mac 上的「屏幕录制」和「辅助功能」。在 Windows 上，Windows 会问一次是否允许 Pots 做更改：选「是」，以后 bot 运行管理员命令就不用每次弹提示，就像 Linux 上免密码的 sudo。在没有桌面的服务器上，它不用屏幕也能干活，要装屏幕之前会先问你。第 2 步，聊天软件：告诉它用哪个，它自己装好，用电脑上已有的东西登录，比如它浏览器里你登着的账号和你的密码管理器。为了你的群，它还会配一个决策模型，比如 Jev：群里每条消息它都看，但只在跟它的工作有关时才被唤醒。浏览器里的点击它自己做，比如「允许」和管理员审批它的应用：你选了这个软件，就是同意了。只有它做不了的事才找你，比如发到你手机上的验证码；你在聊天里的表单中填的密钥直接写进电脑上的文件，不进聊天记录。页面随时可以关；用 `pots chat --browser`、`pots chat --link`（给别的设备）或终端里的 `pots chat` 回来。设置做完，它会问你希望它帮你做些什么。

它在自己所在的地方干活，就像新同事被拉进对应的频道。在 Slack 上，它还能自己加入公开频道、自己建频道；私有频道要有人邀请。

想再加一个 bot，让已有的 bot 帮你建一个，或者运行 `pots bot new <名字> --about "<它是干什么的>"`。新 bot 也会这样自己设置好；如果屏幕已经被另一个 bot 占着，它会提出给自己另装一块屏幕（[Add another bot](docs/for-agents.md#add-another-bot)，英文）。

| 命令 | 作用 |
|---|---|
| `pots init` | 在浏览器的设置页里设置第一个 bot，或者再加一个；`--link` 给出带二维码的链接，在别的设备上打开，`--terminal` 在这个终端里设置 |
| `pots login` | 登录模型和 judge，或者添加 API key、本地服务，可以一个接一个地加，本机所有 bot 共用；`--list` 列出能用的；`--link` 改为打印一个登录页链接，让人在任何设备上登录 |
| `pots mcp add \| remove \| list \| login \| logout` | 本机所有 bot 的 [MCP 服务器](docs/computer.md#mcp-servers)，以及登录它们 |
| `pots chat` | 在这个终端里跟 bot 聊；`--browser` 在这台电脑的浏览器里打开同一个聊天，`--link` 给出带二维码的链接，在别的设备上打开 |
| `pots status` | 网关、服务和每个 bot 的状态，以及可用的更新 |
| `pots service install \| uninstall \| restart \| logs` | 把网关作为后台服务：macOS 上用 launchd，Linux 上用 systemd（服务器上加 `--system`），Windows 上用任务计划程序。`install` 和 `restart` 会等新的网关跑起来，再报告它的版本和正在运行哪些 bot |
| `pots update [<version> \| next \| stable]` | 把 Pots 更新到 npm 上的最新版，或你指定的版本，并重启它的服务。`next` 换到实验版，`stable` 换回稳定版 |
| `pots start` | 改为在这个终端里运行网关 |
| `pots bot new \| list` | 新建 bot、列出 bot |
| `pots trace` | bot 做了什么：最近几次唤醒，或者某一次唤醒从事件到运行的全过程、它启动的子 agent 的运行、它发出的消息，以及每次模型请求有多少由服务商的 prompt cache 提供 |
| `pots admin <command>` | Windows：以管理员身份运行命令，不弹 Windows 的提示；`--check` 看能不能用，`--setup` 向 Windows 申请一次 |
| `pots children [--stop <id> \| --stop-all]` | bot 为较长的活启动的子 agent：每个的 thinking 等级、bot 给它选的模型、正在干活的那些在做什么；也可以停掉它们 |

升级：运行 `pots update`。它在旧版本旁边装新版本，新版本装完整之前，旧版本一直在。更新中途断了，就再运行一次。如果 `pots` 跑不起来，或者版本太旧、还没有这个命令，就再运行一次安装命令。两个稳定版之间有实验版：每个通过全部测试的改动出一版。`pots update next` 换到实验版，之后 `pots update` 装最新的实验版。`pots update stable` 换回稳定版，稳定版更旧也照样换回。有实验版以前的 Pots 会说 `next` 不是版本号：这时运行一次 `pots update`，后面跟一个实验版的版本号：在浏览器里打开 https://registry.npmjs.org/pi-durable-bot/next ，`version` 就是最新的那个。

Pots 每天向 npm 查一次最新版本，请求里只有包名。查到新版后，`pots status` 会显示。你私聊的第一个 bot 觉得新版对你有用，才会在聊天时顺带提一句。你同意后，它会升级 Pots，重启这台电脑上的所有 bot。你说「先不升」或没回，即使又出了新版，它也不再问。只有你升级之后，才会有下一次提醒，两次至少隔一周；在稳定版和实验版之间换过以后，可以马上再提醒。

<a id="daily-count"></a>
Pots 每天还会告诉 pots.sh（Pots 的网站）一次它在跑哪个版本，这样我们才知道每天有多少个 Pots 在跑、跑的是哪些版本。它发给 `https://pots.sh/count` 的内容只有 `{"version":"0.9.17"}`：不发名字，不发 ID，也不发聊天内容。pots.sh 只把这个版本当天（UTC）的计数加一，别的什么都不存。pots.sh 在 Cloudflare 上，和访问任何网站一样，Cloudflare 能看到你的 IP。pots.sh 不把 IP 存到任何地方，只在内存里留到当天（UTC）结束，让同一个地址不容易刷数。一个 Pots 一天只算一次，不管它有几个 bot、重启几次。谁都能在 https://pots.sh/count 看到这些数。想关掉，就让你的 bot 去关，或者在 `~/.pots/settings.json` 里写上 `"count": false`，或者先设好 `DO_NOT_TRACK=1`，再运行安装命令或任意一个 `pots` 命令，它会替你写上这个设置。从那以后，Pots 不再发计数。

卸载：运行 `pots service uninstall`；如果是用 npm 装的，再运行 `npm uninstall -g pi-durable-bot`。bot 会一直留在 `~/.pots/` 里，直到你删掉这个文件夹；安装命令装的 Node.js 也在那里。这个文件夹之外还会留下：安装命令加的 `PATH`（macOS 和 Linux 上在 shell 的配置文件里）、npm 的缓存，以及 Linux 上的 linger 设置（管理员用 `loginctl disable-linger <用户名>` 关掉）。`~/.pi/` 请留着：它是 pi 自己的文件夹，存着你的模型登录。

<a id="choose-the-models"></a>

### 选模型

`pots init` 会设置模型，`pots login` 可以登录其他模型或添加 key，一个接一个，本机所有 bot 共用。每个 bot 的 `bot.json` 写着它用的模型，想要的话再加一个 judge，随时可以改，几秒内生效。登录信息、API key 和本地接口都存在 pi 的文件里（`~/.pi/agent/`），所以如果你也用 [pi](https://github.com/earendil-works/pi) 命令行，它们是共用的。

bot 的子 agent 负责它较长的活，默认用 bot 自己的模型，除非 bot 按活的类型给某个子 agent 另选一个，选的时候参考 Pots 对已登录模型的说明。设置做完后，如果这台电脑登录了两家以上的 AI，或者装了 Claude Code、Codex 这类编程 agent 的命令行，它会问你哪类活想用哪个，以你的回答为准；这些模型也用 `pots login` 登录。

详见 [docs/models.md](docs/models.md)（英文）：`bot.json` 的字段和 judge、代理、OpenAI 兼容接口和本地接口、llama.cpp、pi 扩展提供的模型服务商、用 Google AI Pro 或 Ultra 订阅跑 Gemini，以及图片。

<a id="mcp-servers"></a>

### MCP 服务器

bot 通过 pi 自带的 MCP 支持使用 [MCP](https://modelcontextprotocol.io) 服务器。它们写在 pi 的文件里：`~/.pi/agent/mcp.json` 对本机所有 bot 和 [pi](https://github.com/earendil-works/pi) 命令行生效，bot 的 `workspace/` 里的 `.pi/mcp.json` 只对这个 bot 生效。

详见 [docs/computer.md](docs/computer.md#mcp-servers)（英文）：`pots mcp` 命令和登录。

<a id="plugins"></a>

## 插件

[pots.sh/plugins](https://pots.sh/plugins) 上有大家给 Pots 做的 app、技能和工具，代码都在作者自己的仓库里。在那里复制一个插件的那段话，发给你的 bot。它会先看代码，觉得有风险就先问你，然后装好。插件放上去之前我们没有检查，请只装你信得过的。

你也给 Pots 做了东西？[把它放上去](docs/plugins.md)。

<a id="how-it-decides-to-act"></a>

## 它怎么决定要不要行动

```mermaid
flowchart LR
  E[新事件] --> L[(消息日志)]
  E --> F{设了 wakeFrom 的话，<br/>在这个渠道的名单上吗？}
  F -- 否 --> X[只记下：<br/>谁、在哪、什么时候]
  F -- 是 --> M{提到它，或私信？}
  M -- 是 --> W[唤醒 agent]
  M -- 否 --> J{设了 judge 的话：<br/>跟我有关吗？<br/>需要回应或去做吗？}
  J -- 是 --> W
  J -- 否 --> Q[不出声，记下来]
  T[它自己的定时器] --> W
  W --> A{agent 读这次唤醒，<br/>自己决定}
  A --> S[说话、回表情或动手]
  A --> N[什么都不做]
```

- 提到它或私信它，会立刻唤醒它，同时带上那个地方还在等的消息。其他挨得很近的消息会合在一起：最后一条进来后它等 3 秒（最多 20 秒）再决定。
- 如果它已经在某个地方干活（自己干，或者带着子 agent），那里来的新消息会在它干活时交给它，它可以随时改方向。

详见 [docs/how-it-works.md](docs/how-it-works.md#how-it-decides-to-act)（英文）：谁能唤醒它（`wakeFrom`）、大家什么时候会看到它在输入，以及一次唤醒会给 bot 带来什么。

<a id="how-it-works"></a>

## 工作原理

```mermaid
flowchart LR
  subgraph Adapters[渠道 adapter]
    S[Slack]
    D[Discord]
    TG[Telegram]
    MT[Teams]
    FS[飞书 / Lark]
    WX[微信]
    WA[WhatsApp]
    IM[iMessage]
    EM[邮件]
    T[终端]
  end
  subgraph Gateway[网关核心，每个 bot 一个]
    I[收件箱] --> G[(消息日志)]
    G --> K[唤醒器]
    O[发件箱]
  end
  subgraph Bot[Bot]
    P[人设、职责、笔记、定时器]
    A[pi-durable agent<br/>read write edit bash grep find screen<br/>send react call task codemode]
    C[子 agent<br/>read write edit bash grep find screen<br/>task codemode]
    A --> C
  end
  S --> I
  D --> I
  TG --> I
  MT --> I
  FS --> I
  WX --> I
  WA --> I
  IM --> I
  EM --> I
  T --> I
  K --> A
  A --> O
  O --> S
  O --> D
  O --> TG
  O --> MT
  O --> FS
  O --> WX
  O --> WA
  O --> EM
  O --> T
```

| 层 | 作用 |
|---|---|
| 渠道 adapter | 每个渠道账号一个。把进来的事件和出去的动作翻译过来，连接断开和恢复时会报告，并把漏掉的内容读回来。平台的概念不会离开这一层。 |
| 网关核心 | 收件箱、消息日志、唤醒器、发件箱，以及各渠道的连接。所有平台都一样。 |
| Bot | 身份、人设、职责、笔记、定时器、工作目录，以及一段长对话。 |
| Agent | [pi-durable](https://github.com/earendil-works/pi)：调用模型，每一步都记进 journal，管理工具。 |

一台机器上的所有 bot 由一个网关进程运行。所有东西都在 `~/.pots/`（或 `$POTS_HOME`）里：`bots/` 下每个 bot 一个文件夹，渠道 token 在 `secrets/`，bot 们共用的关于你的记忆在 `memory/`；macOS 和 Windows 上网关的输出在 `logs/`（Linux 上用 `pots service logs` 读 journal）。

详见 [docs/how-it-works.md](docs/how-it-works.md#the-layers-and-the-bots-folder)（英文）：bot 的文件夹、bot 自己用的 `pots` 命令，以及 prompt cache。

## 现状

pi-durable-bot 每天都在一个真实的工作区里当队友。

各个软件现在能用什么、接下来做什么：[docs/status.md](docs/status.md)（英文）。

## 开发

```sh
git clone https://github.com/Crokily/pi-durable-bot && cd pi-durable-bot
npm install
npm run pots -- status    # 直接从 src/ 运行 pots 命令（Node 24 能直接跑 TypeScript）
npm run check             # 类型检查
npm test                  # 测试，包括一个用假模型跑的真实网关
npm run tla               # inbox、outbox、waker、定时器和 routine，以及一个会失败的模型的 TLA+ 模型（需要 Java 和 tla2tools.jar）
```

`npm run build` 会把 npm 包里发布的 JavaScript 写到 `dist/`。设置 `POTS_HOME`，就能在不碰 `~/.pots/` 的情况下试东西。设置了 `OTEL_EXPORTER_OTLP_ENDPOINT` 的话，网关还会把 trace 发到任何 OpenTelemetry 工具（Jaeger、Grafana Tempo、Honeycomb）。测试、TLA+ 模型和 trace 的细节：[docs/development.md](docs/development.md)（英文）。编码 agent 请读 [AGENTS.md](AGENTS.md)；要提 issue 或 pull request，再读 [CONTRIBUTING.md](CONTRIBUTING.md)。替别人装 Pots 的 agent，请读 [docs/for-agents.md](docs/for-agents.md)。

## Star 历史

<a href="https://www.star-history.com/#Crokily/pi-durable-bot&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date" />
    <img alt="pi-durable-bot 的 star 历史" src="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date" width="100%" />
  </picture>
</a>

[![As seen on Open Source Alternatives](https://www.opensourcealternatives.to/badge-osa.svg)](https://www.opensourcealternatives.to)

## 基于

- [pi-durable](https://github.com/earendil-works/pi)：持久化的 agent 运行时
- [Chat SDK](https://chat-sdk.dev)：渠道 adapter
- [pi](https://github.com/earendil-works/pi) 的模型层：登录、模型服务商和本地模型
- [Effect](https://effect.website)：网关核心和 `pots` 命令行
- [TypeSafe AI](https://typesafe.ai) 的 Jev：可选的 judge 之一

## 官方账号

> [!WARNING]
> **注意：Pots 没有任何币、代币或空投，以后也不会有。** 有冒充 Pots 的账号（比如 X 上的 @potsdotsh）在推一个 "$POTS" 币。那不是我们的，请别上当。官方账号：[@PotsSh](https://x.com/PotsSh) 和 [@Crokily_](https://x.com/Crokily_)。

在 [GitHub Sponsors](https://github.com/sponsors/Crokily) 上赞助 Colin，是支持 Pots 唯一的官方方式。

## 许可证

MIT。[`docs/media`](docs/media) 里的演示视频、音乐、天空图片和 logo 是为这个项目做的，用同样的许可证。

在 Windows 上，bot 第一次需要时，Pots 会从 uvnc.eu 下载 [UltraVNC](https://uvnc.com) 1.8.3.2（GPL-3.0）；Pots 本身不带它。

远程桌面页打包了 [noVNC](https://github.com/novnc/noVNC) 1.7.0，在 [`kit/desktop/novnc.js`](kit/desktop/novnc.js) 里，用 MPL 2.0 许可证，里面还有 MIT 许可的 pako；它们的许可证全文在 [`kit/desktop/novnc/`](kit/desktop/novnc)。`node scripts/vendor-novnc.ts` 会从 noVNC 的发布版生成这个文件。

---

想把你的 logo 放在这里？发邮件到 <colin@pots.sh>。
