import {
  type AssistantMessage,
  type ClassifierAnswer,
  type ClassifierQuestion,
  getSupportedThinkingLevels,
  isContextOverflow,
  type JsonObject,
  type Models,
  type ProviderResponse,
} from "@earendil-works/pi-ai";
import { type Judge, type JudgeAnswer, type JudgeInput, JudgeRefused } from "../core/judge.ts";
import { requireModel } from "./models.ts";
import { oneOffSessionId } from "./session.ts";

/** bot.json "judge": the bot's own model, no judge, or a classifier model "provider/modelId". */
export type JudgeSetting = "main" | "off" | (string & {});

/**
 * The judge for events that do not mention the bot, or undefined for "off" (every such event wakes the bot).
 * A classifier ("typesafe/jev-latest", "llama.cpp/Kev-4B-Q4_K_M", ...) answers through pi's classify().
 * "main" asks the bot's own chat model, so no extra account is needed. Models are looked up for each judgment:
 * a judge that is not reachable now (a local server that is down) fails that judgment, and the events go to the bot.
 * A failure that asking again cannot change throws JudgeRefused.
 */
export function createJudge(setting: JudgeSetting, models: Models, mainModel: () => string): Judge | undefined {
  if (setting === "off") return undefined;
  if (setting === "main") return chatJudge(models, mainModel);
  return {
    async judge(input, trace) {
      const classifier = await requireModel(models, setting, (provider, id) => models.getModelOfType("classifier", provider, id));
      const responses: ProviderResponse[] = [];
      const result = await models.classify(classifier, judgeRequest(input), { onResponse: (response) => void responses.push(response), ...(trace ? { telemetry: trace } : {}) });
      if (result.stopReason !== "stop") {
        const message = result.errorMessage ?? result.stopReason;
        // isContextOverflow reads only these fields of a failed request.
        throw failure(message, isContextOverflow({ stopReason: "error", errorMessage: message, provider: result.provider } as AssistantMessage), responses.at(-1));
      }
      return { related: probability(result.answers.related), respond: probability(result.answers.respond) };
    },
  };
}

const CHAT_JUDGE_PROMPT = `You judge events in a team chat for one team member. The user message is JSON: "state" has the team member, what they are responsible for, the time now, the place, its conversation as people see it (messages in time order, the new ones marked) and the new events; "questions" has two yes-or-no questions about the new events.
For each question, give the probability from 0 to 1 that the answer is yes. Answer with only this JSON: {"related": <probability>, "respond": <probability>}`;

function chatJudge(models: Models, mainModel: () => string): Judge {
  return {
    async judge(input, trace) {
      const model = await requireModel(models, mainModel(), (provider, id) => models.getModel(provider, id));
      // A short judgment: the lowest thinking level the model has.
      const levels = getSupportedThinkingLevels(model);
      const reasoning = (["minimal", "low"] as const).find((level) => levels.includes(level));
      const content = JSON.stringify(judgeRequest(input), null, 1);
      const responses: ProviderResponse[] = [];
      const reply = await models.completeSimple(
        model,
        { systemPrompt: CHAT_JUDGE_PROMPT, messages: [{ role: "user", content, timestamp: Date.now() }] },
        // The short prompt cache entry by name: a judgment runs once, and PI_CACHE_RETENTION=long would give it the long one.
        {
          cacheRetention: "short",
          ...oneOffSessionId(model),
          onResponse: (response) => void responses.push(response),
          ...(reasoning ? { reasoning } : {}),
          ...(trace ? { telemetry: trace } : {}),
        },
      );
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        throw failure(reply.errorMessage ?? reply.stopReason, isContextOverflow(reply, model.contextWindow), responses.at(-1));
      }
      const text = reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      return parseAnswer(text);
    },
  };
}

/**
 * A failed request as the judge throws it. Asking again cannot change it when the input is too long for the model, or
 * when the service refused the request with a client error that is not a timeout (408), a conflict (409) or too many
 * requests (429): pi's own retries follow the same line. Other failures may pass, such as a network error or an
 * overloaded service.
 */
function failure(message: string, overflow: boolean, last: ProviderResponse | undefined): Error {
  // TypeSafe's error for an input longer than Jev takes, which pi's overflow patterns do not have yet.
  const tooLong = overflow || /\bmax_tokens_exceeded\b/.test(message);
  const refused = last !== undefined && last.status >= 400 && last.status < 500 && ![408, 409, 429].includes(last.status);
  return tooLong || refused ? new JudgeRefused(message, tooLong) : new Error(message);
}

/** What the judge is given: the state and the two questions. Both kinds of judge get the same. */
export function judgeRequest(input: JudgeInput): { state: JsonObject; questions: Record<keyof JudgeAnswer, ClassifierQuestion> } {
  return { state: judgeState(input), questions: judgeQuestions(input.name) };
}

function judgeState(input: JudgeInput): JsonObject {
  return {
    team_member: input.name,
    what_this_team_member_is_responsible_for: input.responsibilities,
    now: input.now,
    place: { ...input.place },
    conversation: input.conversation.map((m) => ({
      id: m.id,
      ...(m.new ? { new: true } : {}),
      ...(m.deleted ? { deleted: true } : {}),
      time: m.time,
      ...(m.author !== undefined ? { author: m.author } : {}),
      ...(m.authorIs !== undefined ? { author_is: m.authorIs } : {}),
      ...(m.in !== undefined ? { in: m.in } : {}),
      ...(m.thread !== undefined ? { thread: m.thread } : {}),
      ...(m.threadName !== undefined ? { thread_name: m.threadName } : {}),
      ...(m.alsoIn !== undefined ? { also_in: m.alsoIn } : {}),
      ...(m.replyTo !== undefined ? { reply_to: m.replyTo } : {}),
      ...(m.text !== undefined ? { text: m.text } : {}),
      ...(m.mentions ? { mentions: [...m.mentions] } : {}),
      ...(m.files ? { files: m.files.map((file) => ({ ...file })) } : {}),
      ...(m.reactions ? { reactions: Object.fromEntries(Object.entries(m.reactions).map(([emoji, who]) => [emoji, [...who]])) } : {}),
      ...(m.edited ? { edited: true } : {}),
    })),
    new_events: input.events.map(({ threadName, ...event }) => ({ ...event, ...(threadName !== undefined ? { thread_name: threadName } : {}) })),
  };
}

function judgeQuestions(name: string): Record<keyof JudgeAnswer, ClassifierQuestion> {
  return {
    related: {
      type: "bool",
      instructions: `Are the new events about something ${name} is responsible for, or addressed to ${name}?`,
      criteria: { true: `About ${name}'s responsibilities, or addressed to ${name}`, false: `Not about ${name}` },
    },
    respond: {
      type: "bool",
      instructions: `Does ${name} need to respond to the new events? A message that replies to another team member is for that team member to answer, unless it also asks ${name}.`,
      criteria: {
        true: `${name} should respond: the events are addressed to ${name} or reply to ${name}, or no one else is the one to answer`,
        false: `${name} does not need to respond: the events reply to someone else, or need no answer`,
      },
    },
  };
}

function probability(answer: ClassifierAnswer | undefined): number {
  if (answer?.type !== "bool") throw new Error(`the judge gave no yes-or-no answer: ${JSON.stringify(answer)}`);
  return answer.probability;
}

function parseAnswer(text: string): JudgeAnswer {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  const value = json ? (JSON.parse(json) as Partial<Record<keyof JudgeAnswer, unknown>>) : undefined;
  const valid = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
  if (!value || !valid(value.related) || !valid(value.respond)) throw new Error(`the judge did not answer with two probabilities: ${text.slice(0, 200)}`);
  return { related: value.related, respond: value.respond };
}
