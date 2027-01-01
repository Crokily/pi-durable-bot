import { readFileSync } from "node:fs";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { nameProblem } from "../gateway/routines.ts";
import { commandChild, control, otherCaller, printResult, resolveBot, userError } from "./control.ts";

const bot = Flag.String("bot").pipe(Flag.optional, Flag.withDescription("Which bot. Default: $POTS_BOT, or the only bot."));

const textOrStdin = (value: string) => (value === "-" ? readFileSync(0, "utf8") : value);

const send = Command.make(
  "send",
  {
    to: Argument.String("address").pipe(Argument.withDescription("A place, thread, message (reply in its thread) or person (DM).")),
    text: Argument.String("text").pipe(Argument.withDescription('The text, or "-" to read it from standard input.')),
    id: Flag.String("id").pipe(Flag.optional, Flag.withDescription("A send ID. A message with the same ID is sent once.")),
    choice: Flag.String("choice").pipe(
      Flag.atLeast(0),
      Flag.withDescription("A short answer, as a button under the message, or in a numbered list where the chat app shows no buttons. Give one --choice for each."),
    ),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      const body = {
        to: input.to,
        text: textOrStdin(input.text),
        ...(Option.isSome(input.id) ? { id: input.id.value } : {}),
        ...(input.choice.length ? { choices: input.choice } : {}),
      };
      yield* printResult(yield* control(id, "POST", "/send", body));
    }),
).pipe(Command.withDescription("Send a message."));

const react = Command.make(
  "react",
  {
    message: Argument.String("message").pipe(Argument.withDescription("A message address.")),
    emoji: Argument.String("emoji"),
    remove: Flag.Boolean("remove").pipe(Flag.withDefault(false)),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      yield* printResult(yield* control(id, "POST", "/react", { message: input.message, emoji: input.emoji, remove: input.remove }));
    }),
).pipe(Command.withDescription("Add or remove a reaction."));

const call = Command.make(
  "call",
  {
    channel: Argument.String("channel").pipe(Argument.withDescription("A channel account ID from bot.json, for example slack.")),
    method: Argument.String("method").pipe(Argument.withDescription("A platform API method.")),
    params: Argument.String("params").pipe(Argument.withDescription('JSON params, or "-" to read them from standard input.'), Argument.optional),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      const params = yield* Effect.try({
        try: () => (Option.isSome(input.params) ? JSON.parse(textOrStdin(input.params.value)) : {}),
        catch: () => userError("params must be JSON"),
      });
      yield* printResult(yield* control(id, "POST", "/call", { channel: input.channel, method: input.method, params }));
    }),
).pipe(Command.withDescription("Call a platform API method. The token stays in the gateway."));

const wake = Command.make(
  "wake",
  {
    in: Flag.String("in").pipe(Flag.optional, Flag.withDescription("After this long: 90s, 30m, 2h, 1d.")),
    at: Flag.String("at").pipe(Flag.optional, Flag.withDescription('At this local time, for example "2026-10-28 09:00", or Unix ms.')),
    note: Flag.String("note").pipe(Flag.withDefault(""), Flag.withDescription("What the wake is for.")),
    from: Flag.String("from").pipe(
      Flag.optional,
      Flag.withDescription(
        'Where the wake comes from: a short name of the script or command that sets it (letters, digits, "-" and "_"). Default: $POTS_FROM; to another bot, the ID of the bot that sets it.',
      ),
    ),
    id: Flag.String("id").pipe(Flag.optional, Flag.withDescription("A wake ID. A second wake with the same ID gives back the first and sets none.")),
    list: Flag.Boolean("list").pipe(Flag.withDefault(false), Flag.withDescription("List the pending wakes.")),
    cancel: Flag.Int("cancel").pipe(Flag.optional, Flag.withDescription("Cancel the pending wake with this ID.")),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      if (input.list) return yield* printResult(yield* control(id, "GET", "/wakes"));
      if (Option.isSome(input.cancel)) return yield* printResult(yield* control(id, "POST", "/wakes/cancel", { id: input.cancel.value }));
      const at = Option.isSome(input.in) ? Date.now() + (yield* duration(input.in.value)) : Option.isSome(input.at) ? yield* time(input.at.value) : Date.now();
      const caller = otherCaller(id);
      const callerSource = caller && caller !== "pages" && !nameProblem(caller, "--from") ? caller : undefined;
      const from = Option.getOrUndefined(input.from) ?? (process.env.POTS_FROM || callerSource);
      const child = commandChild(id);
      const body = { at, note: input.note, ...(from ? { from } : {}), ...(child ? { child } : {}), ...(Option.isSome(input.id) ? { id: input.id.value } : {}) };
      yield* printResult(yield* control(id, "POST", "/wake", body));
    }),
).pipe(Command.withDescription("Set a timed wake. With no time, the bot is woken now."));

const context = Command.make("context", { bot }, (input) =>
  Effect.gen(function* () {
    const id = yield* resolveBot(input.bot);
    yield* printResult(yield* control(id, "GET", "/context"));
  }),
).pipe(Command.withDescription("How much of the context window the conversation uses."));

const turnPage = Command.make("turn-page", { bot }, (input) =>
  Effect.gen(function* () {
    const id = yield* resolveBot(input.bot);
    yield* printResult(yield* control(id, "POST", "/turn-page"));
  }),
).pipe(Command.withDescription("Start a fresh context, which begins with notes.md."));

const children = Command.make(
  "children",
  {
    stop: Flag.String("stop").pipe(Flag.optional, Flag.withDescription("Stop the child with this ID, what it runs and the children it started. In a child's commands, only a child it started.")),
    all: Flag.Boolean("stop-all").pipe(Flag.withDefault(false), Flag.withDescription("Stop every child; in a child's commands, every child it started.")),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      const stopping = input.all || Option.isSome(input.stop);
      if (stopping && process.env.POTS_CHILD && otherCaller(id))
        return yield* Effect.fail(userError(`a child stops only children it started, in its own bot (${process.env.POTS_BOT}); not in ${id}`));
      const child = commandChild(id);
      const by = child ? { by: child } : {};
      if (input.all) return yield* printResult(yield* control(id, "POST", "/children/stop", { all: true, ...by }));
      if (Option.isSome(input.stop)) return yield* printResult(yield* control(id, "POST", "/children/stop", { id: input.stop.value, ...by }));
      const result = (yield* control(id, "GET", "/children")) as { text: string };
      yield* printResult(result.text);
    }),
).pipe(Command.withDescription("List the bot's children, started by its main agent or its routines, with each one's thinking level, the model it chose for it, and what each one that works does now, or stop one or all."));

const routineAdd = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(Argument.withDescription('A short name: letters, digits, "-" and "_". A routine with this name is replaced.')),
    every: Flag.String("every").pipe(Flag.optional, Flag.withDescription("Repeat this often: 90s, 30m, 2h, 1d. The first time is one interval from now.")),
    cron: Flag.String("cron").pipe(Flag.optional, Flag.withDescription('A cron expression in this computer\'s time zone, for example "0 9 * * 1-5".')),
    note: Flag.String("note").pipe(Flag.optional, Flag.withDescription("Wake the bot with this note.")),
    run: Flag.String("run").pipe(
      Flag.optional,
      Flag.withDescription("Run this command in the bot's shell, with POTS_FROM set to the routine's name. It decides itself whether to wake the bot."),
    ),
    child: Flag.String("child").pipe(
      Flag.optional,
      Flag.withDescription("Start a child with this brief, without waking the bot. The child decides itself whether to wake the bot."),
    ),
    model: Flag.String("model").pipe(Flag.optional, Flag.withDescription('For --child: the child\'s model, "provider/modelId". Default: the bot\'s model.')),
    thinking: Flag.String("thinking").pipe(
      Flag.optional,
      Flag.withDescription("For --child: the child's thinking level: off, minimal, low, medium, high, xhigh or max. Default: xhigh."),
    ),
    timeout: Flag.String("timeout").pipe(Flag.optional, Flag.withDescription("For --run: stop the command and what it started after this long. Default: 10m.")),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      const body: Record<string, unknown> = { name: input.name };
      if (Option.isSome(input.every)) body.every = yield* duration(input.every.value);
      if (Option.isSome(input.cron)) body.cron = input.cron.value;
      if (Option.isSome(input.note)) body.note = input.note.value;
      if (Option.isSome(input.run)) body.run = input.run.value;
      if (Option.isSome(input.child)) body.child = input.child.value;
      if (Option.isSome(input.model)) body.model = input.model.value;
      if (Option.isSome(input.thinking)) body.thinking = input.thinking.value;
      if (Option.isSome(input.timeout)) body.timeout = yield* duration(input.timeout.value);
      yield* printResult(yield* control(id, "POST", "/routines/add", body));
    }),
).pipe(Command.withDescription("Add a routine: a note that wakes the bot, a command that runs, or a child that starts, at each time of its schedule."));

const routineList = Command.make("list", { bot }, (input) =>
  Effect.gen(function* () {
    const id = yield* resolveBot(input.bot);
    const result = (yield* control(id, "GET", "/routines")) as { text: string };
    yield* printResult(result.text);
  }),
).pipe(Command.withDescription("List the routines, with each one's next time and last run."));

const routineRemove = Command.make("remove", { name: Argument.String("name"), bot }, (input) =>
  Effect.gen(function* () {
    const id = yield* resolveBot(input.bot);
    yield* printResult(yield* control(id, "POST", "/routines/remove", { name: input.name }));
  }),
).pipe(Command.withDescription("Remove a routine. A command of it that runs now goes on until it ends."));

const routine = Command.make("routine").pipe(
  Command.withDescription("Repeating work: a note that wakes the bot, a command that runs, or a child that starts, on a schedule."),
  Command.withSubcommands([routineAdd, routineList, routineRemove]),
);

const formAdd = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(Argument.withDescription('A short name: letters, digits, "-" and "_". A form with this name is replaced.')),
    form: Argument.String("form").pipe(
      Argument.withDescription('The form as JSON, or "-" to read it from standard input: a Slack view of type modal, or a Discord modal\'s data (title, components).'),
    ),
    bot,
  },
  (input) =>
    Effect.gen(function* () {
      const id = yield* resolveBot(input.bot);
      const form = yield* Effect.try({ try: () => JSON.parse(textOrStdin(input.form)) as unknown, catch: () => userError("the form must be JSON") });
      yield* printResult(yield* control(id, "POST", "/forms/add", { name: input.name, form }));
    }),
).pipe(Command.withDescription("Store a form. A button whose ID is form:<name> or form:<name>:<extra> opens it at once; the submission wakes the bot."));

const formList = Command.make("list", { bot }, (input) =>
  Effect.gen(function* () {
    const id = yield* resolveBot(input.bot);
    const result = (yield* control(id, "GET", "/forms")) as { text: string };
    yield* printResult(result.text);
  }),
).pipe(Command.withDescription("List the stored forms."));

const formRemove = Command.make("remove", { name: Argument.String("name"), bot }, (input) =>
  Effect.gen(function* () {
    const id = yield* resolveBot(input.bot);
    yield* printResult(yield* control(id, "POST", "/forms/remove", { name: input.name }));
  }),
).pipe(Command.withDescription("Remove a form. A button for it then acts as any other button."));

const form = Command.make("form").pipe(
  Command.withDescription("Forms (Slack and Discord) that a button opens at once, in the platform's own format."),
  Command.withSubcommands([formAdd, formList, formRemove]),
);

export const agentCommands = [send, react, call, wake, routine, form, context, turnPage, children] as const;

function duration(text: string) {
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(text.trim());
  if (!match) return Effect.fail(userError(`bad duration ${JSON.stringify(text)}; use for example 90s, 30m, 2h or 1d`));
  return Effect.succeed(Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "s" | "m" | "h" | "d"]);
}

const AT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function atTime(text: string): number {
  const at = AT.exec(text);
  if (!at) return Number.NaN;
  const [year, month, day, hour, minute, second] = at.slice(1, 7).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
  const [ms, zone] = [Number((at[7] ?? "").padEnd(3, "0").slice(0, 3)), at[8]];
  const date = new Date(0);
  if (zone === undefined) {
    date.setFullYear(year, month - 1, day);
    date.setHours(hour, minute, second, ms);
  } else {
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, ms);
  }
  const named = zone === undefined ? [date.getFullYear(), date.getMonth(), date.getDate()] : [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()];
  if (named[0] !== year || named[1] !== month - 1 || named[2] !== day || hour > 23 || minute > 59 || second > 59) return Number.NaN;
  const offset = zone === undefined || zone === "Z" ? 0 : (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2))) * 60_000;
  return date.getTime() - offset;
}

function time(text: string) {
  const value = /^\d{12,}$/.test(text) ? Number(text) : atTime(text.trim());
  if (!Number.isFinite(value)) return Effect.fail(userError(`bad time ${JSON.stringify(text)}; use for example "2026-10-28 09:00" (local time) or Unix ms`));
  return Effect.succeed(value);
}
