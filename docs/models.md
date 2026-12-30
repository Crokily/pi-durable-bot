# Choose the models

`pots init` sets up the model, and `pots login` signs in to others or adds keys, one after another, for every bot on the computer. Each bot's `bot.json` names its model and, if you want one, a judge, and you can change them at any time; edits apply within seconds. Logins, API keys and local endpoints are stored in pi's files in `~/.pi/agent/`, so the [pi](https://github.com/earendil-works/pi) command line, if you use it, shares them.

The bot's children, which do its longer work, have the bot's model unless it chooses another one for a child, by the work, with Pots' notes on the models signed in. When its setup is done, and you have two or more AIs signed in or a coding agent's command line such as Claude Code or Codex, it asks you which you want for which work, and your answer comes first; sign in to those with `pots login` too.

| Field | What it does | Values |
|---|---|---|
| `model` | The agent that reads, thinks and acts | Any pi model as `provider/modelId`, for example `openai/gpt-6.2-sol` or `anthropic/claude-opus-5-6` |
| `thinking` | How hard the agent thinks. A level the model does not have becomes the nearest one it has, as in pi | `off`, `minimal`, `low`, `medium` (default), `high`, `xhigh`, `max` |
| `fallback` | The models to go on with while a usage limit is reached, in the order to try them; the bot goes back by itself. The conversation goes to their providers too ([when the model cannot answer](when-the-model-cannot-answer.md)) | none (default), or a list, each `"provider/modelId"` or `{"model": "provider/modelId", "thinking": "<level>"}`: `["anthropic/claude-opus-5-6", "openai-codex/gpt-6.2-sol"]` |
| `judge` | Decides which messages that do not mention the bot should wake it. `pots init` leaves it `off`; the bot sets up a decision model with you when it joins your chat app: one your login brings, else Jev 1.13 Free on OpenCode, which needs a free OpenCode account, else `main` | `off` (default): every message wakes the bot, and the agent decides<br>`provider/modelId` of a classifier: `typesafe/jev-latest`, `openrouter/typesafe/jev-1.14`, `opencode/jev-1.13-free`, `nace/drex-latest` (with the pi extension [drex-pi](https://github.com/nace-ai/drex-pi#the-classifier)), `openrouter/nace-ai/drex-max-v2`, or a llama.cpp model. Any classifier pi lists works, also one a pi extension brings; `pots login --list` shows the ones this computer can use, under "Judges"<br>`main`: the bot's own model judges, no extra account, but slower |

With `off`, each group of messages is a wake of the main model, which then decides. A fast classifier keeps the messages that are not for the bot away from it, and is cheaper and quicker than the main model: Jev answers in about 0.3 seconds. With `main`, each group of messages costs one short request to the main model before the bot hears of it.

**A network that needs a proxy.** Set it in the terminal before the install line or `pots init`, with your proxy's address: `export https_proxy=http://127.0.0.1:7890`, or in PowerShell `$env:https_proxy="http://127.0.0.1:7890"`. A background service does not get the variables of a terminal, so `pots init` and `pots login` write the proxy of theirs as `httpProxy` into pi's `~/.pi/agent/settings.json`. The gateway, for itself and the bots' commands, and the pi command line read it there. The address starts with `http://` or `https://`; SOCKS does not work.

When the terminal has no proxy and the settings of macOS or Windows have one, as the "System proxy" switch of Clash sets it, `pots init` and `pots login` show its address and ask whether Pots should use it too. With a yes, it goes into the same file. A setup script (PAC) is not read.

- To change the proxy, run `pots login` in a terminal that has the new one. To stop using it, take `httpProxy` out of that file and run `pots service restart`.
- `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` in the gateway's own environment come before `httpProxy`, as in pi. On Windows the service also gets the environment variables of your account: a proxy that is there is changed there (look for "environment variables" in the Start menu). pi has no setting for `NO_PROXY`: hosts that must not go through the proxy, other than this computer itself, need `NO_PROXY` in the environment of the service. The pi command line sends `localhost` through `httpProxy` too: for a local model there, set `NO_PROXY=localhost,127.0.0.1` in the shell you start it from.
- Model requests, MCP servers over HTTP and the chat apps that use fetch go through the proxy. Slack, Discord's gateway connection, Quick Tunnel links and what runs on this computer itself (`localhost`) do not.

The gateway also takes pi's `httpIdleTimeoutMs`.

Requests through OpenRouter, NVIDIA NIM and OpenCode name Pots (https://pots.sh) as the app, where pi would name itself; subscription logins send no such name.

**OpenAI-compatible and local endpoints** (Ollama, LM Studio, vLLM, a proxy): `pots init` and `pots login` add them for you. By hand, they go in pi's `~/.pi/agent/models.json` ([fields](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)):

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "compat": { "supportsDeveloperRole": false, "supportsReasoningEffort": false },
      "models": [{ "id": "qwen3:8b", "contextWindow": 32768 }]
    }
  }
}
```

Then set `"model": "ollama/qwen3:8b"`. The agent needs a model that calls tools well and a context window of 32K tokens or more. In our tests a 4B model judged well but was too small to do the work alone; use the largest model your machine runs well.

pi gives a model without a `cost` the price 0, so its requests that get no answer in time never make the bot stop to save money ([when the model cannot answer](when-the-model-cannot-answer.md)); give a paid endpoint its `cost`, in dollars per million tokens, as in pi's [fields](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md). A request fails when nothing comes for 5 minutes; a slow local model, which can take longer to read a long context, gets more with pi's setting `httpIdleTimeoutMs` in `~/.pi/agent/settings.json` (the gateway reads it when it starts).

**llama.cpp** can be both the agent and the judge. Start `llama-server` in router mode, then log in once with the pi command line: run `pi`, then `/login llama.cpp` ([guide](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/llama-cpp.md)). Its chat models appear as `llama.cpp/<model>`. For the judge, use a decision model such as [Kev-4B](https://huggingface.co/ggml-org/Kev-4B-GGUF) (3 GB), which answers through llama.cpp's `/v1/systemone`; any chat model also works as a judge.

```json
{ "model": "llama.cpp/<your chat model>", "judge": "llama.cpp/Kev-4B-Q4_K_M" }
```

**Providers from pi extensions.** A pi extension can bring a model provider, such as [pi-claude-code](https://github.com/earendil-works/pi-claude-code), which uses a Claude Pro or Max subscription through the Claude Code CLI. Pots loads no pi extension that pi itself has installed. It loads only the extensions in `"extensions"` in `~/.pots/settings.json`, as pi's `-e` takes them: paths, relative to `~/.pots`, or package sources. From them it takes only their providers, for every bot on the computer; their tools and commands are for pi's own sessions. For example, after `git clone https://github.com/earendil-works/pi-claude-code ~/.pots/extensions/pi-claude-code` and `claude auth login`:

```json
{ "extensions": ["./extensions/pi-claude-code"] }
```

Then `pots login --list` shows the `claude-code/...` models, and a bot uses one as `"model": "claude-code/claude-sonnet-5-5"`. A running gateway loads an extension added to the list within a few seconds. One taken out of the list or changed stays as it was loaded until `pots service restart`.

**Gemini with a Google AI Pro or Ultra subscription.** Run bots on Gemini 4 Neon and the rest of the Google plan you already pay for, with no API key. `pots login` → "Google AI Pro or Ultra (Gemini, through Antigravity)". It adds the pi extension [pi-agy](https://github.com/Crokily/pi-agy) (`npm:@pots/pi-agy`) to `"extensions"`, installs Google's Antigravity CLI (`agy`) with Google's own install script when it is missing, and signs in with Antigravity's own sign-in. Then a bot uses `"model": "agy/gemini-4-neon"`, or Carbon, Helium, an Orchestrator or a Claude model the account has. Each run of the bot is a turn of Google's own agent through `agy acp`, as Antigravity's terms allow: AGY's own tools do files, commands and web search, and the bot's other tools reach it over MCP. Antigravity's AI credits must stay off; pi-agy does not run while they are on. It is about twice as fast as pi-antigravity-acp-provider on the same task, and one `agy` process serves every bot. The [pi-agy README](https://github.com/Crokily/pi-agy#readme) has the numbers and the details.

**pi's own Google AI Ultra login is not offered.** pi can sign in to a Google AI Ultra plan with pi's own Google client. Google approved that client for pi only, and allows the plan only in the apps it lists, which do not include Pots: it may take away the plan's access in other apps for good. So `pots init`, `pots login` and the login page leave this login out, and Pots' notes on models leave out its models. For Gemini on a Google AI subscription, use pi-agy, above.

**Images.** A bot makes and edits images in `codemode` scripts with `models.generateImages()`; `models.getAvailableOfType("image")` lists the image models it can use. With the ChatGPT subscription signed in to pi (`openai-codex`), that is `openai-codex/gpt-image-2`, through the same endpoint the Codex CLI uses, on the subscription's Codex usage. ChatGPT decides which accounts may: when it answers 403, the Codex CLI's own image tool is refused too. OpenRouter's image models work with an OpenRouter key.
