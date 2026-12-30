import {
  type Api,
  type AssistantMessage,
  type BaseModel,
  type ClassifierAnswer,
  type ClassifierQuestion,
  getSupportedThinkingLevels,
  isContextOverflow,
  type JsonObject,
  type Message,
  type Model,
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
      const limits = classifierLimits(classifier);
      const { request, images } = await withImages(input, limits);
      const text = JSON.stringify(request);
      return fitsModel(text, images, classifier.contextWindow, CLASSIFIER_ANSWER_TOKENS) && fitsRequest(text, images, limits);
    },
    async judge(input, trace) {
      const classifier = await model();
      const { request, images } = await withImages(input, classifierLimits(classifier));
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

const CALL_JUDGE_PROMPT = `

This place is a live call. Each later user message has only what is new since the one before, with IDs of its own; the two questions stay the same.
People there talk all the time, mostly with each other, and each question to you uses the team member's quota. So say also when you want to be asked again: "again": {"in_seconds": <seconds>, "words": [<words>]}. With the next question you get all that was said until then. in_seconds is how long someone who speaks to the team member may have to wait before it even hears them: people in a call expect an answer within a few seconds, and nobody waits half a minute. A question too many costs a little; a person who gets no answer thinks that it is broken.
At a word that you name you are asked at once. Give the words with which people there call it, or would come back to what concerns it, as the captions of this call write them, wrong spellings too. They do not catch all: the captions write a name in ways nobody foresees (Probe became Chrome, GoPro and "to"), and people say "show that again" without any name. 0 seconds means at the next thing anyone says.`;

const chatJudgePrompt = (input: JudgeInput) => (input.place.kind === "call" ? CHAT_JUDGE_PROMPT + CALL_JUDGE_PROMPT : CHAT_JUDGE_PROMPT);

interface QuestionsSoFar {
  readonly messages: readonly Message[];
  readonly shown: ReadonlySet<string>;
  readonly state: JsonObject;
  readonly text: string;
  readonly first: number;
}

const itemKey = ({ id: _id, new: _new, unread: _unread, ...item }: JsonObject) => JSON.stringify(item);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const viewOf = (state: JsonObject) => state.place_view as JsonObject[];

function onlyNew(asked: QuestionsSoFar | undefined, state: JsonObject): string | undefined {
  if (!asked || asked.text.length > 2 * asked.first || !viewOf(state).some((item) => asked.shown.has(itemKey(item)))) return undefined;
  const fields = Object.entries(state).filter(([name, value]) => !same(value, asked.state[name]));
  const events = state.new_events as JsonObject[];
  const place_view = viewOf(state).filter((item) => !asked.shown.has(itemKey(item)) || (item.id !== undefined && events.some((event) => event.message === item.id)));
  return JSON.stringify({ state: { ...Object.fromEntries(fields), place_view, new_events: events } }, null, 1);
}

function chatJudge(models: Models, mainModel: () => string): Judge {
  const chatModel = () => requireModel(models, mainModel(), (provider, id) => models.getModel(provider, id));
  let asked: QuestionsSoFar | undefined;
  return {
    takesImages: async () => (await chatModel()).input.includes("image"),
    async fits(input) {
      const model = await chatModel();
      const limits = chatLimits(model);
      const { request, images } = await withImages(input, limits);
      const text = JSON.stringify(request, null, 1);
      return fitsModel(chatJudgePrompt(input) + text, images, model.contextWindow) && fitsRequest(text, images, limits);
    },
    async judge(input, trace) {
      const model = await chatModel();
      const levels = getSupportedThinkingLevels(model);
      const reasoning = (["minimal", "low"] as const).find((level) => levels.includes(level));
      const { request, images } = await withImages(input, chatLimits(model));
      const more = input.place.kind === "call" ? onlyNew(asked, request.state) : undefined;
      const before = more !== undefined && fitsModel(chatJudgePrompt(input) + asked!.text + more, images, model.contextWindow) ? asked : undefined;
      const text = before ? more! : JSON.stringify(request, null, 1);
      const messages: Message[] = [...(before?.messages ?? []), { role: "user", content: images.length ? [{ type: "text", text }, ...images.map((each) => each.image)] : text, timestamp: Date.now() }];
      const responses: ProviderResponse[] = [];
      const reply = await models.completeSimple(
        model,
        { systemPrompt: chatJudgePrompt(input), messages },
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
      const parsed = parseAnswer(answer);
      if (input.place.kind === "call") {
        const shown = new Set([...(before?.shown ?? []), ...viewOf(request.state).map(itemKey)]);
        asked = { messages: [...messages, reply], shown, state: request.state, text: (before?.text ?? "") + text + answer, first: before?.first ?? text.length };
      }
      return parsed;
    },
  };
}

// TypeSafe takes requests up to 32 MiB: https://docs.typesafe.ai/images.md#limits
const TYPESAFE_REQUEST_BYTES = 32 * 1024 * 1024;
const IMAGES_SHARE_OF_REQUEST = 24 / 32;
const INPUT_SHARE_OF_REQUEST = 30 / 32;
const ANSWER_TOKENS = 4_096;
const CLASSIFIER_ANSWER_TOKENS = 256;
const ASCII_CHARS_PER_TOKEN = 3.5;
const PIXELS_PER_IMAGE_TOKEN = 750;
const USABLE_CONTEXT_SHARE = 0.9;
const RETRYABLE_CLIENT_STATUSES = [408, 409, 429];

const TYPESAFE = "typesafe";
// pi's System One client takes PNG and JPEG for every service, and refuses other types for some: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/system-one-shared.ts#L130-L171
const CLASSIFIER_IMAGE_TYPES = ["image/png", "image/jpeg"];
type ImagesFor = typeof TYPESAFE | { readonly limits: ImageLimits; readonly types?: readonly string[] };

interface RequestLimits {
  readonly images: ImagesFor | false;
  readonly maxImages: number;
  readonly maxBytes: number;
}

type StatesLimits = Pick<BaseModel<string>, "input" | "inputLimits">;

function requestLimits(model: StatesLimits, images: ImagesFor): RequestLimits {
  const stated = model.inputLimits;
  return {
    images: model.input.includes("image") && images,
    maxImages: Math.min(stated?.images?.maxPerRequest ?? Infinity, stated?.images?.maxPerMessage ?? Infinity),
    maxBytes: stated?.maxRequestBytes ?? TYPESAFE_REQUEST_BYTES,
  };
}

const chatLimits = (model: Model<Api>) => requestLimits(model, { limits: imageLimits(model) });

const classifierLimits = (classifier: StatesLimits) =>
  requestLimits(classifier, classifier.inputLimits?.images?.resize ? { limits: imageLimits(classifier as Model<Api>), types: CLASSIFIER_IMAGE_TYPES } : TYPESAFE);

const preparedImages = new WeakMap<JudgeImageFile, Map<string, Promise<PreparedImage | undefined>>>();

function prepared(files: readonly JudgeImageFile[], target: ImagesFor): Promise<(PreparedImage | undefined)[]> {
  const key = JSON.stringify(target);
  const missing = files.filter((file) => !preparedImages.get(file)?.has(key));
  if (missing.length) {
    const all = target === TYPESAFE ? judgeImages(missing) : modelImages(missing, target.limits, target.types);
    missing.forEach((file, index) => {
      const byTarget = preparedImages.get(file) ?? new Map<string, Promise<PreparedImage | undefined>>();
      preparedImages.set(file, byTarget.set(key, all.then((list) => list[index])));
    });
  }
  return Promise.all(files.map((file) => preparedImages.get(file)!.get(key)!));
}

async function withImages(input: JudgeInput, limits: RequestLimits): Promise<{ request: ReturnType<typeof judgeRequest>; images: PreparedImage[] }> {
  const all = limits.images && input.images?.length ? await prepared(input.images, limits.images) : [];
  const imageNumbers = new Map<number, number>();
  const images: PreparedImage[] = [];
  let bytes = 0;
  all.forEach((image, index) => {
    if (!image || images.length >= limits.maxImages || bytes + image.image.data.length > limits.maxBytes * IMAGES_SHARE_OF_REQUEST) return;
    bytes += image.image.data.length;
    images.push(image);
    imageNumbers.set(index, images.length);
  });
  return { request: judgeRequest(input, imageNumbers), images };
}

// A chat request, and pi's Decisions client, carry the text as a JSON string: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/openai-decisions.ts#L74
const fitsRequest = (text: string, images: readonly PreparedImage[], limits: RequestLimits) =>
  Buffer.byteLength(JSON.stringify(text)) + images.reduce((sum, each) => sum + each.image.data.length, 0) <= limits.maxBytes * INPUT_SHARE_OF_REQUEST;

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

export function judgeRequest(input: JudgeInput, imageNumbers: ReadonlyMap<number, number> = new Map()): { state: JsonObject; questions: Record<Question, ClassifierQuestion> } {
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
    ...(input.account !== undefined ? { team_member_account: input.account } : {}),
    what_this_team_member_is_responsible_for: input.responsibilities,
    now: input.now,
    place: { ...input.place },
    place_view: input.placeView.map(item),
    ...(input.threadPane
      ? {
          thread_pane: {
            first_message: item(input.threadPane.firstMessage),
            ...(input.threadPane.earlierRepliesNotShown ? { earlier_replies_not_shown: input.threadPane.earlierRepliesNotShown } : {}),
            replies: input.threadPane.replies.map(item),
          },
        }
      : {}),
    new_events: input.events.map((event) => ({ ...event })),
  };
}

type Question = "related" | "respond";

function judgeQuestions(name: string): Record<Question, ClassifierQuestion> {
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
  const value = json ? (JSON.parse(json) as { related?: unknown; respond?: unknown; again?: { in_seconds?: unknown; words?: unknown } }) : undefined;
  const valid = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
  if (!value || !valid(value.related) || !valid(value.respond)) throw new Error(`the judge did not answer with two probabilities: ${text.slice(0, 200)}`);
  const { in_seconds: seconds, words } = value.again ?? {};
  const again = typeof seconds === "number" && seconds > 0 ? { inMs: seconds * 1_000, words: Array.isArray(words) ? words.filter((word) => typeof word === "string" && word.trim() !== "") : [] } : undefined;
  return { related: value.related, respond: value.respond, ...(again ? { again } : {}) };
}
