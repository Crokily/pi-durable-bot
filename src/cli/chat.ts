import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { Console, Effect, Option } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { type RawStatus, type StatusFacts, statusFacts } from "../bot/status-facts.ts";
import { type TerminalLine as Line, TerminalDm, unanswered } from "../channels/terminal/dm.ts";
import { SECRETS_DIR } from "../core/home.ts";
import { botDir, control, controlAnswer, gatewayCall, resolveBot, userError } from "./control.ts";
import { openLink, qrCode } from "./page-link.ts";
import { words } from "./words.ts";

// pots chat: talk to a bot in this terminal. What you type goes into its terminal channel; what it sends there shows up
// here. The channel is a file, so messages wait while the bot is not running. When the bot asks for secrets, such as a
// chat app's tokens, they are typed here without being shown and go straight to the secrets folder.

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);
const bold = (text: string) => (process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text);

/** The terminal channel of a bot, or a failure that says how to add one. */
const terminalOf = (id: string) =>
  Effect.suspend(() => {
    const definition = JSON.parse(readFileSync(join(botDir(id), "bot.json"), "utf8")) as { name: string; channels: { id: string; type: string }[] };
    const channel = definition.channels.find((item) => item.type === "terminal");
    if (!channel) return Effect.fail(userError(`${id} has no terminal channel; add {"id": "terminal", "type": "terminal"} to "channels" in its bot.json`));
    const dm = new TerminalDm(botDir(id));
    return Effect.succeed({ name: definition.name, dm, address: `${channel.id}:@${dm.person}` });
  });

type Terminal = Effect.Success<ReturnType<typeof terminalOf>>;

function render(terminal: Terminal, line: Line): string | undefined {
  const w = words();
  const fromBot = line.person === "bot";
  const who = fromBot ? bold(terminal.name) : dim(w.you);
  if (line.type === "message") return `${who}: ${fromBot ? line.text : dim(line.text ?? "")}`;
  if (!fromBot) return undefined;
  if (line.type === "edit") return `${who} ${dim(w.edited)}: ${line.text}`;
  if (line.type === "reaction_added") return dim(w.reacted(terminal.name, line.emoji ?? ""));
  if (line.type === "delete") return dim(w.deleted(terminal.name));
  return undefined;
}

/** Write what the person typed for a request to its file in the secrets folder, and tell the bot which keys came. */
function answerSecret(terminal: Terminal, request: Line, values: Record<string, string>): string {
  const answer = terminal.dm.answerSecret(request.id, values, "pots chat", SECRETS_DIR);
  if (answer === "answered" || answer === "missing") return words().answeredElsewhere;
  return [answer.saved.length > 0 ? `wrote ${answer.saved.join(", ")} to ${answer.path}` : "", answer.skipped.length > 0 ? `skipped ${answer.skipped.join(", ")}` : ""].filter(Boolean).join("; ");
}

/** The bot's status, or undefined when it is not running. */
const statusOf = (id: string) => Effect.runPromise(control(id, "GET", "/status").pipe(Effect.map((status) => status as RawStatus | undefined), Effect.orElseSucceed(() => undefined)));

/** What the bot does now, as the chat page says it: work, a wait for its model, or nothing. */
const doing = (facts: StatusFacts) => (facts.waiting ? "waiting" : facts.busy ? "working" : "idle");

/** Talk until Ctrl+C or Ctrl+D. */
export const chatInteractive = (id: string) =>
  Effect.gen(function* () {
    const w = words();
    const terminal = yield* terminalOf(id);
    const start = terminal.dm.readFrom(0);
    for (const line of start.lines.slice(-12)) {
      const text = render(terminal, line);
      if (text) console.log(text);
    }
    terminal.dm.markShown(start.offset);
    const since = Date.now();
    if ((yield* Effect.promise(() => statusOf(id))) === undefined) console.log(dim(w.notRunning(terminal.name)));
    console.log(dim(w.talking(terminal.name)));
    yield* Effect.callback<void>((resume) => {
      // One readline at a time: the chat's, or a fresh one for each request for secrets, with its echo muted and no
      // history. A secret never shares the chat's half-typed text, its history or its deleted text (Ctrl+U, then Ctrl+Y).
      const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
      Object.defineProperty(muted, "columns", { get: () => process.stdout.columns });
      let replacing = false;
      const onClose = () => {
        if (!replacing) resume(Effect.void);
      };
      // While the bot works, the prompt says so, under the newest message, until it is done. Output that is not a
      // terminal cannot redraw a prompt: there it is said once, when the bot begins.
      let now: "idle" | "working" | "waiting" = "idle";
      const redraw = process.stdout.isTTY === true;
      const chatPrompt = () => (now === "working" && redraw ? `${dim(w.working(terminal.name))} > ` : "> ");
      const chatLine = (typed = "") => {
        const next = createInterface({ input: process.stdin, output: process.stdout, prompt: chatPrompt() });
        next.on("line", onChat).on("close", onClose);
        next.prompt();
        if (typed) next.write(typed);
        return next;
      };
      const secretLine = () =>
        createInterface({ input: process.stdin, output: muted, terminal: process.stdin.isTTY === true, historySize: 0 })
          .on("line", onSecret)
          .on("close", onClose);
      const replace = (make: () => Interface) => {
        replacing = true;
        rl.close();
        replacing = false;
        rl = make();
      };
      let offset = start.offset;
      let errorShown = since;
      const pending = unanswered(start.lines);
      let asking: { request: Line; keys: string[]; values: Record<string, string>; typed: string } | undefined;
      const showPrompt = () => {
        if (asking) process.stdout.write(`${asking.keys[0]}: `);
        else rl.prompt(true);
      };
      const print = (text: string) => {
        process.stdout.write("\r\x1b[2K");
        console.log(text);
        showPrompt();
      };
      const askNext = () => {
        const request = pending.shift();
        if (!request?.secret) return;
        asking = { request, keys: [...request.secret.keys], values: {}, typed: asking?.typed ?? rl.line };
        replace(secretLine);
        print(dim(w.asksForSecrets(terminal.name, request.secret.keys.join(", "), join(SECRETS_DIR, request.secret.file))));
      };
      function onChat(input: string) {
        if (input.trim()) terminal.dm.say(input);
        rl.prompt();
      }
      function onSecret(input: string) {
        if (!asking) return;
        process.stdout.write("\n");
        const key = asking.keys.shift()!;
        if (input.trim()) asking.values[key] = input.trim();
        if (asking.keys.length > 0) return showPrompt();
        const done = asking;
        try {
          console.log(dim(answerSecret(terminal, done.request, done.values)));
        } catch (error) {
          console.log(w.couldNotSave(error instanceof Error ? error.message : String(error)));
        }
        if (pending.length > 0) return askNext();
        asking = undefined;
        replace(() => chatLine(done.typed));
      }
      let rl = chatLine();
      askNext();
      const watch = setInterval(() => {
        const next = terminal.dm.readFrom(offset);
        if (next.offset !== offset) terminal.dm.markShown(next.offset);
        offset = next.offset;
        for (const line of next.lines) {
          const text = line.person === "bot" ? render(terminal, line) : undefined;
          if (text) print(text);
        }
        // A request the chat page answered meanwhile is not asked here.
        for (const line of next.lines) {
          const at = line.answers === undefined ? -1 : pending.findIndex((request) => request.id === line.answers);
          if (at >= 0) pending.splice(at, 1);
        }
        pending.push(...unanswered(next.lines));
        if (!asking) askNext();
      }, 300);
      // The same facts as the chat page's status line: a model that does not answer is a wait, said once with why.
      let waitShown = "";
      let heldShown = "";
      let helpersShown = 0;
      const status = setInterval(() => {
        void statusOf(id).then((raw) => {
          const facts = statusFacts(raw);
          const next = doing(facts);
          if (next !== now) {
            now = next;
            if (redraw) {
              rl.setPrompt(chatPrompt());
              if (!asking) rl.prompt(true);
            } else if (now === "working") print(dim(w.working(terminal.name)));
          }
          const wait = facts.waiting?.cause ?? "";
          if (wait && wait !== waitShown) print(dim(w.waitingModel(terminal.name, wait)));
          waitShown = wait;
          const held = (facts.holds ?? []).map((hold) => `${hold.model}: ${hold.why}`).join("\n");
          if (held && held !== heldShown) for (const hold of facts.holds ?? []) print(dim(w.modelHeld(terminal.name, hold.model, hold.why)));
          heldShown = held;
          if ((facts.children ?? 0) !== helpersShown && facts.children) print(dim(w.helpers(terminal.name, facts.children)));
          helpersShown = facts.children ?? 0;
          if (facts.lastError && facts.lastError.at > errorShown) {
            errorShown = facts.lastError.at;
            print(w.couldNotWork(terminal.name, facts.lastError.error));
          }
        });
      }, 1_000);
      return Effect.sync(() => {
        clearInterval(watch);
        clearInterval(status);
        rl.close();
      });
    });
  });

/**
 * Print what the bot sent since pots chat last showed it, send one message, and print the bot's answers until it is done
 * working, or until the timeout. For scripts, tests, and a bot that passes messages for a new bot.
 */
const chatOnce = (id: string, text: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const terminal = yield* terminalOf(id);
    const earlier = terminal.dm.readFrom(terminal.dm.shownUntil());
    for (const line of earlier.lines.filter((item) => item.person === "bot")) {
      const shown = render(terminal, line);
      if (shown) console.log(shown);
    }
    let offset = earlier.offset;
    terminal.dm.markShown(offset);
    const since = Date.now();
    terminal.dm.say(text);
    const deadline = Date.now() + timeoutMs;
    let answered = false;
    let quietSince = 0;
    while (Date.now() < deadline) {
      yield* Effect.sleep("500 millis");
      const next = terminal.dm.readFrom(offset);
      if (next.offset !== offset) terminal.dm.markShown(next.offset);
      offset = next.offset;
      for (const line of next.lines.filter((item) => item.person === "bot")) {
        const shown = render(terminal, line);
        if (shown) console.log(shown);
        if (line.type === "message") answered = true;
      }
      const status = yield* Effect.promise(() => statusOf(id));
      if (status === undefined) return yield* Effect.fail(userError(`${terminal.name} is not running; the message waits in its terminal channel`));
      if (status.lastError && status.lastError.at > since) return yield* Effect.fail(userError(`${terminal.name} could not work: ${status.lastError.error}`));
      quietSince = status.busy ? 0 : quietSince || Date.now();
      if (answered && quietSince && Date.now() - quietSince > 2_000) return;
    }
    return yield* Effect.fail(userError(answered ? `${terminal.name} is still working` : `no answer within ${timeoutMs / 1000} seconds`));
  });

export const chatCommand = Command.make(
  "chat",
  {
    bot: Flag.String("bot").pipe(Flag.optional, Flag.withDescription("Which bot. Default: $POTS_BOT, or the only bot.")),
    message: Flag.String("message").pipe(Flag.withAlias("m"), Flag.optional, Flag.withDescription("Print what the bot sent since pots chat last showed it, send this, print the answer and leave.")),
    timeout: Flag.Int("timeout").pipe(Flag.withDefault(600), Flag.withDescription("With --message: seconds to wait for the answer.")),
    browser: Flag.Boolean("browser").pipe(Flag.withDefault(false), Flag.withDescription("Open the same chat on a page in this computer's browser.")),
    link: Flag.Boolean("link").pipe(Flag.withDefault(false), Flag.withDescription("Give a link to the same chat on a page, with a QR code, for your phone or another computer.")),
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      if (Option.isSome(input.message)) return yield* chatOnce(id, input.message.value, input.timeout * 1000);
      if (input.browser || input.link) return yield* chatPage(id, input.browser);
      yield* chatInteractive(id);
    }),
).pipe(Command.withDescription("Talk to a bot in this terminal, or on a page."));

/**
 * The chat page: a link made by the bot, opened in this computer's browser, or printed with a QR code for another
 * device; over the local network on the person's choice, when no link for another device can be made.
 */
const chatPage = (id: string, here: boolean) =>
  Effect.gen(function* () {
    const w = words();
    if (here) {
      const made = (yield* control(id, "POST", "/page/chat", { local: true })) as { url: string };
      openLink(made.url);
      return yield* Console.log(`${w.openingPage}\n${w.ifNotOpened(made.url)}`);
    }
    const addresses = yield* gatewayCall("GET", "/setup/address");
    const facts = addresses.ok ? (addresses.result as { via?: string; address?: string }) : {};
    if (facts.via === "quick-tunnel" && !facts.address) yield* Console.log(w.tunnelStarting);
    const answer = yield* controlAnswer(id, "POST", "/page/chat", { local: false });
    let made: { url: string; via: string; note?: string };
    if (answer.ok) made = answer.result as typeof made;
    else {
      // Over the local network only when no public address could be had, not when the bot does not run or said no.
      if (answer.code !== "address") return yield* Effect.fail(userError(answer.error));
      yield* Console.log(w.linkFailed(answer.error));
      if (process.stdin.isTTY !== true || !(yield* Prompt.run(Prompt.Confirm({ message: w.useLan, initial: false })))) return yield* Effect.fail(userError(answer.error));
      made = (yield* control(id, "POST", "/page/chat", { lan: true })) as typeof made;
    }
    if (made.via === "quick-tunnel" && made.note) yield* Console.log(made.note);
    yield* Console.log(`\n${w.chatOnDevice}\n  ${made.url}\n`);
    yield* Console.log(yield* Effect.promise(() => qrCode(made.url)));
    if (made.via === "lan" && made.note) yield* Console.log(made.note);
  });
