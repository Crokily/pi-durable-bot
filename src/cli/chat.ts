import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { Console, Effect, Option } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { type RawStatus, type StatusFacts, statusFacts } from "../bot/status-facts.ts";
import { type DmLine as Line, TerminalDm } from "../channels/terminal/dm.ts";
import { terminalChannel } from "../channels/terminal/index.ts";
import { SECRETS_DIR } from "../core/home.ts";
import type { Handover } from "../gateway/log.ts";
import { botDir, control, controlAnswer, gatewayCall, resolveBot, userError } from "./control.ts";
import { onceDownloaded, openLink, qrCode } from "./page-link.ts";
import { words } from "./words.ts";

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);
const bold = (text: string) => (process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text);

const terminalOf = (id: string) =>
  Effect.suspend(() => {
    const definition = JSON.parse(readFileSync(join(botDir(id), "bot.json"), "utf8")) as { name: string; channels: { id: string; type: string; dir?: unknown }[] };
    const channel = terminalChannel(botDir(id), definition.channels);
    if (!channel) return Effect.fail(userError(`${id} has no terminal channel; add {"id": "terminal", "type": "terminal"} to "channels" in its bot.json`));
    const dm = new TerminalDm(channel.dir);
    return Effect.succeed({ name: definition.name, dm, channel: channel.id });
  });

type Terminal = Effect.Success<ReturnType<typeof terminalOf>>;

function render(terminal: Terminal, line: Line): string | undefined {
  const w = words();
  const fromBot = line.from === "bot";
  const who = fromBot ? bold(terminal.name) : dim(w.you);
  if (line.answers) return dim(w.secretsAnswered(line.saved?.join(", ") ?? "", line.skipped?.join(", ") ?? "") || w.answeredElsewhere);
  if (line.type === "message") return `${who}: ${fromBot ? line.text : dim(line.text ?? "")}`;
  if (!fromBot) return undefined;
  if (line.type === "edit") return `${who} ${dim(w.edited)}: ${line.text}`;
  if (line.type === "reaction_added") return dim(w.reacted(terminal.name, line.emoji ?? ""));
  if (line.type === "delete") return dim(w.deleted(terminal.name));
  return undefined;
}

function answerSecret(terminal: Terminal, request: Line, values: Record<string, string>): string {
  const answer = terminal.dm.answerSecret(request.id, values, "pots chat", SECRETS_DIR);
  if (answer === "answered" || answer === "missing") return words().answeredElsewhere;
  return [answer.saved.length > 0 ? `wrote ${answer.saved.join(", ")} to ${answer.path}` : "", answer.skipped.length > 0 ? `skipped ${answer.skipped.join(", ")}` : ""].filter(Boolean).join("; ");
}

const answerId = (request: string) => `${request}-answer`;

const statusOf = (id: string) => Effect.runPromise(control(id, "GET", "/status").pipe(Effect.map((status) => status as RawStatus | undefined), Effect.orElseSucceed(() => undefined)));

const doing = (facts: StatusFacts) => (facts.waiting ? "waiting" : facts.busy ? "working" : "idle");

export const chatInteractive = (id: string) =>
  Effect.gen(function* () {
    const w = words();
    const terminal = yield* terminalOf(id);
    terminal.dm.recover();
    const start = terminal.dm.history(12);
    for (const line of start.lines) {
      const text = line.deleted ? dim(w.deleted(terminal.name)) : render(terminal, line);
      if (text) console.log(text);
    }
    terminal.dm.markShown(start.cursor);
    const since = Date.now();
    if ((yield* Effect.promise(() => statusOf(id))) === undefined) console.log(dim(w.notRunning(terminal.name)));
    console.log(dim(w.talking(terminal.name)));
    yield* Effect.callback<void>((resume) => {
      const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
      Object.defineProperty(muted, "columns", { get: () => process.stdout.columns });
      let replacing = false;
      const onClose = () => {
        if (!replacing) resume(Effect.void);
      };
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
      let cursor = start.cursor;
      let errorShown = since;
      const ownLines = new Set<string>();
      const failed = new Set<string>();
      let asking: { request: Line; keys: string[]; values: Record<string, string>; typed: string } | undefined;
      const pending = () => terminal.dm.openRequests().filter((request) => request.id !== asking?.request.id && !failed.has(request.id));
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
        const request = pending()[0];
        if (!request?.secret) return;
        asking = { request, keys: [...request.secret.keys], values: {}, typed: asking?.typed ?? rl.line };
        replace(secretLine);
        print(dim(w.asksForSecrets(terminal.name, request.secret.keys.join(", "), join(SECRETS_DIR, request.secret.file))));
      };
      const retire = () => {
        const done = asking!;
        asking = undefined;
        print(dim(w.answeredElsewhere));
        if (pending().length > 0) {
          asking = { ...done, keys: [], values: {} };
          askNext();
          return;
        }
        replace(() => chatLine(done.typed));
      };
      function onChat(input: string) {
        if (input.trim()) ownLines.add(terminal.dm.say(input).id);
        rl.prompt();
      }
      function onSecret(input: string) {
        if (!asking) return;
        process.stdout.write("\n");
        const key = asking.keys.shift()!;
        if (input.trim()) asking.values[key] = input.trim();
        if (asking.keys.length > 0) return showPrompt();
        const done = asking;
        ownLines.add(answerId(done.request.id));
        try {
          console.log(dim(answerSecret(terminal, done.request, done.values)));
        } catch (error) {
          failed.add(done.request.id);
          console.log(w.couldNotSave(error instanceof Error ? error.message : String(error)));
        }
        asking = { ...done, keys: [], values: {} };
        if (pending().length > 0) return askNext();
        asking = undefined;
        replace(() => chatLine(done.typed));
      }
      let rl = chatLine();
      askNext();
      const watch = setInterval(() => {
        if (!terminal.dm.changedSince(cursor)) return;
        const next = terminal.dm.read(cursor);
        if (next.cursor !== cursor) terminal.dm.markShown(next.cursor);
        cursor = next.cursor;
        for (const line of next.lines) {
          const text = ownLines.has(line.id) ? undefined : render(terminal, line);
          if (text) print(text);
        }
        if (asking && asking.keys.length > 0 && !terminal.dm.request(asking.request.id)) retire();
        else if (asking && asking.keys.length > 0 && terminal.dm.answered(asking.request.id)) retire();
        else if (!asking) askNext();
      }, 300);
      let waitShown = "";
      let heldShown = "";
      let helpersShown = 0;
      let brokenShown = "";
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
          const broken = facts.definitionError ?? "";
          if (broken && broken !== brokenShown) print(dim(w.brokenDefinition(terminal.name, broken)));
          brokenShown = broken;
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

const chatOnce = (id: string, text: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const terminal = yield* terminalOf(id);
    const sent = `m-${randomUUID()}`;
    const status = controlAnswer(id, "POST", "/status", { message: terminal.dm.messageAddress(terminal.channel, sent) });
    const before = yield* status;
    if (!before.ok && before.code === "old") return yield* Effect.fail(userError(`the Pots service that runs is older than this pots command and cannot tell when ${terminal.name} has a message, so nothing was sent: run pots service restart, then send it again`));
    const earlier = terminal.dm.read(terminal.dm.shownUntil());
    for (const line of earlier.lines.filter((item) => item.from === "bot")) {
      const shown = render(terminal, line);
      if (shown) console.log(shown);
    }
    let cursor = earlier.cursor;
    terminal.dm.markShown(cursor);
    const since = Date.now();
    terminal.dm.say(text, { id: sent });
    const deadline = Date.now() + timeoutMs;
    let answered = false;
    let quietSince = 0;
    while (Date.now() < deadline) {
      yield* Effect.sleep("500 millis");
      const next = terminal.dm.read(cursor);
      if (next.cursor !== cursor) terminal.dm.markShown(next.cursor);
      cursor = next.cursor;
      for (const line of next.lines.filter((item) => item.from === "bot")) {
        const shown = render(terminal, line);
        if (shown) console.log(shown);
        if (line.type === "message") answered = true;
      }
      const answer = yield* status;
      if (!answer.ok) return yield* Effect.fail(userError(answer.code === "unreachable" ? `${terminal.name} is not running; the message waits in its terminal channel` : answer.error));
      const { handover, ...facts } = answer.result as RawStatus & { handover: Handover };
      if (handover === "unlisted") return yield* Effect.fail(userError(`${terminal.name} does not wake for this message: wakeFrom of its terminal channel ${terminal.channel} in bot.json does not list ${terminal.dm.personAddress(terminal.channel)}, so the message is only logged`));
      const failed = statusFacts(facts).lastError;
      if (failed && failed.at > since) return yield* Effect.fail(userError(`${terminal.name} could not work: ${failed.error}`));
      quietSince = handover !== "handed over" || facts.busy ? 0 : quietSince || Date.now();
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

const chatPage = (id: string, here: boolean) =>
  Effect.gen(function* () {
    const w = words();
    if (here) {
      const made = (yield* control(id, "POST", "/page/chat", { local: true })) as { url: string };
      openLink(made.url);
      return yield* Console.log(`${w.openingChat}\n${w.ifNotOpened(made.url)}`);
    }
    const addresses = yield* gatewayCall("GET", "/setup/address");
    const facts = addresses.ok ? (addresses.result as { via?: string; address?: string }) : {};
    if (facts.via === "quick-tunnel" && !facts.address) yield* Console.log(w.tunnelStarting);
    const answer = yield* onceDownloaded(controlAnswer(id, "POST", "/page/chat", { local: false }));
    let made: { url: string; via: string };
    if (answer.ok) made = answer.result as typeof made;
    else {
      if (answer.code !== "address") return yield* Effect.fail(userError(answer.error));
      yield* Console.log(w.linkFailed(answer.error));
      if (process.stdin.isTTY !== true || !(yield* Prompt.run(Prompt.Confirm({ message: w.useLan, initial: false })))) return yield* Effect.fail(userError(answer.error));
      made = (yield* control(id, "POST", "/page/chat", { lan: true })) as typeof made;
    }
    if (made.via === "quick-tunnel") yield* Console.log(w.tunnelChatNote);
    yield* Console.log(`\n${w.chatOnDevice}\n  ${made.url}\n`);
    yield* Console.log(yield* Effect.promise(() => qrCode(made.url)));
    if (made.via === "lan") yield* Console.log(w.lanNote);
    if ("unconfirmed" in made) yield* Console.log(w.unconfirmedNote);
  });
