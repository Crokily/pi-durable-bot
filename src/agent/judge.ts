import {
  type AssistantMessage,
  type ClassifierAnswer,
  type ClassifierQuestion,
  getSupportedThinkingLevels,
  type ImageContent,
  isContextOverflow,
  type JsonObject,
  type Models,
  type ProviderResponse,
} from "@earendil-works/pi-ai";
import { type Judge, type JudgeAnswer, type JudgeInput, type JudgeItem, type JudgeMessage, JudgeRefused } from "../core/judge.ts";
import { judgeImages } from "./judge-images.ts";
import { requireModel } from "./models.ts";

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
      const { request, images } = await withImages(input, classifier.input.includes("image"));
      const responses: ProviderResponse[] = [];
      const result = await models.classify(
        classifier,
        { ...request, ...(images.length ? { images } : {}) },
        { onResponse: (response) => void responses.push(response), ...(trace ? { telemetry: trace } : {}) },
      );
      if (result.stopReason !== "stop") {
        const message = result.errorMessage ?? result.stopReason;
        // isContextOverflow reads only these fields of a failed request.
        throw failure(message, isContextOverflow({ stopReason: "error", errorMessage: message, provider: result.provider } as AssistantMessage), responses.at(-1));
      }
      return { related: probability(result.answers.related), respond: probability(result.answers.respond) };
    },
  };
}

const CHAT_JUDGE_PROMPT = `You judge events in a team chat for one team member. The user message is JSON: "state" has the team member, what they are responsible for, the time now, the place, the place as people see it in the chat app (its main view, and the open thread) with the new messages marked, and the new events; "questions" has two yes-or-no questions about the new events. Images of the new messages, if any, follow the JSON in order.
For each question, give the probability from 0 to 1 that the answer is yes. Answer with only this JSON: {"related": <probability>, "respond": <probability>}`;

function chatJudge(models: Models, mainModel: () => string): Judge {
  return {
    async judge(input, trace) {
      const model = await requireModel(models, mainModel(), (provider, id) => models.getModel(provider, id));
      // A short judgment: the lowest thinking level the model has.
      const levels = getSupportedThinkingLevels(model);
      const reasoning = (["minimal", "low"] as const).find((level) => levels.includes(level));
      const { request, images } = await withImages(input, model.input.includes("image"));
      const text = JSON.stringify(request, null, 1);
      const responses: ProviderResponse[] = [];
      const reply = await models.completeSimple(
        model,
        { systemPrompt: CHAT_JUDGE_PROMPT, messages: [{ role: "user", content: images.length ? [{ type: "text", text }, ...images] : text, timestamp: Date.now() }] },
        // The short prompt cache entry by name: a judgment runs once, and PI_CACHE_RETENTION=long would give it the long one.
        {
          cacheRetention: "short",
          onResponse: (response) => void responses.push(response),
          ...(reasoning ? { reasoning } : {}),
          ...(trace ? { telemetry: trace } : {}),
        },
      );
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        throw failure(reply.errorMessage ?? reply.stopReason, isContextOverflow(reply, model.contextWindow), responses.at(-1));
      }
      const answer = reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      return parseAnswer(answer);
    },
  };
}

/**
 * The request, and the images the model is given: those of the input that could be prepared, when the model takes
 * images. A file whose image is given says which one it is, by its number in order.
 */
async function withImages(input: JudgeInput, takesImages: boolean): Promise<{ request: ReturnType<typeof judgeRequest>; images: ImageContent[] }> {
  const prepared = takesImages && input.images?.length ? await judgeImages(input.images) : [];
  const numbers = new Map<number, number>();
  const images: ImageContent[] = [];
  prepared.forEach((image, index) => {
    if (!image) return;
    images.push(image);
    numbers.set(index, images.length);
  });
  return { request: judgeRequest(input, numbers), images };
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

/**
 * What the judge is given: the state and the two questions. Both kinds of judge get the same. images: for the index of
 * each image of the input that the model is given, its number among them.
 */
export function judgeRequest(input: JudgeInput, images: ReadonlyMap<number, number> = new Map()): { state: JsonObject; questions: Record<keyof JudgeAnswer, ClassifierQuestion> } {
  return { state: judgeState(input, images), questions: judgeQuestions(input.name) };
}

/** The state in the judge's words: the place as the app shows it, in the order the app shows it. */
function judgeState(input: JudgeInput, images: ReadonlyMap<number, number>): JsonObject {
  const item = (each: JudgeItem): JsonObject => {
    if (!("id" in each)) return { time: each.time, notice: each.notice };
    if ("firstMessage" in each) {
      return {
        id: each.id,
        time: each.time,
        ...(each.threadName !== undefined ? { thread_name: each.threadName } : {}),
        first_message: each.firstMessage,
        replies: replies(each.replies),
        ...(each.threadReplies ? { thread_replies: each.threadReplies.map(item) } : {}),
      };
    }
    const m = each;
    return {
      id: m.id,
      ...(m.new ? { new: true } : {}),
      ...(m.unread ? { unread: true } : {}),
      ...(m.deleted ? { deleted: true } : {}),
      time: m.time,
      ...(m.author !== undefined ? { author: m.author } : {}),
      ...(m.authorIs !== undefined ? { author_is: m.authorIs } : {}),
      ...(m.notice !== undefined ? { notice: m.notice } : {}),
      ...(m.threadName !== undefined ? { thread_name: m.threadName } : {}),
      ...(m.replyInThreadOf !== undefined ? { reply_in_thread_of: m.replyInThreadOf } : {}),
      ...(m.alsoSentToPlace ? { also_sent_to_place: true } : {}),
      ...(m.quote
        ? {
            quote: {
              ...(m.quote.id !== undefined ? { id: m.quote.id } : {}),
              ...(m.quote.author !== undefined ? { author: m.quote.author } : {}),
              ...(m.quote.text !== undefined ? { text: m.quote.text } : {}),
              ...(m.quote.deleted ? { deleted: true } : {}),
              ...(m.quote.notInLog ? { not_in_the_log: true } : {}),
            },
          }
        : {}),
      ...(m.forwardedFrom !== undefined ? (m.forwardedFrom ? { forwarded_from: m.forwardedFrom } : { forwarded: true }) : {}),
      ...(m.parts ? { parts: m.parts.map((part) => ({ ...part })) } : m.text !== undefined ? { text: m.text } : {}),
      ...(m.mentions ? { mentions: [...m.mentions] } : {}),
      ...(m.files
        ? {
            files: m.files.map(({ image, ...file }) => {
              const number = image !== undefined ? images.get(image) : undefined;
              return { ...file, ...(number !== undefined ? { shown_as_image: number } : {}) };
            }),
          }
        : {}),
      ...(m.previews ? { previews: m.previews.map((preview) => ({ ...preview })) } : {}),
      ...(m.reactions ? { reactions: Object.fromEntries(Object.entries(m.reactions).map(([emoji, who]) => [emoji, [...who]])) } : {}),
      ...(m.edited ? { edited: true } : {}),
      ...(m.replies ? { replies: replies(m.replies) } : {}),
      ...(m.threadReplies ? { thread_replies: m.threadReplies.map(item) } : {}),
    };
  };
  const replies = (r: NonNullable<JudgeMessage["replies"]>): JsonObject => ({ count: r.count, by: [...r.by], last: r.last, ...(r.open ? { open_in_thread_pane: true } : {}) });
  return {
    team_member: input.name,
    what_this_team_member_is_responsible_for: input.responsibilities,
    now: input.now,
    place: { ...input.place },
    place_view: input.placeView.map(item),
    ...(input.threadPane ? { thread_pane: { first_message: item(input.threadPane.firstMessage), replies: input.threadPane.replies.map(item) } } : {}),
    new_events: input.events.map((event) => ({ ...event })),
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
