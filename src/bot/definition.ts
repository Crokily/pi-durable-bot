import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Compaction, Thinking } from "../agent/agent.ts";
import type { JudgeSetting } from "../agent/judge.ts";
import { Effect, Schema } from "effect";
import type { ChannelConfig } from "../core/channel.ts";
import { socketAddress } from "../core/home.ts";
import { OUTAGE_LINES, type OutageKey, RETIRED_OUTAGE_LINES } from "../core/outage.ts";

export interface FallbackModel {
  model: string;
  thinking?: Thinking;
}

export interface BotDefinition {
  name: string;
  model: string;
  thinking: Thinking;
  fallback?: FallbackModel[];
  judge: JudgeSetting;
  channels: ChannelConfig[];
  screen?: Record<string, string>;
  vnc?: VncSetting;
  outage?: Partial<Record<OutageKey, string>>;
  settings: BotSettings;
}

export interface VncSetting {
  port: number;
  passwordFile?: string;
  unlock?: boolean;
}

interface BotSettings {
  debounceMs: number;
  debounceMaxMs: number;
  judgeThreshold: number;
  judgeContextMessages: number;
  compaction: Compaction;
  maxChildren: number;
  autoMemory: boolean;
  memoryExtraction: boolean;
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
    files: join(dir, "files", "tmp"),
    db: join(dir, "bot.sqlite"),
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
    firstWake: join(dir, "first-wake.md"),
  };
}

export type BotPaths = ReturnType<typeof botPaths>;

const controlAddress = (dir: string): string => socketAddress(dir, "control.sock");

export const BOT_ID = /^[a-z0-9][a-z0-9_-]*$/;

const PROVIDER_MODEL = /^[^/]+\/.+$/;
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const ModelRefString = Schema.String.check(Schema.isPattern(PROVIDER_MODEL));
const FallbackEntry = Schema.Union([
  ModelRefString,
  Schema.Struct({
    model: ModelRefString,
    thinking: Schema.optionalKey(Schema.Literals(THINKING)),
  }),
]);

const Definition = Schema.Struct({
  name: Schema.Trim.check(Schema.isNonEmpty()),
  model: ModelRefString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_MODEL))),
  thinking: Schema.Literals(THINKING).pipe(Schema.withDecodingDefaultKey(Effect.succeed("medium" as const))),
  fallback: Schema.optionalKey(Schema.Array(FallbackEntry)),
  judge: Schema.String.check(Schema.makeFilter((judge) => judge === "main" || judge === "off" || PROVIDER_MODEL.test(judge))).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_JUDGE)),
  ),
  channels: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({
        id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
        type: Schema.String,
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
    case "fallback": {
      if (path.length === 1) return `"fallback" must be a list of "provider/modelId" or {"model": "provider/modelId", "thinking": "<level>"}`;
      const entry = (raw as { fallback?: unknown[] }).fallback?.[Number(path[1])];
      if (typeof entry === "object" && entry !== null) {
        if (Object.hasOwn(entry, "thinking") && !(THINKING as readonly unknown[]).includes((entry as { thinking?: unknown }).thinking)) {
          return `"fallback" entry ${String(path[1])}: "thinking" must be off, minimal, low, medium, high, xhigh or max`;
        }
        return `"fallback" entry ${String(path[1])}: "model" must be "provider/modelId"`;
      }
      return `"fallback" entry ${String(path[1])} must be "provider/modelId" or {"model": "provider/modelId", "thinking": "<level>"}`;
    }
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
      return `every channel needs an "id" of lowercase letters, digits and dashes`;
    default:
      return `${path.join(".")}: ${issue.message}`;
  }
}

const RETIRED = ["childModel", "childThinking"] as const;

function retiredNotice(raw: unknown): string | undefined {
  const found = RETIRED.filter((field) => typeof raw === "object" && raw !== null && Object.hasOwn(raw, field));
  if (found.length === 0) return undefined;
  const names = found.map((field) => `"${field}"`).join(" and ");
  return (
    `${names} in bot.json ${found.length === 1 ? "is" : "are"} no longer used, and ignored: the main agent chooses each child's model and thinking level ` +
    `when it starts the child, and a child it starts without them has the bot's model and thinking xhigh. Remove ${found.length === 1 ? "it" : "them"} from bot.json.`
  );
}

export function readDefinition(file: string): { definition: BotDefinition; text: string; notice?: string } {
  const text = readFileSync(file, "utf8");
  const raw: unknown = JSON.parse(text);
  const result = validate(raw);
  if (result instanceof Promise) throw new Error(`${file}: could not be checked`);
  if (result.issues) throw new Error(`${file}: ${problem(raw, result.issues[0]!)}`);
  const decoded = result.value;
  const unknown = Object.keys(decoded.outage ?? {}).find((key) => !Object.hasOwn(OUTAGE_LINES, key) && !RETIRED_OUTAGE_LINES.includes(key));
  if (unknown !== undefined) throw new Error(`${file}: ${problem(raw, { message: `unknown line ${unknown}`, path: ["outage"] })}`);
  const retiredLines = Object.keys(decoded.outage ?? {}).filter((key) => RETIRED_OUTAGE_LINES.includes(key));
  const outage = decoded.outage === undefined ? undefined : Object.fromEntries(Object.entries(decoded.outage).filter(([key]) => !RETIRED_OUTAGE_LINES.includes(key)));
  const ids = new Set<string>();
  for (const channel of decoded.channels) {
    if (ids.has(channel.id)) throw new Error(`${file}: channel id ${channel.id} is used twice`);
    ids.add(channel.id);
  }
  const notices = [
    retiredNotice(raw),
    retiredLines.length === 0
      ? undefined
      : `${retiredLines.map((key) => `"${key}"`).join(" and ")} in bot.json's "outage" ${retiredLines.length === 1 ? "is" : "are"} no longer used, and ignored: Pots no longer posts ${retiredLines.length === 1 ? "that line" : "those lines"} (docs/when-the-model-cannot-answer.md has the lines it posts). Remove ${retiredLines.length === 1 ? "it" : "them"} from bot.json.`,
  ].filter((each) => each !== undefined);
  const notice = notices.length === 0 ? undefined : notices.join(" ");
  const fallback = decoded.fallback?.map((entry): FallbackModel =>
    typeof entry === "string" ? { model: entry } : { model: entry.model, ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }) },
  );
  return {
    text,
    ...(notice === undefined ? {} : { notice }),
    definition: {
      name: decoded.name,
      model: decoded.model,
      thinking: decoded.thinking,
      ...(fallback === undefined ? {} : { fallback }),
      judge: decoded.judge,
      channels: decoded.channels.map((channel) => ({ ...channel })),
      ...(decoded.screen === undefined ? {} : { screen: { ...decoded.screen } }),
      ...(decoded.vnc === undefined ? {} : { vnc: { ...decoded.vnc } }),
      ...(outage === undefined ? {} : { outage: outage as Partial<Record<OutageKey, string>> }),
      settings: { ...decoded.settings, compaction: { ...decoded.settings.compaction } },
    },
  };
}
