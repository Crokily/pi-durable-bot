# Rules for coding agents

Here to install or use Pots for someone, not to change its code? Read [docs/for-agents.md](docs/for-agents.md) instead.

Opening an issue or a pull request here? Read [CONTRIBUTING.md](CONTRIBUTING.md) first.

To prove a change works as a person sees it (a real gateway, real chat apps, browsers, evidence), use the verify-pots skill: [.agents/skills/verify-pots/SKILL.md](.agents/skills/verify-pots/SKILL.md).

1. Read `README.md` first. It explains what the bot is and how the layers fit together.
2. Keep the layers apart. Platform concepts (Slack `ts`, channel types, subtypes) stay inside `src/channels/<platform>/`. The other layers speak only in channel, place, thread, message and person, and addresses are opaque strings. A need that is not only one chat app's, such as who may wake the bot, is met once in the gateway core, not with settings of one channel.
3. Code gives mechanisms: receive, log, wake, send, schedule. Judgment belongs to the agent: whether to speak, where, when, and when to turn the page. Do not add a rule you would not tell a human coworker. Every event the bot receives is logged, at least who, where and when: code may decide not to wake the bot for it, but the bot can always find that it came.
4. Prefer code mode over new tools. The agent has `read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`, `send`, `react`, `call`, `task` (its children) and `codemode` (scripts that call the other tools and MCP servers), and writes the rest itself. Do not build a tool for what the agent already does with what it has: it was not trained on your tool, so it may keep its own way or get yours wrong. An app gets the agent's tools as they are (`GET /tools` and `POST /tools/call` on the bot's socket), so do not write a route for one either.
5. Never commit tokens, keys, personal data or runtime data. Runtime data lives in `~/.pots/`: bots in `bots/`, secrets in `secrets/`.
6. Before you push, run `npm run check`, the tests your change touches, and verify-pots on the feature you changed ([.agents/skills/verify-pots](.agents/skills/verify-pots/SKILL.md)). `node scripts/changes.ts origin/main` prints the tests CI runs for your change, and why. They can miss a test that starts `pots`, such as `test/gateway.behavior.test.ts`: pick those yourself. Do not run the full suite or `npm run tla` on a shared computer: main runs all tests after the merge, and CI runs the models you touch. See [docs/development.md](docs/development.md).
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

## Checks

A rule that a check enforces is here, with the past mistake the check catches. When you are corrected for a mistake that a rule here or above already names, make a check for it in the same change. The output of each check says what to do.

| Rule | Check | Past mistake it catches |
|---|---|---|
| Each TLA+ model holds, and keeps in step with the code it names | CI job `tla`; CI workflow `Spec`, `node scripts/spec.ts origin/main`, asks for a line `Spec-unchanged: <path>: <why>` when the model stays | #183 `6815794` and #232 `48cc3d0` changed `src/gateway/timers.ts` without `spec/Timers.tla` |
| A new test fails on the old code, or the reviewer knows why it does not | CI job `fails-on-base`; the reviewer, who did not write the change, accounts for each case not shown to fail | #241 `d181f35`: "does not wake for a small context" passed with the whole feature absent |
| Tests pass on Linux, macOS and Windows; a change that no code reads waits for none | CI jobs `changes` and `test`: `node scripts/changes.ts origin/main` says which, and why | #194 `a7a0e6f^` (a path split on `/`, run 49103438426), #228 `69151a1^` (`/bin/sh` with `ulimit`, run 49100901148); #239 `6897ff8` changed only the READMEs |
| A version goes out only when everything passed on the commit of main it releases | the Release workflow, job `candidate` | #160 (one-line install on macOS, run 48201528107), #296 (bot-led update on Windows, run 50554557284) |
| A test leaves no command of its bot running on Windows | `TestGateway.dispose` ends the gateway's process tree; `test/test-gateway.test.ts` | `b3b42c7` left one in 5 of 5 runs (run 50427570325); runs 49660036491, 50217274266 and 6 more failed on it |
| Code in `src/`, `scripts/` and `test/` has a comment only when it links its source; say the rest with a name, a type or a test | `npm run check`, `scripts/comments.ts` | `b3b42c7` had 6,737 comments |
| README.zh-CN.md and README.pt-BR.md say what README.md says, and only a release changes CHANGELOG.md | `npm run check` and CI job `changes`, with `node scripts/docs.ts` | #249 `26f34af`, #344 `fcbb918` and 4 more changed README.md alone; #316 `a23dbda`, #330 `45459f1` and 4 more |
| What a script or workflow decides, it says itself; the docs give the command | the same: no new line of AGENTS.md, CONTRIBUTING.md or docs/development.md names one outside a command | docs/development.md in #354 `3873301e`, #431 `3e341e35` and `756eee97`, #422 `65bcc89a` |
| A request to a chat app has a time limit | `src/core/request.ts` takes none without one; `npm run check`, `scripts/time-limits.ts`, refuses a bare `fetch` | in `4f1fd7c^` and `b3e7c73^` one held up a place's sends for 300 s |
| A test gives a slow computer the time of `test/support/limits.ts` | `test/support/patience.ts`; the same script | runs 50544358629, 51376112805 (a hook), 51213481372 |
| A test run or script leaves nothing in the system's temp folder | `test/support/environment.ts`, `ownTempFolder()`: its own temp folder, gone at the end; in CI on Linux and Windows, a run fails on anything new there | 12-27: 117 `pots-meeting-*`, `pots-install-*` of 0.5 GB a run, `tlc-*` of 3 GB |

## Code Review Rules

These need judgment: no check enforces them. Report as P1 a change that:

- puts a platform concept outside `src/channels/<platform>/`, or meets a need that is not only one chat app's with settings of one channel (rule 2);
- keeps an event out of the log (at least who, where and when), or decides in code what the agent should judge, such as whether, where or when to speak (rule 3);
- adds a tool or a `pots` command for what the agent already does with `bash` and code mode (rule 4);
- keeps a copy of what pi-durable keeps in Pots' own tables (rule 7);
- gives a `Spec-unchanged` or `Translations-unchanged` reason that does not hold;
- adds a test that passes or is skipped on the old code (the `fails-on-base` report) where it should fail there, such as the test of a fix. A test of a new module does not load there;
- has a test assert a ratio of two measured times, or an upper bound on one: a busy computer makes a wait longer, never shorter. Assert a lower bound from the schedule, measured from what started it: of two arrivals, the first can be the late one (#241, #265, runs 50296848076, 51750581059);
- promises more than the code does: an every, never, always or once that a case breaks (#334, #352), or a promise corrected in one place and left in another (#330, #335);
- takes an answer that Pots could not get for "no": a refused search read as no new mail (#187), a failed query as a missing task (#306), a lost answer as nothing sent (#329).
