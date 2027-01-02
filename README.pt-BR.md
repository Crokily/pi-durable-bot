<div align="center">

[English](README.md) · **Português (Brasil)** · [简体中文](https://github.com/Crokily/pi-durable-bot/blob/main/README.zh-CN.md)

<img src="docs/media/logo.png" width="112" alt="Logo do Pots">

# pi-durable-bot (Pots)

**O Grok Bot de código aberto, sem precisar do app.**

Um agente pessoal completo, nos apps de conversa que você já usa,<br>
com a assinatura de IA que você já paga.

[Demonstração](#see-it-work) · [Comparação](#open-and-yours) · [Canais](#channels) · [Início rápido](#quick-start) · [Como ele decide](#how-it-decides-to-act) · [Como funciona](#how-it-works)

[![Dê uma estrela ao pi-durable-bot no GitHub](https://img.shields.io/github/stars/Crokily/pi-durable-bot?style=social&label=Star)](https://github.com/Crokily/pi-durable-bot/stargazers)
[![npm](https://img.shields.io/npm/v/pi-durable-bot?style=flat-square&color=1F7A70)](https://www.npmjs.com/package/pi-durable-bot)
[![Plataformas: macOS, Linux e Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-1F7A70?style=flat-square)](#quick-start)
[![Licença: MIT](https://img.shields.io/badge/license-MIT-1F7A70?style=flat-square)](LICENSE)
[![Feito com pi-durable](https://img.shields.io/badge/built%20on-pi--durable-1F7A70?style=flat-square)](https://github.com/earendil-works/pi)
[![Entre no Discord do Pots](https://img.shields.io/badge/Discord-join-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/xuEDHaRts3)
[![Node 24+](https://img.shields.io/badge/node-24%2B-1F7A70?style=flat-square)](https://nodejs.org)

⭐ Se o Pots for útil pra você, dê uma estrela para ajudar outras pessoas a encontrá-lo.

</div>

> [!TIP]
> **Vai configurar com Claude Code, Codex ou Cursor?** Peça para o agente ler [docs/for-agents.md](https://github.com/Crokily/pi-durable-bot/blob/main/docs/for-agents.md) primeiro. Ele instala o Pots e cria o bot, você entra com `pots login`, e o bot conecta seus apps de conversa por conta própria.

<p align="center" id="see-it-work">
  <a href="https://x.com/PotsSh/status/2128748658393039247"><img src="docs/media/pots-film-loop.webp" width="900" alt="No Telegram, uma pessoa escreve para Juno, seu bot do Pots: meu mouse acabou de pifar, acha um que eu consiga buscar hoje à noite. No PC da pessoa, Juno consulta duas lojas e encontra um em estoque, a 10 minutos de distância, por US$ 148 em vez de US$ 270. A pessoa responde: vou buscar, pode configurar no meu PC? Juno instala o software do mouse e avisa que estará pronto quando ela voltar."></a>
</p>
<p align="center"><sub>Conversas reais de <a href="https://x.com/Crokily_">Colin</a>, criador do Pots, recriadas com nomes fictícios. <a href="https://x.com/PotsSh/status/2128748658393039247">Assista ao vídeo completo de 42 segundos, com som</a></sub></p>

## Passe uma tarefa pra ele

Peça pelo celular. Ele só te chama quando precisa. Mais de 30 empresas também usam o Pots.

## Nos apps de conversa que você já usa

Slack, Discord, Telegram, Feishu/Lark e WeChat. Microsoft Teams, WhatsApp e iMessage estão em prévia; QQ é o próximo. Ele também tem um endereço de e-mail próprio e participa de chamadas do Google Meet. [Veja o que funciona em cada app](#channels).

<p align="center"><img src="docs/media/chat-apps.webp" width="900" alt="Diga qual app você quer usar. O bot se configura lá: Slack, Discord, Telegram, Feishu/Lark, WeChat, Teams (prévia) e WhatsApp (prévia). Um só bot em vários apps ao mesmo tempo, com a mesma memória em todos."></p>

## Com a IA que você já paga

Entre com a assinatura que você já tem ou use uma chave de API ou um modelo local. [Escolha os modelos](#choose-the-models).

<p align="center"><img src="docs/media/your-ai.webp" width="900" alt="Já paga pelo ChatGPT ou Claude? O Pots funciona com eles. Use sua assinatura: ChatGPT, Claude, Google AI Pro, GitHub Copilot, Grok, Kimi e outras. Ou use uma chave de API de mais de 40 provedores, qualquer endpoint compatível com a OpenAI ou um modelo local no seu computador: Ollama, LM Studio ou llama.cpp. Entre uma vez com pots login ou pelo celular, usando o link que ele envia."></p>

## Quando precisa de você, ele manda um link

Quando chega a uma etapa que só você pode concluir, como digitar um código enviado ao celular ou resolver um CAPTCHA, ele manda um link. Abra para ver a tela dele. Faça o que falta, toque em Done (Concluído) e ele continua de onde parou. Senhas e chaves de API têm uma página de uso único, para não irem parar no chat.

<p align="center">
  <a href="https://x.com/PotsSh/status/2128748938891309559"><img src="docs/media/screen-link-loop.webp" width="900" alt="Gravação real no celular: o bot manda um link porque a Acme pede um código de seis dígitos. O link abre a tela do bot na verificação em duas etapas da Acme. A pessoa digita o código pelo celular, entra na conta, toca em Done para devolver o controle ao bot, e ele envia a fatura do mês passado."></a>
  <br><sub>Gravação real do Pots 0.9 em um site de demonstração.</sub>
</p>

## Um colega no chat do grupo

Ele acompanha a conversa e só fala quando faz sentido. Com um [avaliador](#how-it-decides-to-act) configurado, até um grupo movimentado consome pouco da sua cota. No Slack, no Discord e no Feishu/Lark, os bots também conseguem ler as mensagens uns dos outros.

<p align="center"><img src="docs/media/group-chats.webp" width="900" alt="Um canal do Slack com duas pessoas e dois bots: Rex para desenvolvimento e Ivy para marketing. Maya avisa que o cadastro está quebrado no celular. Rex é acionado, corrige e publica a correção. Leo pergunta sobre o almoço: nenhum bot é acionado. Leo pede um post com as novidades da versão: Ivy prepara um rascunho e espera o sinal verde. Ao lado: um modelo pequeno e rápido lê cada mensagem e aciona só o bot a quem ela interessa. Em uma semana, 54 de 58 mensagens não acionaram um dos nossos bots."></p>

## Mais proativo e mais útil que um agente na nuvem

Como um assistente que você contratou, ele aprende o que importa pra você e toma a iniciativa. Como roda no seu computador, ele conhece melhor o que você precisa e pode trabalhar ali mesmo, em vez de só organizar mensagens: recortar os melhores momentos do jogo de ontem ou preparar uma correção para um problema de hoje enquanto você descansa.

## Uma base sólida

Se o processo cair, ele retoma de onde parou. Se um serviço fica fora do ar ou você atinge um limite de uso, ele espera e depois continua sozinho, avisando a quem está esperando por que fez uma pausa. Delega tarefas demoradas para continuar disponível no chat e mantém a mesma memória em todos os apps. Se uma tarefa exige pagamento, ele espera sua aprovação.

<p align="center"><img src="docs/media/keeps-going.webp" width="900" alt="À esquerda, o bot avisa que atingiu o limite de uso do modelo e que deve retomar sozinho por volta das 15h (GMT+11). Depois das 15h, ele envia o relatório semanal. À direita, antes de recarregar US$ 5 de crédito de API com um Visa terminado em 4242, o bot pede autorização. A pessoa diz que pode pagar e só então o pagamento é feito."></p>

Ele também funciona em um PC Windows bloqueado ou, [se você permitir o uso da sua senha de início de sessão](docs/computer.md), em um Mac bloqueado.

<p align="center"><img src="docs/media/windows.webp" width="900" alt="Tem um PC Windows? Deixe-o bloqueado e saia. O bot desbloqueia o PC com seu PIN, faz o trabalho (neste caso, instala um app) e bloqueia o PC de novo. O Windows pede permissão de administrador uma vez, na configuração, e você também pode ver a tela dele no seu celular."></p>

<a id="open-and-yours"></a>

## Aberto e seu

Grok Bot, OpenAI dots, Claude Duet, Claude Tag e Meta Muse são produtos fechados. Rodam no computador de outra empresa, com o modelo dela, dentro dos apps que ela escolheu. O pi-durable-bot tem licença MIT e roda onde você quiser.

| | pi-durable-bot | Grok Bot (SpaceXSI) | dots (OpenAI) | Claude Duet (Anthropic) | Claude Tag (Anthropic) | Muse (Meta) |
|---|---|---|---|---|---|---|
| **Código-fonte** | Aberto, MIT | Fechado | Fechado | Fechado | Fechado | Fechado |
| **Onde roda** | No seu servidor, na sua VM ou no PC do escritório | Nuvem da SpaceXSI; seu desktop, se você permitir | Nuvem da OpenAI; seu computador é opcional | Nuvem da Anthropic; o app de Mac usa os apps que você permitir | Nuvem da Anthropic; runners próprios opcionais, o serviço continua hospedado | Nuvem da Meta; o app de Mac usa o que você permitir |
| **Modelo** | Qualquer um: sua assinatura, mais de 40 provedores ou um modelo local | A SpaceXSI escolhe por tarefa; sem seletor de modelo | Modelos da OpenAI | Claude | Claude | Modelos da Meta |
| **Onde você conversa com ele** | Slack, Discord, Telegram, Feishu e Lark, WeChat pessoal, e-mail (endereço próprio), Microsoft Teams, WhatsApp, iMessage e chamadas do Google Meet (prévias); QQ é o próximo ([Canais](#channels)) | Apps de desktop e celular, Apple Watch, X, iMessage, Slack; Teams para bots de equipe; chamadas nos planos que as incluem | ChatGPT, Slack, e-mail; mensagens de texto em beta | App próprio (iOS, Android, Mac) e a web | Slack | App do Muse, WhatsApp, Instagram, Messenger, Facebook |
| **Seus dados** | Ficam na sua máquina, na pasta de cada bot | Enviados à SpaceXSI | Enviados à OpenAI | Enviados à Anthropic | Enviados à Anthropic | Enviados à Meta |
| **Personalização** | O que você quiser. Altere o código, adicione ferramentas e conecte seus sistemas | O que o fornecedor permite | O que o fornecedor permite | O que o fornecedor permite | O que o fornecedor permite | O que o fornecedor permite |

<sub>As informações sobre os demais produtos vêm das páginas públicas de seus fabricantes, conferidas em 14 de dezembro de 2026 (Grok Bot: 28 de dezembro de 2026), e podem ter mudado. Seus dados: com modelos locais para o agente e o avaliador, nenhuma solicitação ao modelo sai da sua máquina; com um modelo hospedado, as solicitações vão para o provedor que você escolheu. O Pots manda ao pots.sh só o número da versão, uma vez por dia ([contagem diária](#daily-count)). Grok Bot, dots, Claude Duet, Claude Tag e Muse são produtos da SpaceXSI (antiga xAI), OpenAI, Anthropic e Meta. O pi-durable-bot não tem vínculo com nenhuma delas.</sub>

**Qualquer modelo.** Entre uma vez com uma assinatura que você já paga, use uma chave de API de qualquer um dos mais de 40 provedores que o [pi](https://github.com/earendil-works/pi) aceita, aponte para qualquer endpoint compatível com a OpenAI (vLLM, SGLang ou um proxy) ou rode um modelo local via Ollama, LM Studio ou llama.cpp. O bot usa a mesma camada de modelos do pi: se o pi consegue usar um modelo, o bot também consegue. Com modelos locais tanto para o agente quanto para o avaliador, nenhuma solicitação ao modelo sai da sua máquina. Você não fica preso a um fornecedor.

**Qualquer canal.** O núcleo só precisa entender cinco coisas: canal, local, thread, mensagem e pessoa. Os detalhes de cada plataforma ficam no adaptador correspondente. Hoje funcionam Slack, Discord, Telegram, Feishu e Lark, WeChat pessoal e e-mail; Microsoft Teams, WhatsApp e iMessage estão em prévia. Para incluir uma plataforma, basta um novo adaptador, sem reescrever o núcleo. Um bot pode estar em vários canais e continua sendo o mesmo em todos. [Veja o que funciona em cada app](docs/channels.md).

**Do seu jeito.** Dê ao bot suas próprias ferramentas, dados e fluxos de trabalho. É possível executar vários bots em uma máquina, cada um com seu nome, personalidade, responsabilidades e memória. Um bot pode até editar a própria definição ou criar outro bot.

<a id="not-a-bot-a-coworker"></a>

## Comparação com um chatbot

A maioria dos bots de IA é um terminal dentro de uma janela de chat. Você dá um @, eles respondem e depois esquecem. O pi-durable-bot funciona de outro jeito.

| | Um chatbot | pi-durable-bot |
|---|---|---|
| **O que vê** | A mensagem que o menciona | Mensagens, edições e reações nos lugares para os quais foi convidado, além das caixas de entrada e páginas que monitora |
| **Quando age** | Quando você dá um @ | Quando ele decide que deve agir. Também pode responder quando você dá um @ |
| **O que lembra** | Talvez esta thread | Uma única memória de longo prazo, compartilhada entre todos os canais e salva no disco |
| **Como trabalha** | Usa as ferramentas que alguém conectou | Escreve e executa o próprio código no próprio computador |
| **O que faz depois** | Nada | Agenda os próprios lembretes e volta na hora marcada |
| **Depois de uma falha** | Recomeça ou envia duas vezes | Retoma de onde parou. A mensagem de um bot nunca sai duas vezes. Quando o aplicativo não consegue dizer se ela saiu, o bot decide se a envia de novo ([veja por quê](docs/status.md)) |

## O que ele faz

### 📥 Caixa de entrada própria

Todas as mensagens nos locais para os quais você o convida caem em uma única caixa de entrada, mesmo quando não o mencionam. Também entram edições, exclusões, reações, pessoas que entram e as próprias mensagens do bot. Ele mantém tudo em um registro local no SQLite e consulta esse histórico com SQL quando precisa de contexto. Nada é descartado quando a conversa fica longa.

### 🧠 Decide por conta própria

Ele é acionado de três formas, assim como uma pessoa fica sabendo de um trabalho:

| | Como um colega que… | Como funciona |
|---|---|---|
| **Alguém pede** | recebe uma mensagem direta ou um @ | Uma menção ou mensagem direta aciona o bot na hora |
| **Ele percebe** | escuta algo que tem a ver com o trabalho dele | O bot também recebe mensagens que não o mencionam e decide se têm a ver com seu trabalho. Você pode configurar um avaliador para ler essas mensagens primeiro e fazer duas perguntas: *isso tem a ver comigo?* e *preciso responder ou agir?* Ele vê a lista de responsabilidades do bot. O avaliador pode ser um classificador rápido como o Jev, da TypeSafe, um modelo local ou o próprio modelo do bot |
| **Ele vai atrás** | dá uma olhada de vez em quando, sem que peçam, e cumpre o que prometeu | Algumas vezes por dia, um agente auxiliar usa a memória, o registro de mensagens e as ferramentas do bot para procurar algo que você gostaria de saber ou que ele fizesse. Só aciona o bot quando encontra algo. O bot também programa acionamentos e rotinas, como “verificar os preços da Acme toda segunda” ou “retomar o assunto às 17h” |

Ser acionado não significa falar. A cada vez, o agente lê o registro e decide se deve dizer algo, onde e quando. Na maior parte das vezes, faz mais sentido ficar quieto.

### 💻 Computador próprio

Ele tem uma máquina de verdade, com terminal, arquivos, internet e uma tela que usa como uma pessoa, com navegador, apps, mouse e teclado. Não precisa esperar por um plugin. Escreve o script de que precisa, executa, corrige e guarda o que for útil. Isso serve para pesquisas, planilhas, relatórios, monitoramento de páginas, preenchimento de formulários e também para escrever código.

Esse é o **modo de código**: o agente recebe algumas ferramentas de uso geral (`read`, `write`, `edit`, `bash`, `grep`, `find` e `screen`) e três ações de canal (`send`, `react` e `call`), e monta o resto. Outra ferramenta, `task`, repassa o trabalho para os agentes auxiliares (veja abaixo). Com `codemode`, o modo de código do pi, ele escreve um script JavaScript que chama essas ferramentas e as de [servidores MCP](docs/computer.md#mcp-servers) em um ambiente isolado. Só o que o script retorna chega ao agente.

Mais em [docs/computer.md](docs/computer.md): `grep` e `find`, a tela e quem a controla, segredos mascarados, comandos de administrador do Windows, tela de bloqueio no Windows e no macOS, e um escopo do systemd por comando no Linux.

### 👥 Agentes auxiliares

Tarefas demoradas não impedem o bot de conversar. Com a ferramenta `task`, ele cria **agentes filhos**: trabalham em segundo plano com `read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`, `codemode` e `task`, sem as ações de canal, e recebem as instruções que o bot escreve para eles. Primeiro ele responde à pessoa, depois delega a tarefa e fica livre para a próxima mensagem. Quando ele mesmo executa um comando demorado, a mensagem de uma pessoa ainda chega até ele: depois de 10 segundos, o comando passa para segundo plano e continua rodando, e o bot fica sabendo quando termina.

Ele funciona como uma sessão do [pi](https://github.com/earendil-works/pi): lê `AGENTS.md` e usa [Agent Skills](https://agentskills.io) dos mesmos locais que o pi. Assim, o bot também pode usar as habilidades que você dá ao pi. Como no pi, capturas de tela e fotos são reduzidas para caber no modelo.

Mais em [docs/helpers.md](docs/helpers.md): o que um agente filho guarda e relata, como ele cria seus próprios filhos, `wait` e como o bot escolhe o modelo de cada um.

### 💬 Voz própria

Quando fala, ele fala como um colega: no canal ou na thread certa, com as próprias palavras e o arquivo em anexo. Pode responder numa thread, iniciar uma conversa, mandar mensagem direta, reagir, editar a própria mensagem ou chamar outra API da plataforma.

### 🪟 Páginas próprias

Nem tudo cabe numa mensagem de chat. Para um plano, relatório ou painel, o bot cria uma página e manda o link. Cada página tem um visual e uma organização pensados para quem vai ler e o que vai fazer com ela. O bot escolhe o formato mais adequado para cada informação (gráfico, calendário, tabela com ordenação e busca, calculadora ou mapa), aproveita a largura da tela no computador, usa uma só coluna no celular e confere a página antes de enviar. As páginas também podem pedir respostas: nelas as pessoas escolhem, comentam, preenchem, aprovam ou rejeitam, e cada resposta aciona o bot na hora.

- **Botões e formulários no chat.** No Slack e no Discord, o bot usa os botões, menus e formulários da plataforma; no Telegram, botões na própria mensagem; no Teams, Adaptive Cards; no Feishu e no Lark, cartões com botões e formulários.
- **Página para senhas e outros segredos.** Quando precisa de uma chave de API, o bot manda um link de uso único para uma página do Pots. Você digita a chave lá. Ela vai para um arquivo na pasta de segredos, nunca para o chat, o registro de mensagens ou um rastro de execução.
- **Uma página com a tela para etapas que só você pode concluir.** Quando um login, um CAPTCHA ou uma aprovação precisa de você, o bot envia um link de uso único. Você controla a área de trabalho inteira. No celular, comece pelo campo que o bot marcou ou escolha um ponto na prévia. Toque em Done para devolver o controle; o bot é acionado com a sua nota e segue em frente.
- **Página de login dos modelos.** Quando a sessão de um modelo expira ou você quer adicionar outro modelo ou avaliador, o bot manda um link de uso único.
- **Não precisa de endereço público.** O primeiro link abre um Cloudflare Quick Tunnel para as páginas funcionarem mesmo num notebook atrás do roteador de casa.

Mais em [docs/pages.md](docs/pages.md): como ver a tela no celular, a página de login e como dar um endereço fixo aos links.

### ⏰ Agenda própria

Se promete voltar, ele volta. Um acionamento agendado (`pots wake`) chama o bot uma vez, no horário que ele escolher. Uma **rotina** (`pots routine`) se repete: por exemplo, a cada 30 minutos ou segundo uma expressão cron, no fuso horário do computador. Ambos ficam no mesmo banco de dados que o resto e sobrevivem a reinicializações. O bot também pode adicionar tarefas normais do cron na máquina.

Mais em [docs/schedule.md](docs/schedule.md): o comando `pots routine`, execuções que falham e `look` e `look-whole`, as rotinas que cada bot recebe na primeira inicialização.

### 📓 Memória própria

Cada bot tem uma única conversa contínua, que abrange todos os canais, e a **memória dele é o registro de mensagens**: as mensagens dos lugares onde ele está e tudo o que ele disse, fez e viu, em um arquivo no seu disco. Antes de retomar algo antigo, ou de dizer o que alguém queria, ele lê ali o que foi dito. Ao lado do registro, ele mantém arquivos Markdown simples como índice: como as coisas são feitas aqui, onde estão e quem são as pessoas, em `memory/` dentro da própria pasta. Os bots de uma mesma máquina compartilham mais uma pasta assim, `~/.pots/memory/`. Basta pedir “lembre disso” ou “esqueça isso” na conversa; esquecer é tirar dos arquivos, e a mensagem continua no registro, como continua no seu aplicativo de conversa.

Quando o contexto fica cheio, o bot decide quando **virar a página**: abre um novo contexto com a lista do que ainda está em aberto, uma linha para cada coisa e onde se falou dela, e lê no registro o que for retomar. O registro de mensagens completo continua no disco, então nada se perde. O `AGENTS.md`, as responsabilidades e essa lista são arquivos simples que ele mesmo edita.

Mais em [docs/memory.md](docs/memory.md): o que cada arquivo contém, como ele vira a página e a limpeza diária.

### 🛟 Feito para retomar de onde parou

Construído sobre o [pi-durable](https://github.com/earendil-works/pi), ele registra cada etapa num diário de execução. Encerre o processo no meio de uma tarefa e ele continua depois de reiniciar. Todo evento de entrada é gravado no disco antes que o recebimento seja confirmado. Toda mensagem do bot leva um identificador de envio e sai no máximo uma vez: quando uma falha não deixa saber se ela saiu, o Pots a procura onde a plataforma permite (Slack, e-mail); nas outras, o bot decide (veja o [Status](docs/status.md)). As mensagens para um mesmo local saem na ordem em que o bot as enviou, uma após a anterior ser publicada ou falhar. Assim, dá para ler uma resposta dividida em várias mensagens na ordem certa, sem atrasar o envio a outros lugares. Uma mensagem enviada a uma pessoa, e não a um local, tem uma fila própria: no Telegram, uma mensagem para uma pessoa (`telegram:@123`) e outra para o chat dela (`telegram:#123`) podem chegar em qualquer ordem.

### Quando o modelo não consegue responder

A conexão cai, o provedor fica lento ou falha, ou o limite de uso é atingido. A execução tenta de novo só por pouco tempo, 9 tentativas em cerca de 8,5 minutos, e para na hora quando o limite de uso é atingido. Então o Pots avisa a quem está esperando o motivo, quando o bot volta e como voltar antes, e verifica o modelo com uma requisição mínima: no horário informado pelo provedor, ou a cada 5 minutos por até 6 horas. Assim que o modelo responde, o bot retoma de onde parou. As mensagens que chegam nesse meio-tempo não se perdem. Com outros modelos em `"fallback"` no `bot.json`, o bot continua com o próximo quando o limite de uso é atingido, sem parar, e depois volta. Um agente filho que para fica marcado como falho e libera sua vaga, e o bot decide se ele continua.

Mais em [docs/when-the-model-cannot-answer.md](docs/when-the-model-cannot-answer.md): quando uma execução para, por que o Pots verifica o modelo depois disso e quão pequena é essa verificação, o que as pessoas veem e os avisos que o Pots publica em nome do bot, inclusive no idioma de quem está conversando com ele.

<a id="channels"></a>

## Canais

Um bot pode estar em vários apps de conversa ao mesmo tempo, com a mesma memória. Diga a qual app ele deve se conectar. Ele se configura e só pede ajuda no que não consegue fazer sozinho.

**Melhores opções para equipes: Slack, Discord, Feishu e Lark.** Neles, o bot lê todas as mensagens do grupo, qualquer pessoa da equipe pode falar com ele e os bots leem as mensagens uns dos outros. Assim, vários bots podem trabalhar juntos no mesmo grupo. O Telegram funciona em grupos, mas os bots só leem as mensagens uns dos outros quando o modo Bot-to-Bot Communication está ativado. O WeChat pessoal é para uma pessoa e um bot. No WhatsApp, cada pessoa conversa separadamente com um número comercial. No iMessage, por meio de uma empresa chamada Photon, cada pessoa que você indicar conversa com ele em particular; um bot que roda em um Mac pode usar o app Mensagens de lá, também em grupos.

**E-mail.** O bot ganha um endereço de e-mail próprio, como um colega novo: um grátis do AgentMail ou um no seu domínio. Encaminhe um e-mail para ele resolver, ou copie o bot quando marcar um horário com alguém, e ele responde a todos. Ele só acorda com e-mails das pessoas que você permitir.

**Google Meet** (prévia). Mande ao bot o link de uma chamada e ele participa: ouve quem diz o quê, vê a chamada, fala, digita, reage e apresenta. [Reuniões](docs/meetings.md).

O bot também conversa com você no computador dele, num terminal (`pots chat`) ou num navegador (`pots chat --browser`, ou `--link` para outro dispositivo). QQ é o próximo. Quer outro app? [Abra uma issue](https://github.com/Crokily/pi-durable-bot/issues/new). Cada app tem um adaptador em [`src/channels/`](src/channels); o núcleo não muda.

Veja os apps lado a lado, com suas limitações e como conectá-los: [docs/channels.md](docs/channels.md).

<a id="quick-start"></a>

## Início rápido

> [!IMPORTANT]
> O bot tem controle total do computador em que roda, sem etapas de aprovação. Use um computador ou uma máquina virtual só para ele.

No macOS ou no Linux, num terminal:

```sh
curl -fsSL https://pots.sh/install.sh | sh
```

No Windows, no PowerShell:

```powershell
irm https://pots.sh/install.ps1 | iex
```

Se você não tem o Node.js 24 ou mais recente, o script instala o Node.js 24 só para o Pots (o seu Node.js continua como está). No Windows, ele também instala o Git for Windows. Depois, ele inicia o `pots init`, que abre a página de configuração no seu navegador; num servidor, ele mostra um link com QR code para o seu celular. Se quiser, leia os scripts antes: [install.sh](scripts/install.sh), [install.ps1](scripts/install.ps1). Para atualizar o Pots depois, rode `pots update`. Uma vez por dia, o Pots informa ao pots.sh qual versão está rodando ([contagem diária](#daily-count)).

Dúvidas ou travou? Pergunte no [nosso Discord](https://discord.gg/xuEDHaRts3). Um bot Pots também responde lá.

Já tem o Node.js 24 ou mais recente? Então `npm install -g pi-durable-bot` e `pots init` fazem o mesmo (no Windows, com o [Git for Windows](https://git-scm.com/download/win) e, quando a sua pasta de usuário tem acentos ou outras letras fora do inglês, como `José`, com a versão mais nova do seu Node.js).

O `pots init` inicia o gateway como serviço em segundo plano (e ele volta a iniciar sozinho: no macOS e no Windows, quando você entra no sistema; no Linux, quando o computador liga; se o Linux não deixar o Pots ativar isso, o Pots para quando você sai da sua conta, e o `pots init` mostra o único comando que o mantém rodando) e abre a página de configuração no seu navegador. Num computador sem interface gráfica, como um servidor via SSH, ele pergunta onde você quer configurar: um link para o celular ou outro dispositivo (pelo endereço público do computador ou por um Quick Tunnel, com QR code), um link na sua rede local (quando o computador tem um endereço privado nela), ou este terminal. O `pots init --link` já mostra o link; o `pots init --terminal` configura no terminal. A página pede que você aceite que o bot tenha controle total do computador e depois faz duas perguntas, no seu idioma (inglês, chinês ou português do Brasil):

1. **Qual IA ele vai usar?** Entre com a assinatura que você paga: ChatGPT, Claude, Google AI Pro ou Ultra (Gemini, pelo Antigravity), GitHub Copilot, Grok, Kimi e outras. Ou use uma chave de API ou um modelo local (Ollama, LM Studio, llama.cpp). Uma IA já conectada neste computador aparece primeiro.
2. **Qual é o nome do bot?**

Depois, o bot já roda, e a página vira a sua conversa com ele. Ali o bot termina a configuração com você, em 2 passos. Primeiro, a tela: ele verifica se consegue usar a tela do computador e orienta você sobre as permissões necessárias, como Gravação de Tela e Acessibilidade no Mac. No Windows, o sistema pergunta uma vez se você permite que o Pots faça alterações. Se responder Sim, o bot roda comandos de administrador sem pedir a cada vez, como com sudo sem senha no Linux. Num servidor sem interface gráfica, funciona sem tela e pede autorização antes de configurar uma. Depois, o seu app de conversa: diga qual, e o bot o configura por conta própria, com o que o computador já tem, como suas contas no navegador e seu gerenciador de senhas. Para os seus grupos, ele também configura um modelo de decisão, como o Jev: ele lê todas as mensagens, mas só é acionado pelas que têm a ver com o trabalho dele. Os cliques no navegador ele faz sozinho, como Permitir e a aprovação do app pelo administrador: escolher o app já é o seu OK. Só pede ajuda no que não consegue fazer sozinho, como um código que chega no seu celular; uma chave que você digita num formulário da conversa vai para um arquivo no computador, não para a conversa. Feche a página quando quiser; volte com `pots chat --browser`, `pots chat --link` para outro dispositivo, ou `pots chat` num terminal. Quando a configuração termina, ele pergunta o que você quer que ele faça.

Ele trabalha nos lugares em que está presente, como um colega novo que foi incluído nos canais certos. No Slack, também consegue entrar em canais públicos e criar canais por conta própria. Para entrar em um canal privado, precisa de convite.

Para adicionar outro bot, peça a um bot que você já tem para criar um ou rode `pots bot new <name> --about "<what it is for>"`. O novo bot se configura do mesmo jeito. Se outro bot já usa a tela, ele se oferece para configurar uma própria ([Adicione outro bot](docs/for-agents.md#add-another-bot)).

| Comando | O que faz |
|---|---|
| `pots init` | Configura seu primeiro bot ou mais um, numa página no navegador; `--link` mostra um link com QR code para outro dispositivo, `--terminal` configura neste terminal |
| `pots login` | Faz login em provedores de modelos e avaliadores ou adiciona chaves de API e servidores locais, um de cada vez, para todos os bots deste computador. `--list` mostra o que dá para usar; `--link` imprime um link para a página de login, que pode ser aberta em qualquer dispositivo |
| `pots mcp add \| remove \| list \| login \| logout` | Gerencia os [servidores MCP](docs/computer.md#mcp-servers) de todos os bots deste computador e seus logins |
| `pots chat` | Conversa com um bot neste terminal; `--browser` abre a mesma conversa no navegador deste computador, `--link` mostra um link com QR code para outro dispositivo |
| `pots status` | Mostra o estado do gateway, do serviço e de cada bot, e se há uma atualização disponível |
| `pots service install \| uninstall \| restart \| logs` | Gerencia o gateway como serviço em segundo plano: launchd no macOS, systemd no Linux (`--system` para servidor) e Agendador de Tarefas no Windows. `install` e `restart` esperam o novo gateway iniciar e mostram a versão e os bots em execução |
| `pots update [<version> \| next \| stable]` | Atualiza o Pots para a versão mais recente no npm, ou para a que você indicar, e reinicia o serviço. `next` passa para as versões experimentais, `stable` volta |
| `pots start` | Executa o gateway neste terminal em vez de usar o serviço |
| `pots bot new \| list` | Cria e lista bots |
| `pots trace` | Mostra o que um bot fez: os últimos acionamentos ou um acionamento específico, desde os eventos que o dispararam até a execução, os agentes filhos que ele iniciou e as mensagens que enviou. Mostra também que parte de cada requisição ao modelo foi atendida pelo cache de prompts do provedor |
| `pots admin <command>` | No Windows, roda um comando como administrador sem abrir o aviso do sistema; `--check` indica se funciona e `--setup` pede a permissão ao Windows uma vez |
| `pots children [--stop <id> \| --stop-all]` | Lista os agentes filhos criados para tarefas demoradas, com o nível de raciocínio, o modelo escolhido pelo bot e o que cada agente ativo está fazendo; também permite interrompê-los |

Para atualizar, rode `pots update`. Ele monta a versão nova ao lado da antiga, que fica até a nova estar completa. Se uma atualização for interrompida, rode de novo. Se o `pots` não rodar, ou for antigo demais para ter esse comando, rode a linha de instalação de novo. Entre as versões estáveis saem versões experimentais, uma para cada mudança que passa em todos os testes. `pots update next` passa para elas, e daí em diante `pots update` instala a mais recente. `pots update stable` volta para a versão estável, mesmo quando ela é mais antiga. Um Pots de antes das versões experimentais diz que `next` não é uma versão: nesse caso, rode uma vez `pots update` com o número de uma versão experimental: o `version` que https://registry.npmjs.org/pi-durable-bot/next mostra no navegador.

Uma vez por dia, o Pots consulta o npm. O pedido leva só o nome do pacote. Se o Pots encontrar uma atualização, ela aparece em `pots status`. O primeiro bot com quem você conversar em particular pode mencionar a novidade se ela for útil para você. Com a sua aprovação, ele atualiza o Pots e reinicia todos os bots neste computador. Se você disser "agora não" ou não responder, ele não insiste, mesmo que saiam outras versões. O Pots só volta a sugerir uma atualização depois que você atualizar e passar pelo menos uma semana desde a última sugestão; depois de passar entre as versões estáveis e as experimentais, ele pode sugerir uma logo.

<a id="daily-count"></a>
Uma vez por dia, o Pots também informa ao pots.sh, o site do Pots, qual versão está rodando, para sabermos quantos Pots rodam a cada dia, e em quais versões. Ele manda `{"version":"0.9.17"}` para `https://pots.sh/count`: nenhum nome, nenhum ID, nada das suas conversas. O pots.sh soma um à contagem do dia (UTC) para essa versão e guarda só o dia, a versão e a contagem. O pots.sh fica na Cloudflare, que vê o seu endereço IP, como acontece com qualquer site. O pots.sh não grava esse endereço em lugar nenhum: só o mantém na memória até o fim do dia (UTC), para que um mesmo endereço não some mais que algumas contagens. Cada Pots é contado uma vez por dia, não importa quantos bots rode nem quantas vezes reinicie. Qualquer pessoa vê as contagens em https://pots.sh/count. Para desligar, peça ao seu bot, coloque `"count": false` em `~/.pots/settings.json`, ou defina `DO_NOT_TRACK=1` antes da linha de instalação ou de qualquer comando `pots`, que então grava essa configuração para você. A partir daí, o Pots não manda mais a contagem.

Para remover, rode `pots service uninstall` e, se instalou com o npm, `npm uninstall -g pi-durable-bot`. Os bots continuam em `~/.pots/` até você apagar essa pasta, e o Node.js que a linha de instalação colocou lá também. Fora dela ficam a entrada do `PATH` que a linha de instalação adicionou (nos arquivos do seu shell, no macOS e no Linux), o cache do npm e, no Linux, o linger (um administrador desativa com `loginctl disable-linger <usuário>`). Mantenha `~/.pi/`: é a pasta do próprio pi, com seus logins de modelos.

<a id="choose-the-models"></a>

### Escolha os modelos

O `pots init` configura o modelo, e o `pots login` conecta outros provedores ou adiciona chaves, um de cada vez, para todos os bots do computador. O `bot.json` de cada bot define seu modelo e, se você quiser, um avaliador. Você pode alterá-los a qualquer momento, e as mudanças entram em vigor em segundos. Logins, chaves de API e endpoints locais ficam nos arquivos do pi em `~/.pi/agent/`. Se você usa a linha de comando do [pi](https://github.com/earendil-works/pi), ela compartilha esses dados.

Os agentes filhos, que cuidam das tarefas mais demoradas, usam o modelo do bot, a menos que ele escolha outro para algum deles conforme a tarefa e as notas do Pots sobre os modelos conectados. Quando a configuração termina, se este computador tem duas ou mais IAs conectadas, ou a linha de comando de um agente de programação como o Claude Code ou o Codex, ele pergunta qual você prefere para cada tipo de trabalho e dá prioridade à sua escolha. Conecte esses modelos com `pots login` também.

Mais em [docs/models.md](docs/models.md): os campos de `bot.json` e os avaliadores, proxy, endpoints locais e compatíveis com OpenAI, llama.cpp, provedores de extensões do pi, Gemini com assinatura Google AI Pro ou Ultra, e imagens.

### Servidores MCP

O bot usa servidores [MCP](https://modelcontextprotocol.io) por meio do suporte nativo do pi. A configuração fica nos arquivos do pi: `~/.pi/agent/mcp.json` vale para todos os bots do computador e para a linha de comando do [pi](https://github.com/earendil-works/pi); `.pi/mcp.json` dentro do `workspace/` de um bot vale só para aquele bot.

Mais em [docs/computer.md](docs/computer.md#mcp-servers): os comandos `pots mcp` e como fazer login.

<a id="plugins"></a>

## Plugins

O [pots.sh/plugins](https://pots.sh/plugins) lista o que as pessoas fizeram para o Pots: apps, skills e ferramentas, cada um no repositório do próprio autor. Copie lá a mensagem de um plugin e mande para o seu bot. Ele lê o código, pergunta antes se algo parecer arriscado e instala. Listamos os plugins antes de verificá-los, então instale só aquilo em que você confia.

Fez algo para o Pots? [Coloque lá](docs/plugins.md).

<a id="how-it-decides-to-act"></a>

## Como ele decide agir

```mermaid
flowchart LR
  E["Novo evento"] --> L[("Registro de mensagens")]
  E --> F{"Passa pelo wakeFrom<br/>do canal, se configurado?"}
  F -- não --> X["Só registra:<br/>quem, onde e quando"]
  F -- sim --> M{"É menção ou mensagem direta?"}
  M -- sim --> W["Aciona o agente"]
  M -- não --> J{"Avaliador, se configurado:<br/>tem a ver comigo?<br/>preciso responder ou agir?"}
  J -- sim --> W
  J -- não --> Q["Fica quieto e guarda o contexto"]
  T["Agendamentos do bot"] --> W
  W --> A{"O agente lê o que<br/>o acionou e decide"}
  A --> S["Fala, reage ou age"]
  A --> N["Não faz nada"]
```

- Uma menção ou mensagem direta aciona o bot na hora, junto com as mensagens daquele local que estavam na fila. Outras mensagens que chegam quase juntas são agrupadas. O bot espera 3 segundos depois da última, até um máximo de 20 segundos, antes de decidir.
- Se já estiver trabalhando ali, sozinho ou com um agente filho, o bot recebe as novas mensagens enquanto trabalha e pode mudar de rumo.

Mais em [docs/how-it-works.md](docs/how-it-works.md#how-it-decides-to-act): quem pode acionar o bot (`wakeFrom`), quando os outros o veem digitando e quais informações ele recebe ao ser acionado.

<a id="how-it-works"></a>

## Como funciona

```mermaid
flowchart LR
  subgraph Adapters["Adaptadores de canal"]
    S[Slack]
    D[Discord]
    TG[Telegram]
    MT[Teams]
    FS[Feishu / Lark]
    WX[WeChat]
    WA[WhatsApp]
    IM[iMessage]
    EM[E-mail]
    T[Terminal]
  end
  subgraph Gateway["Núcleo do gateway, um por bot"]
    I["Caixa de entrada"] --> G[("Registro de mensagens")]
    G --> K["Acionador"]
    O["Caixa de saída"]
  end
  subgraph Bot[Bot]
    P["Personalidade, responsabilidades, notas e agendamentos"]
    A["Agente pi-durable<br/>read write edit bash grep find screen<br/>send react call task codemode"]
    C["Agentes filhos<br/>read write edit bash grep find screen<br/>task codemode"]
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

| Camada | Função |
|---|---|
| Adaptador de canal | Um por conta em cada canal. Traduz os eventos que entram e as ações que saem, informa quando a conexão cai e quando volta, e lê o que perdeu. Os detalhes de cada plataforma ficam nessa camada. |
| Núcleo do gateway | Caixa de entrada, registro de mensagens, acionador, caixa de saída e as conexões dos canais. Igual em todas as plataformas. |
| Bot | Identidade, personalidade, responsabilidades, notas, agendamentos, espaço de trabalho e uma conversa contínua. |
| Agente | [pi-durable](https://github.com/earendil-works/pi): executa o modelo, registra cada etapa e controla as ferramentas. |

Um único processo do gateway executa todos os bots da máquina. Tudo fica em `~/.pots/` (ou `$POTS_HOME`): uma pasta por bot em `bots/`, tokens dos canais em `secrets/`, a memória sobre você compartilhada entre os bots em `memory/` e os registros do gateway em `logs/` no macOS e no Windows (no Linux, `pots service logs` lê o diário do sistema).

Mais em [docs/how-it-works.md](docs/how-it-works.md#the-layers-and-the-bots-folder): a pasta do bot, os comandos `pots` que ele usa e o cache de prompts.

## Status

O pi-durable-bot trabalha todos os dias como colega de equipe em um ambiente real.

Veja o que funciona hoje em cada app e o que vem depois em [docs/status.md](docs/status.md).

## Desenvolvimento

```sh
git clone https://github.com/Crokily/pi-durable-bot && cd pi-durable-bot
npm install
npm run pots -- status    # roda pots direto de src/ (o Node 24 executa TypeScript)
npm run check             # verifica os tipos
npm test                  # roda os testes, incluindo um gateway real com um modelo simulado
npm run tla               # roda os modelos TLA+ das caixas de entrada e saída, do acionador, dos temporizadores, das rotinas e de um modelo que falha (requer Java e tla2tools.jar)
```

O `npm run build` gera em `dist/` o JavaScript distribuído pelo pacote npm. Defina `POTS_HOME` para experimentar sem mexer em `~/.pots/`. Com `OTEL_EXPORTER_OTLP_ENDPOINT` definido, o gateway também envia os rastros de execução para ferramentas OpenTelemetry como Jaeger, Grafana Tempo e Honeycomb. Veja detalhes dos testes, dos modelos TLA+ e dos rastros em [docs/development.md](docs/development.md). Agentes que vão mexer no código devem ler [AGENTS.md](AGENTS.md) e, para abrir uma issue ou um pull request, também [CONTRIBUTING.md](CONTRIBUTING.md). Agentes que vão configurar o Pots para alguém devem ler [docs/for-agents.md](docs/for-agents.md).

## Histórico de estrelas

<a href="https://www.star-history.com/#Crokily/pi-durable-bot&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date" />
    <img alt="Histórico de estrelas do pi-durable-bot" src="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date" width="100%" />
  </picture>
</a>

[![Presente no Open Source Alternatives](https://www.opensourcealternatives.to/badge-osa.svg)](https://www.opensourcealternatives.to)

## Feito com

- [pi-durable](https://github.com/earendil-works/pi) para executar agentes que retomam o trabalho após falhas
- [Chat SDK](https://chat-sdk.dev) para os adaptadores de canal
- A camada de modelos do [pi](https://github.com/earendil-works/pi) para logins, provedores e modelos locais
- [Effect](https://effect.website) para o núcleo do gateway e a linha de comando `pots`
- Jev, da [TypeSafe AI](https://typesafe.ai), um dos avaliadores disponíveis

## Contas oficiais

> [!WARNING]
> **Atenção: o Pots não tem moeda, token nem airdrop, e nunca terá.** Contas que se passam pelo Pots (como @potsdotsh no X) estão divulgando uma moeda chamada “$POTS”. Ela não é nossa. Não caia nesse golpe. Contas oficiais: [@PotsSh](https://x.com/PotsSh) e [@Crokily_](https://x.com/Crokily_).

Apoiar o Colin no [GitHub Sponsors](https://github.com/sponsors/Crokily) é a única maneira oficial de apoiar o Pots.

## Licença

MIT. O vídeo de demonstração, a trilha, as imagens do céu e o logo em [`docs/media`](docs/media) foram feitos para este projeto e têm a mesma licença.

No Windows, o Pots baixa o [UltraVNC](https://uvnc.com) 1.8.3.2 (GPL-3.0) de uvnc.eu na primeira vez em que um bot precisa dele. O Pots não o inclui no pacote.

A página que mostra a tela do computador inclui o [noVNC](https://github.com/novnc/noVNC) 1.7.0 em [`kit/desktop/novnc.js`](kit/desktop/novnc.js), sob a licença MPL 2.0, junto com o pako, sob a licença MIT. Os textos das licenças estão em [`kit/desktop/novnc/`](kit/desktop/novnc). O comando `node scripts/vendor-novnc.ts` gera esse arquivo a partir da versão publicada do noVNC.

---

Quer ver seu logo aqui? Escreva para <colin@pots.sh>.
