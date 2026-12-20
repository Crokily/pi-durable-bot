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
import { type ImageLimits, imageLimits } from "@earendil-works/pi-durable/tools";
import { type Judge, type JudgeAnswer, type JudgeImageFile, type JudgeInput, type JudgeItem, type JudgeMessage, JudgeRefused } from "../core/judge.ts";
import { judgeImages, modelImages, type PreparedImage } from "./judge-images.ts";
import { requireModel } from "./models.ts";

export type JudgeSetting = "main" | "off" | (string & {});

export function createJudge(setting: JudgeSetting, models: Models, mainModel: () => string): Judge | undefined {
  if (setting === "off") return undefined;
  if (setting === "main") return chatJudge(models, mainModel);
  const model = () => requireModel(models, setting, (provider, id) => models.getModelOfType("classifier", provider, id));
  return {
    takesImages: async () => (await model()).input.includes("image"),
    async fits(input) {
      const classifier = await model();
      const { request, images } = await withImages(input, classifier.input.includes("image") && TYPESAFE);
      const text = JSON.stringify(request);
      return fitsModel(text, images, classifier.contextWindow, CLASSIFIER_ANSWER_TOKENS) && Buffer.byteLength(text) + imageBytes(images) <= MAX_REQUEST_BYTES;
    },
    async judge(input, trace) {
      const classifier = await model();
      const { request, images } = await withImages(input, classifier.input.includes("image") && TYPESAFE);
      const responses: ProviderResponse[] = [];
      const result = await models.classify(
        classifier,
        { ...request, ...(images.length ? { images: images.map((each) => each.image) } : {}) },
        { onResponse: (response) => void responses.push(response), ...(trace ? { telemetry: trace } : {}) },
      );
      if (result.stopReason !== "stop") {
        const message = result.errorMessage ?? result.stopReason;
        // Without a context window, pi-ai's isContextOverflow reads only stopReason, errorMessage and provider: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/overflow.ts#L147-L160
        throw failure(message, isContextOverflow({ stopReason: "error", errorMessage: message, provider: result.provider } as AssistantMessage), responses.at(-1));
      }
      return { related: probability(result.answers.related), respond: probability(result.answers.respond) };
    },
  };
}

const CHAT_JUDGE_PROMPT = `You judge events in a team chat for one team member. The user message is JSON: "state" has the team member, what they are responsible for, the time now, the place, the place as people see it in the chat app (its main view, and the open thread) with the new messages marked, and the new events; "questions" has two yes-or-no questions about the new events. Images of the new messages, if any, follow the JSON in order.
For each question, give the probability from 0 to 1 that the answer is yes. Answer with only this JSON: {"related": <probability>, "respond": <probability>}`;

function chatJudge(models: Models, mainModel: () => string): Judge {
  const chatModel = () => requireModel(models, mainModel(), (provider, id) => models.getModel(provider, id));
  return {
    takesImages: async () => (await chatModel()).input.includes("image"),
    async fits(input) {
      const model = await chatModel();
      const { request, images } = await withImages(input, model.input.includes("image") && imageLimits(model));
      const text = JSON.stringify(request, null, 1);
      return fitsModel(CHAT_JUDGE_PROMPT + text, images, model.contextWindow) && Buffer.byteLength(text) + imageBytes(images) <= MAX_REQUEST_BYTES;
    },
    async judge(input, trace) {
      const model = await chatModel();
      const levels = getSupportedThinkingLevels(model);
      const reasoning = (["minimal", "low"] as const).find((level) => levels.includes(level));
      const { request, images } = await withImages(input, model.input.includes("image") && imageLimits(model));
      const text = JSON.stringify(request, null, 1);
      const responses: ProviderResponse[] = [];
      const reply = await models.completeSimple(
        model,
        { systemPrompt: CHAT_JUDGE_PROMPT, messages: [{ role: "user", content: images.length ? [{ type: "text", text }, ...images.map((each) => each.image)] : text, timestamp: Date.now() }] },
        // With no retention named, PI_CACHE_RETENTION=long gives the long cache entry: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/anthropic-messages.ts#L84-L92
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

// TypeSafe takes requests up to 32 MiB: https://docs.typesafe.ai/images.md#limits
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_REQUEST_BYTES = 30 * 1024 * 1024;
const ANSWER_TOKENS = 4_096;
const CLASSIFIER_ANSWER_TOKENS = 256;
const ASCII_CHARS_PER_TOKEN = 3.5;
const PIXELS_PER_IMAGE_TOKEN = 750;
const USABLE_CONTEXT_SHARE = 0.9;
const RETRYABLE_CLIENT_STATUSES = [408, 409, 429];

const TYPESAFE = "typesafe";
type ImagesFor = typeof TYPESAFE | ImageLimits;

const preparedImages = new WeakMap<JudgeImageFile, Map<string, Promise<PreparedImage | undefined>>>();

function prepared(files: readonly JudgeImageFile[], target: ImagesFor): Promise<(PreparedImage | undefined)[]> {
  const key = JSON.stringify(target);
  const missing = files.filter((file) => !preparedImages.get(file)?.has(key));
  if (missing.length) {
    const all = target === TYPESAFE ? judgeImages(missing) : modelImages(missing, target);
    missing.forEach((file, index) => {
      const byTarget = preparedImages.get(file) ?? new Map<string, Promise<PreparedImage | undefined>>();
      preparedImages.set(file, byTarget.set(key, all.then((list) => list[index])));
    });
  }
  return Promise.all(files.map((file) => preparedImages.get(file)!.get(key)!));
}

async function withImages(input: JudgeInput, target: ImagesFor | false): Promise<{ request: ReturnType<typeof judgeRequest>; images: PreparedImage[] }> {
  const all = target && input.images?.length ? await prepared(input.images, target) : [];
  const imageNumbers = new Map<number, number>();
  const images: PreparedImage[] = [];
  let bytes = 0;
  all.forEach((image, index) => {
    if (!image || bytes + image.image.data.length > MAX_IMAGE_BYTES) return;
    bytes += image.image.data.length;
    images.push(image);
    imageNumbers.set(index, images.length);
  });
  return { request: judgeRequest(input, imageNumbers), images };
}

const imageBytes = (images: readonly PreparedImage[]) => images.reduce((sum, each) => sum + each.image.data.length, 0);

export function fitsModel(text: string, images: readonly PreparedImage[], contextWindow: number, answerTokens = ANSWER_TOKENS): boolean {
  if (!(contextWindow > 0)) return true;
  const ascii = text.replace(/[^\x00-\x7f]/g, "").length;
  const tokens = ascii / ASCII_CHARS_PER_TOKEN + (text.length - ascii) + images.reduce((sum, each) => sum + Math.ceil((each.width * each.height) / PIXELS_PER_IMAGE_TOKEN), 0);
  return tokens <= (contextWindow - Math.min(answerTokens, contextWindow / 4)) * USABLE_CONTEXT_SHARE;
}

function failure(message: string, overflow: boolean, last: ProviderResponse | undefined): Error {
  // TypeSafe's error for images and text longer than the context, which pi-ai's overflow patterns lack: https://docs.typesafe.ai/images.md#errors
  const tooLong = overflow || /\bmax_tokens_exceeded\b/.test(message);
  const refused = last !== undefined && last.status >= 400 && last.status < 500 && !RETRYABLE_CLIENT_STATUSES.includes(last.status);
  return tooLong || refused ? new JudgeRefused(message, tooLong) : new Error(message);
}

export function judgeRequest(input: JudgeInput, imageNumbers: ReadonlyMap<number, number> = new Map()): { state: JsonObject; questions: Record<keyof JudgeAnswer, ClassifierQuestion> } {
  return { state: judgeState(input, imageNumbers), questions: judgeQuestions(input.name) };
}

function judgeState(input: JudgeInput, imageNumbers: ReadonlyMap<number, number>): JsonObject {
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
              const number = image !== undefined ? imageNumbers.get(image) : undefined;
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
      instructions: `Does ${name} need to respond to or act on the new events? A message that replies to another team member is for that team member to answer, unless it also asks ${name}.`,
      criteria: {
        true: `${name} should respond or act: the events are addressed to ${name} or reply to ${name}, or no one else is the one to answer`,
        false: `${name} does not need to respond or act: the events reply to someone else, or need nothing from ${name}`,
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
