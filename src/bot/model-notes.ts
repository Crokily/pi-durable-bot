import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { notOffered, within } from "../agent/models.ts";

export const MODEL_NOTES_DATE = "December 2026";

export interface ModelNote {
  match: RegExp;
  note: string;
}

export const MODEL_NOTES: readonly ModelNote[] = [
  {
    match: /claude-fable-5[.-]2(?![.\d])/,
    note: "Anthropic's model for the most ambitious open-ended work; slower than Opus 5.5 and 5.6, at twice their price per token, and in independent tests below Opus 5.6. On Claude Pro it is paid from extra credits that the person buys.",
  },
  {
    match: /claude-opus-5[.-]6(?![.\d])/,
    note: "Anthropic's everyday model for coding and knowledge work, in place of Opus 5.5 at the same price per token. In independent tests the strongest model, above Fable 5.2 and GPT-6.3 Astra, with fewer made-up answers than Opus 5.5.",
  },
  {
    match: /claude-opus-5[.-]5(?![.\d])/,
    note: "Anthropic's everyday model before Opus 5.6. In Pots it did every kind of work well, as a main agent and as a child: research, plans, code, judgment and screen work.",
  },
  {
    match: /claude-sonnet-5[.-]6(?![.\d])/,
    note: "Anthropic's faster model, in place of Sonnet 5.5 at the same price per token, half of Opus 5.6's. In independent tests above Opus 5.5 and about level with Gemini 4 Neon; it uses more tokens, so a task costs only a sixth to a third less than on Opus 5.6.",
  },
  {
    match: /claude-(?:sonnet|haiku)-5[.-]5(?![.\d])/,
    note: "Anthropic's faster, cheaper models. No clear edge over the other makers' models, and on a subscription they use the same limits as Opus 5.5: for when Anthropic is the only maker signed in.",
  },
  {
    match: /gpt-6[.-]3-astra(?:-fast|-batch)?(?![\w.-])/,
    note: "OpenAI's model for the hardest work, in place of GPT-6.2 Astra at the same price per token, twice Opus's. In independent tests about level with Fable 5.2, below Opus 5.6 and above Gemini 4 Neon and Opus 5.5, at about a quarter of Fable's cost per task. In Pots it made the best-looking pages, interfaces and art of these models. In OpenAI's own tests it went on past warnings or did more than it was asked more often than 6.2 Astra, mostly in low-severity cases.",
  },
  {
    match: /gpt-6[.-]2-sol(?:-fast|-batch)?(?![\w.-])/,
    note: "OpenAI's everyday model. In Pots it did clear work with many steps well (browser and screen work, forms, set-ups, checks, web lookups) at a third to half of Opus 5.5's cost per step and about its speed; for open-ended work, such as tuning a computer, it was too cautious.",
  },
  {
    match: /gpt-6[.-]1-terra(?:-fast|-batch)?(?![\w.-])/,
    note: "OpenAI's model for visual reasoning and precise computer use, at half of Sol's price per token. In independent tests weaker than Sol, except on one leaderboard of desktop computer use.",
  },
  {
    match: /gpt-6-luna(?:-fast|-batch)?(?![\w.-])/,
    note: "OpenAI's smallest model, for focused, high-volume tasks; far weaker than Sol. No clear edge over the other makers' models: for when OpenAI is the only maker signed in.",
  },
  {
    match: /gemini-4-neon(?:-fast)?(?![\w.-])/,
    note: "Google's model for complex coding and analysis. In Pots its ideas and plans were often the ones people chose, and it found weak points others missed; its long texts are dense, and it overstates, so check its strong claims.",
  },
  {
    match: /gemini-4-carbon(?:-fast)?(?![\w.-])/,
    note: "Google's deepest model, for long coding work and open research; slower than Neon. No clear edge over the other makers' strongest models: for when Google is the only maker signed in.",
  },
  {
    match: /gemini-helium(?:-fast)?(?![\w.-])/,
    note: "Google's fast model for high-volume work, parallel children, computer use and everyday coding; it replaces Gemini 4 Hydrogen, at the same price per token. In independent tests about level with GPT-6.2 Sol and faster, at about three times Sol's cost per task.",
  },
];

export interface NotedModel {
  ref: string;
  provider: string;
  paid?: { subscription: string } | { input: number; output: number };
}

const SIGN_IN_WAIT_MS = 5_000;

export async function notedModels(
  models: Models,
  notes: readonly ModelNote[] = MODEL_NOTES,
  wait = SIGN_IN_WAIT_MS,
): Promise<{ note: string; models: NotedModel[] }[]> {
  const noted = (model: Model<Api>) => notes.some(({ match }) => match.test(model.id));
  const providers = [...new Set(models.getModels().filter(noted).map((model) => model.provider))].filter((provider) => !notOffered(provider));
  const checked = await Promise.all(
    providers.map(async (provider) => {
      const signal = AbortSignal.timeout(wait);
      const [available, auth] = await Promise.all([
        within(models.getAvailable(provider, { signal }), wait).catch(() => undefined),
        within(models.checkAuth(provider, { signal }).then((auth) => ({ auth })), wait).catch(() => undefined),
      ]);
      const paid = (model: Model<Api>): NotedModel["paid"] => {
        if (auth === undefined) return undefined;
        const subscription = subscriptionName(models, provider, auth.auth);
        if (subscription !== undefined) return { subscription };
        const { input, output } = model.cost;
        return input > 0 || output > 0 ? { input, output } : undefined;
      };
      return (available ?? []).filter(noted).map((model) => ({ model, ref: `${model.provider}/${model.id}`, provider, paid: paid(model) }));
    }),
  );
  const signedIn = checked.flat();
  return notes.flatMap(({ match, note }) => {
    const matching = signedIn.filter(({ model }) => match.test(model.id)).map(({ ref, provider, paid }) => ({ ref, provider, paid }));
    return matching.length > 0 ? [{ note, models: matching }] : [];
  });
}
function subscriptionName(models: Models, provider: string, auth: Awaited<ReturnType<Models["checkAuth"]>>): string | undefined {
  const oauth = models.getProvider(provider)?.auth.oauth;
  return auth?.type === "oauth" && oauth?.isSubscription === true ? oauth.name || provider : undefined;
}

export async function paidBy(models: Models, provider: string, wait = SIGN_IN_WAIT_MS): Promise<{ subscription: string } | "key" | undefined> {
  const signal = AbortSignal.timeout(wait);
  const checked = await within(models.checkAuth(provider, { signal }).then((auth) => ({ auth })), wait).catch(() => undefined);
  if (checked?.auth === undefined) return undefined;
  const subscription = subscriptionName(models, provider, checked.auth);
  if (subscription !== undefined) return { subscription };
  return checked.auth.type === "api_key" && !/TOKEN/i.test(checked.auth.source ?? "") ? "key" : undefined;
}

