# Rules for coding agents

Here to install or use Pots for someone, not to change its code? Read [docs/for-agents.md](docs/for-agents.md) instead.

Opening an issue or a pull request here? Read [CONTRIBUTING.md](CONTRIBUTING.md) first.

1. Read `README.md` first. It explains what the bot is and how the layers fit together.
2. Keep the layers apart. Platform concepts (Slack `ts`, channel types, subtypes) stay inside `src/channels/<platform>/`. The other layers speak only in channel, place, thread, message and person, and addresses are opaque strings. A need that is not only one chat app's, such as who may wake the bot, is met once in the gateway core, not with settings of one channel.
3. Code gives mechanisms: receive, log, wake, send, schedule. Judgment belongs to the agent: whether to speak, where, when, and when to turn the page. Do not add a rule you would not tell a human coworker. Every event the bot receives is logged, at least who, where and when: code may decide not to wake the bot for it, but the bot can always find that it came.
4. Prefer code mode over new tools. The agent has `read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`, `send`, `react`, `call`, `task` (its children) and `codemode` (scripts that call the other tools and MCP servers), and writes the rest itself. Do not build a tool for what the agent already does with what it has: it was not trained on your tool, so it may keep its own way or get yours wrong.
5. Never commit tokens, keys, personal data or runtime data. Runtime data lives in `~/.pots/`: bots in `bots/`, secrets in `secrets/`.
6. Run `npm run check` and `npm test` before you commit. When you change the inbox, the waker, the outbox, the timers or how a run waits for a model that fails, also run `npm run tla` and keep `spec/` in step with the code. See [docs/development.md](docs/development.md).
7. What pi-durable keeps (conversations, submissions, tasks, children) is stored only there: do not keep a copy of it in Pots' own tables in `bot.sqlite`. When a change of that state must reach the agent, make both in one pi-durable commit, with a request ID made from a durable ID. A table of ours for what only people see, such as `bot_working` for the typing indicator, is fine.

## Principles

They hold for every design, prompt text and change, as the rules above do.

1. Pots is for strong models: general, flexible and powerful, not rigid. "我们这个项目本来就不适合低智力的模型使用…通用，不死板，灵活，又强大"
2. Do not solve a case by adding a rule for it. Give enough context and tools, and let the model's intelligence do it. "agent 的智能，不能靠想到一个场景加一个规则来解决，要靠提供足够的上下文/工具，充分发挥模型智能性让它自己去做某件事"
3. Say what to do, not how. Detailed how-to rules limit a strong model, in our own work and in Pots' prompts. "现在的高智力模型，你叫他做事就行了，不要给他详细的规则告他咋做咋做，只会限制模型发挥的。要避免，既要在我们工作中避免，也要在 pots 的内置提示词里让 agent 避免"
4. Give normal, sufficient, structured context. Do not trim it to fix a case. "提供正常且充足的上下文，就能通用地解决问题而不局限"; "有没有可能是给的上下文缺乏结构等信息，导致混乱的？"
5. Do not rebuild what already exists, and do not ship commands of our own that the model was not trained on. "别又是人家已经有的，我们又重做一遍"; "自带一个自己的命令不推荐…模型没训练到这些我们自己的命令，不好用"
6. A prompt says only what must be said. A longer prompt limits the model and can mislead it. "提示词越复杂反而越限制模型智力并增加误导的可能性…除非是啥必须说的"
7. Chat channels are the agent's tools. It picks the right action itself, without extra code or rules. "把聊天渠道当 agent 的工具来用，agent 会自己用合适的操作，而不是加代码加规则"
8. Give the agent the context a human coworker would have, instead of thinking up more cases. Then its judgment is close to a person's, and its mistakes are ones a person could make. "这道题的解法不应该是进一步思考各个场景，而是进一步完善上下文，尽可能把人类同等的上下文给到pots，这样pots大概率判断效果和人类相似，就算犯错了，也大概是人类有可能犯的错误"
9. Before you fix a problem, find where its cause is. If the cause is in the design, or deeper still, fix it at its root; a patch in the code would only hide it. If the design is right and only the code is wrong, fix the code. "如果错是根源上的，设计上的，那就应该从设计上解决，而不是打补丁，如果设计上没有问题，那才该从下方进行修补。如果无论什么情况都只是发现一个问题补这个问题，那这个产品从根上就会是个很烂的产品"

## Code Review Rules

Report as P1 a change that:

- puts a platform concept outside `src/channels/<platform>/`, or meets a need that is not only one chat app's with settings of one channel (rule 2);
- keeps an event out of the log (at least who, where and when), or decides in code what the agent should judge, such as whether, where or when to speak (rule 3);
- adds a tool or a `pots` command for what the agent already does with `bash` and code mode (rule 4);
- changes the inbox, the waker, the outbox, the timers or how a run waits for a model that fails without `spec/` in step (rule 6);
- keeps a copy of what pi-durable keeps in Pots' own tables (rule 7).
