import { type ClassifierAnswer, type ClassifierQuestion, getSupportedThinkingLevels, type JsonObject, type Models } from "@earendil-works/pi-ai";
import type { Judge, JudgeAnswer, JudgeInput } from "../core/judge.ts";
import { requireModel } from "./models.ts";

/** bot.json "judge": the bot's own model, no judge, or a classifier model "provider/modelId". */
export type JudgeSetting = "main" | "off" | (string & {});

/**
 * The judge for events that do not mention the bot, or undefined for "off" (every such event wakes the bot).
 * A classifier ("typesafe/jev-latest", "llama.cpp/Kev-4B-Q4_K_M", ...) answers through pi's classify().
 * "main" asks the bot's own chat model, so no extra account is needed. Models are looked up for each judgment:
 * a judge that is not reachable now (a local server that is down) fails that judgment, and the events go to the bot.
 */
export function createJudge(setting: JudgeSetting, models: Models, mainModel: () => string): Judge | undefined {
  if (setting === "off") return undefined;
  if (setting === "main") return chatJudge(models, mainModel);
  return {
    async judge(input, trace) {
      const classifier = await requireModel(models, setting, (provider, id) => models.getModelOfType("classifier", provider, id));
      const result = await models.classify(classifier, judgeRequest(input), trace ? { telemetry: trace } : {});
      if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? result.stopReason);
      return { related: probability(result.answers.related), respond: probability(result.answers.respond) };
    },
  };
}

const CHAT_JUDGE_PROMPT = `You judge events in a team chat for one team member. The user message is JSON: "state" has the team member, what they are responsible for, the time now, the place, who the people there are, what the team member works on now, the place's conversation as people see it (messages in time order, the new ones marked) and the new events; "questions" has two yes-or-no questions about the new events.
For each question, give the probability from 0 to 1 that the answer is yes. Answer with only this JSON: {"related": <probability>, "respond": <probability>}`;

function chatJudge(models: Models, mainModel: () => string): Judge {
  return {
    async judge(input, trace) {
      const model = await requireModel(models, mainModel(), (provider, id) => models.getModel(provider, id));
      // A short judgment: the lowest thinking level the model has.
      const levels = getSupportedThinkingLevels(model);
      const reasoning = (["minimal", "low"] as const).find((level) => levels.includes(level));
      const content = JSON.stringify(judgeRequest(input), null, 1);
      const reply = await models.completeSimple(
        model,
        { systemPrompt: CHAT_JUDGE_PROMPT, messages: [{ role: "user", content, timestamp: Date.now() }] },
        // The short prompt cache entry by name: a judgment runs once, and PI_CACHE_RETENTION=long would give it the long one.
        { cacheRetention: "short", ...(reasoning ? { reasoning } : {}), ...(trace ? { telemetry: trace } : {}) },
      );
      if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? reply.stopReason);
      const text = reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      return parseAnswer(text);
    },
  };
}

/** What the judge is given: the state and the two questions. Both kinds of judge get the same. */
export function judgeRequest(input: JudgeInput): { state: JsonObject; questions: Record<keyof JudgeAnswer, ClassifierQuestion> } {
  return { state: judgeState(input), questions: judgeQuestions(input.name) };
}

function judgeState(input: JudgeInput): JsonObject {
  const { tasks, reminders } = input.work;
  return {
    team_member: input.name,
    what_this_team_member_is_responsible_for: input.responsibilities,
    now: input.now,
    place: { ...input.place },
    people: input.people.map((person) => ({
      name: person.name,
      ...(person.is !== undefined ? { is: person.is } : {}),
      ...(person.realName !== undefined ? { real_name: person.realName } : {}),
      ...(person.alsoCalled ? { also_called: [...person.alsoCalled] } : {}),
      ...(person.responsibilities !== undefined ? { what_this_team_member_is_responsible_for: person.responsibilities } : {}),
    })),
    ...(tasks.length ? { what_this_team_member_is_working_on_now: tasks.map((task) => ({ ...task })) } : {}),
    ...(reminders.length ? { reminders_this_team_member_set: reminders.map((reminder) => ({ ...reminder })) } : {}),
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
      instructions: `Does ${name} need to respond to the new events?`,
      criteria: { true: `${name} should respond`, false: `${name} does not need to respond` },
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
