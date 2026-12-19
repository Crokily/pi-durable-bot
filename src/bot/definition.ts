import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Compaction, Thinking } from "../agent/agent.ts";
import type { JudgeSetting } from "../agent/judge.ts";
import { Effect, Schema } from "effect";
import type { ChannelConfig } from "../core/channel.ts";
import { socketAddress } from "../core/home.ts";
import { OUTAGE_LINES, type OutageKey, RETIRED_OUTAGE_LINES } from "../core/outage.ts";

/** bot.json: who the bot is and where it is. The agent may edit it; changes apply while running. */
export interface BotDefinition {
  name: string;
  /** "provider/modelId", any model pi can use. */
  model: string;
  thinking: Thinking;
  /** Who judges events that do not mention the bot: "off" (every event wakes it), a classifier "provider/modelId", or "main" (its own model). */
  judge: JudgeSetting;
  /**
   * The channel accounts. Each may have wakeFrom: the addresses of the people, places and threads whose events may wake
   * the bot there; the others' are only logged, as unlisted. Without it, everyone's may.
   */
  channels: ChannelConfig[];
  /**
   * The environment of the bot's screen, such as {"DISPLAY": ":99"}, which the screen tool runs with. The bot writes it
   * when it sets up or finds a desktop. Unset: the gateway's own screen variables.
   */
  screen?: Record<string, string>;
  /** The VNC server that shows the bot's screen on this computer, for desktop pages. The bot writes it when it sets one up. */
  vnc?: VncSetting;
  /**
   * What Pots posts for the bot where people wait on it while its model cannot answer, by key (OUTAGE_LINES), in the
   * language of the bot's people. A key it does not set keeps the English default.
   */
  outage?: Partial<Record<OutageKey, string>>;
  settings: BotSettings;
}

/** bot.json's vnc: a VNC server on this computer (127.0.0.1) and the file with its password. */
export interface VncSetting {
  port: number;
  /**
   * KEY=value lines with VNC_PASSWORD, and VNC_USER for a server that signs in a user (macOS), or a password file as vncpasswd writes it. A bare file name is in the secrets
   * folder; a path may start with ~/. Unset: the server asks for no password.
   */
  passwordFile?: string;
  /** On macOS, also use the Mac login for screen commands when the Mac is locked. Off unless the person opts in. */
  unlock?: boolean;
}

interface BotSettings {
  /** Wait this long after the last event in a place before deciding on a wake. */
  debounceMs: number;
  /** Never wait longer than this after the first event. */
  debounceMaxMs: number;
  /** The judge wakes the bot when both answers are at least this probable. */
  judgeThreshold: number;
  /** How many of the place's own messages the judge sees, each with its thread, at most. */
  judgeContextMessages: number;
  /** pi-durable compaction, the fallback when the agent does not turn the page. Unset values fit the model's context window. */
  compaction: Compaction;
  /** How many children may work at once. At the cap, the task tool says so and lists them. */
  maxChildren: number;
  /** The memory, as Claude Code's autoMemoryEnabled: false, no memory section, no extraction, no tidy and no age note. */
  autoMemory: boolean;
  /** The extraction pass after each run of the main agent, which saves what the run showed. */
  memoryExtraction: boolean;
  /** The tidy: at most once a day, after 5 memory changes, it deletes expired and duplicate memories, shortens long index lines and corrects contradictions. */
  memoryTidy: boolean;
}

const DEFAULT_SETTINGS: BotSettings = {
  debounceMs: 3_000,
  debounceMaxMs: 20_000,
  judgeThreshold: 0.35,
  judgeContextMessages: 20,
  compaction: {},
  maxChildren: 50,
  autoMemory: true,
  memoryExtraction: false,
  memoryTidy: true,
};

export const DEFAULT_MODEL = "openai/gpt-6.2-sol";
/** No judge: every message that does not mention the bot comes to it, and it decides itself. */
export const DEFAULT_JUDGE: JudgeSetting = "off";

export function botPaths(dir: string) {
  return {
    dir,
    definition: join(dir, "bot.json"),
    definitionError: join(dir, "bot.json.error"),
    agents: join(dir, "AGENTS.md"),
    responsibilities: join(dir, "responsibilities.md"),
    notes: join(dir, "notes.md"),
    workspace: join(dir, "workspace"),
    /** Where the gateway saves the files of messages people sent, one folder per message; it deletes them 30 days later. */
    files: join(dir, "files", "tmp"),
    db: join(dir, "bot.sqlite"),
    /** The bot's memory: one markdown file per memory, and MEMORY.md, their index. */
    memory: join(dir, "memory"),
    socket: controlAddress(dir),
    crashAfterSend: join(dir, "crash-after-send"),
    crashAfterWake: join(dir, "crash-after-wake"),
    crashAfterChildStop: join(dir, "crash-after-child-stop"),
    crashBeforeChildFailure: join(dir, "crash-before-child-failure"),
    crashAfterChildFailure: join(dir, "crash-after-child-failure"),
    holdChildKeep: join(dir, "hold-child-keep"),
    holdAfterChildStop: join(dir, "hold-after-child-stop"),
    holdChildStart: join(dir, "hold-child-start"),
    crashBeforeMemoryPass: join(dir, "crash-before-memory-pass"),
    crashAfterModelBack: join(dir, "crash-after-model-back"),
    crashAfterCommandMove: join(dir, "crash-after-command-move"),
    crashAfterCommandOutcome: join(dir, "crash-after-command-outcome"),
    failCommandEnd: join(dir, "fail-command-end"),
    breakCommandLog: join(dir, "break-command-log"),
    /** A note from pots init: the bot is woken with it at its first start, then the file is removed. */
    firstWake: join(dir, "first-wake.md"),
  };
}

export type BotPaths = ReturnType<typeof botPaths>;

/** The control endpoint of a bot: a Unix socket in its folder (or in the temporary directory for a deep one), or a named pipe on Windows. */
const controlAddress = (dir: string): string => socketAddress(dir, "control.sock");

/** A bot ID: lowercase letters, digits, "_" and "-". It names the bot's folder. */
export const BOT_ID = /^[a-z0-9][a-z0-9_-]*$/;

const PROVIDER_MODEL = /^[^/]+\/.+$/;
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** bot.json as a schema: the checks, the defaults and the types. */
const Definition = Schema.Struct({
  name: Schema.Trim.check(Schema.isNonEmpty()),
  model: Schema.String.check(Schema.isPattern(PROVIDER_MODEL)).pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_MODEL))),
  thinking: Schema.Literals(THINKING).pipe(Schema.withDecodingDefaultKey(Effect.succeed("medium" as const))),
  judge: Schema.String.check(Schema.makeFilter((judge) => judge === "main" || judge === "off" || PROVIDER_MODEL.test(judge))).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_JUDGE)),
  ),
  channels: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({
        id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
        type: Schema.String,
        wakeFrom: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
  screen: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  vnc: Schema.optionalKey(
    Schema.Struct({
      port: Schema.Finite.check(Schema.makeFilter((port) => Number.isInteger(port) && port >= 1 && port <= 65_535)),
      passwordFile: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
      unlock: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  outage: Schema.optionalKey(Schema.Record(Schema.String, Schema.String.check(Schema.isNonEmpty()))),
  settings: Schema.Struct({
    debounceMs: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.debounceMs))),
    debounceMaxMs: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.debounceMaxMs))),
    judgeThreshold: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.judgeThreshold))),
    judgeContextMessages: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.judgeContextMessages))),
    compaction: Schema.Struct({
      reserveTokens: Schema.optionalKey(Schema.Finite),
      keepRecentTokens: Schema.optionalKey(Schema.Finite),
      backgroundTokens: Schema.optionalKey(Schema.Finite),
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    maxChildren: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.maxChildren))),
    autoMemory: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.autoMemory))),
    memoryExtraction: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.memoryExtraction))),
    memoryTidy: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SETTINGS.memoryTidy))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

const validate = Schema.toStandardSchemaV1(Definition)["~standard"].validate;

/** The message for the first problem in bot.json, in the words people know from earlier versions. */
function problem(raw: unknown, issue: { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] | undefined }): string {
  const path = (issue.path ?? []).map((part) => (typeof part === "object" ? part.key : part));
  const channel = (raw as { channels?: { id?: unknown }[] }).channels?.[Number(path[1])];
  switch (path[0]) {
    case undefined:
      return `must be a JSON object: ${issue.message}`;
    case "name":
      return `"name" is required`;
    case "model":
      return `"model" must be "provider/modelId"`;
    case "judge":
      return `"judge" must be "main", "off" or "provider/modelId"`;
    case "screen":
      return `"screen" must be an object of environment variables with text values, such as {"DISPLAY": ":99"}`;
    case "vnc":
      return `"vnc" must be {"port": <the port of the VNC server on this computer>, "passwordFile": "<a file in the secrets folder>"}, such as {"port": 5900, "passwordFile": "vnc.env"}; optional "unlock" must be true or false`;
    case "thinking":
      return `"thinking" must be off, minimal, low, medium, high, xhigh or max`;
    case "outage":
      return `"outage" must be an object of texts, each one a line Pots posts for you while your model cannot answer: ${Object.keys(OUTAGE_LINES).join(", ")}`;
    case "channels":
      if (path.length === 1) return `"channels" must be a list`;
      if (path[2] === "type") return `channel ${String(channel?.id)} needs a "type"`;
      if (path[2] === "wakeFrom") return `channel ${String(channel?.id)}: "wakeFrom" must be a list of addresses, such as ["${String(channel?.id)}:@123456789"]`;
      return `every channel needs an "id" of lowercase letters, digits and dashes`;
    default:
      return `${path.join(".")}: ${issue.message}`;
  }
}

/** Fields of earlier versions that no longer count. A bot.json with them still loads, and the gateway says so. */
const RETIRED = ["childModel", "childThinking"] as const;

/** What to tell people about the retired fields this bot.json has; undefined when it has none. */
function retiredNotice(raw: unknown): string | undefined {
  const found = RETIRED.filter((field) => typeof raw === "object" && raw !== null && Object.hasOwn(raw, field));
  if (found.length === 0) return undefined;
  const names = found.map((field) => `"${field}"`).join(" and ");
  return (
    `${names} in bot.json ${found.length === 1 ? "is" : "are"} no longer used, and ignored: the main agent chooses each child's model and thinking level ` +
    `when it starts the child, and a child it starts without them has the bot's model and thinking xhigh. Remove ${found.length === 1 ? "it" : "them"} from bot.json.`
  );
}

/**
 * Read and check bot.json. Throws with a readable message when it is wrong. notice: what to tell people about fields
 * of earlier versions that it still has and that are ignored.
 */
export function readDefinition(file: string): { definition: BotDefinition; text: string; notice?: string } {
  const text = readFileSync(file, "utf8");
  const raw: unknown = JSON.parse(text);
  const result = validate(raw);
  if (result instanceof Promise) throw new Error(`${file}: could not be checked`);
  if (result.issues) throw new Error(`${file}: ${problem(raw, result.issues[0]!)}`);
  const decoded = result.value;
  const unknown = Object.keys(decoded.outage ?? {}).find((key) => !Object.hasOwn(OUTAGE_LINES, key) && !RETIRED_OUTAGE_LINES.includes(key));
  if (unknown !== undefined) throw new Error(`${file}: ${problem(raw, { message: `unknown line ${unknown}`, path: ["outage"] })}`);
  // Lines of earlier versions, which Pots no longer posts: dropped, and told.
  const retiredLines = Object.keys(decoded.outage ?? {}).filter((key) => RETIRED_OUTAGE_LINES.includes(key));
  const outage = decoded.outage === undefined ? undefined : Object.fromEntries(Object.entries(decoded.outage).filter(([key]) => !RETIRED_OUTAGE_LINES.includes(key)));
  const ids = new Set<string>();
  for (const channel of decoded.channels) {
    if (ids.has(channel.id)) throw new Error(`${file}: channel id ${channel.id} is used twice`);
    ids.add(channel.id);
    // An address starts with its channel account's ID; anything else never matches an event.
    const stranger = channel.wakeFrom?.find((address) => !address.startsWith(`${channel.id}:`) || address.length === channel.id.length + 1);
    if (stranger !== undefined) {
      throw new Error(
        `${file}: channel ${channel.id}: ${JSON.stringify(stranger)} in "wakeFrom" is not an address of this channel; use the address the log gives, such as "${channel.id}:@123456789"`,
      );
    }
  }
  const notices = [
    retiredNotice(raw),
    retiredLines.length === 0
      ? undefined
      : `${retiredLines.map((key) => `"${key}"`).join(" and ")} in bot.json's "outage" ${retiredLines.length === 1 ? "is" : "are"} no longer used, and ignored: Pots no longer posts ${retiredLines.length === 1 ? "that line" : "those lines"} (docs/when-the-model-cannot-answer.md has the lines it posts). Remove ${retiredLines.length === 1 ? "it" : "them"} from bot.json.`,
  ].filter((each) => each !== undefined);
  const notice = notices.length === 0 ? undefined : notices.join(" ");
  return {
    text,
    ...(notice === undefined ? {} : { notice }),
    definition: {
      name: decoded.name,
      model: decoded.model,
      thinking: decoded.thinking,
      judge: decoded.judge,
      channels: decoded.channels.map((channel) => ({ ...channel })),
      ...(decoded.screen === undefined ? {} : { screen: { ...decoded.screen } }),
      ...(decoded.vnc === undefined ? {} : { vnc: { ...decoded.vnc } }),
      ...(outage === undefined ? {} : { outage: outage as Partial<Record<OutageKey, string>> }),
      settings: { ...decoded.settings, compaction: { ...decoded.settings.compaction } },
    },
  };
}
