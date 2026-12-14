import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { notOffered, within } from "../agent/models.ts";

// Pots' notes on models: what each does well and where it stands next to the other makers' models, from its maker,
// from independent tests and from its work in Pots, so the agent can choose a child's model itself by the work and by
// the makers signed in. Facts, not rules: what a person says about models comes first. Only the models signed in on
// the computer are shown, so the prompt does not grow with every model there is. Check and update the notes with each
// release, and when a maker ships a model.

/** When the notes were last checked against the makers' pages, independent tests and Pots' own use. */
export const MODEL_NOTES_DATE = "December 2026";

export interface ModelNote {
  /**
   * Matches the model's ID at any provider, such as anthropic/claude-opus-5-5, openrouter/anthropic/claude-opus-5-5 or
   * github-copilot/claude-opus-5.5, and the same model's fast and batch modes, but not another model of the same name,
   * such as gpt-6.2-sol-pro.
   */
  match: RegExp;
  note: string;
}

export const MODEL_NOTES: readonly ModelNote[] = [
  {
    match: /claude-fable-5[.-]2(?![.\d])/,
    note: "Anthropic's strongest model, for the most ambitious open-ended work; slower than Opus 5.5, at twice its price per token. On Claude Pro it is paid from extra credits that the person buys.",
  },
  {
    match: /claude-opus-5[.-]5(?![.\d])/,
    note: "Anthropic's everyday model for coding and knowledge work. In Pots it did every kind of work well, as a main agent and as a child: research, plans, code, judgment and screen work.",
  },
  {
    match: /claude-(?:sonnet|haiku)-5[.-]5(?![.\d])/,
    note: "Anthropic's faster, cheaper models. No clear edge over the other makers' models, and on a subscription they use the same limits as Opus 5.5: for when Anthropic is the only maker signed in.",
  },
  {
    match: /gpt-6[.-]3-astra(?:-fast|-batch)?(?![\w.-])/,
    note: "OpenAI's model for the hardest work, in place of GPT-6.2 Astra at the same price per token, twice Opus 5.5's. In independent tests about level with Fable 5.2 and above Gemini 4 Neon and Opus 5.5, at about a quarter of Fable's cost per task. In Pots it made the best-looking pages, interfaces and art of these models. In OpenAI's own tests it went on past warnings or did more than it was asked more often than 6.2 Astra, mostly in low-severity cases.",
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
    match: /gemini-4-hydrogen(?:-fast)?(?![\w.-])/,
    note: "Google's fast model for everyday coding and agent work. In independent tests about as strong as GPT-6.2 Sol, with fewer made-up answers; at its highest thinking level it is slow and uses many tokens.",
  },
];

/** A signed-in model with a note: its "provider/modelId", and how it is paid when Pots can tell. */
export interface NotedModel {
  ref: string;
  provider: string;
  /** The subscription it comes with, by name, or its price per million tokens in and out; undefined when Pots cannot tell. */
  paid?: { subscription: string } | { input: number; output: number };
}

/** How long Pots waits for a provider's sign-in check before it leaves that provider's models out of the notes. */
const SIGN_IN_WAIT_MS = 5_000;

/**
 * The notes whose models are signed in on this computer, in the order of MODEL_NOTES, each with those models. Only the
 * providers that have a noted model are checked, each on its own: one whose check fails or hangs leaves out only its
 * own models.
 */
export async function notedModels(
  models: Models,
  notes: readonly ModelNote[] = MODEL_NOTES,
  wait = SIGN_IN_WAIT_MS,
): Promise<{ note: string; models: NotedModel[] }[]> {
  const noted = (model: Model<Api>) => notes.some(({ match }) => match.test(model.id));
  const providers = [...new Set(models.getModels().filter(noted).map((model) => model.provider))].filter((provider) => !notOffered(provider));
  const checked = await Promise.all(
    providers.map(async (provider) => {
      // The time limit also ends pi's own work on a check that does not answer.
      const signal = AbortSignal.timeout(wait);
      const [available, auth] = await Promise.all([
        within(models.getAvailable(provider, { signal }), wait).catch(() => undefined),
        // In an object, so that a provider without a sign-in (undefined) differs from one whose check failed.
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
/**
 * The subscription a provider's models come with on this computer, by name, as pi gives it, such as "Anthropic (Claude
 * Pro/Max)": the same model can come through several subscriptions, each with limits of its own. auth: pi's check of
 * the provider's sign-in.
 */
function subscriptionName(models: Models, provider: string, auth: Awaited<ReturnType<Models["checkAuth"]>>): string | undefined {
  const oauth = models.getProvider(provider)?.auth.oauth;
  return auth?.type === "oauth" && oauth?.isSubscription === true ? oauth.name || provider : undefined;
}

/**
 * How a provider's models are paid on this computer: with the subscription it names, or with an API key ("key");
 * undefined when it has no sign-in, pi's check of it fails or does not answer in time, or pi cannot tell: pi calls a
 * token from the environment, such as ANTHROPIC_OAUTH_TOKEN, an API key too, and it may come with a subscription.
 */
export async function paidBy(models: Models, provider: string, wait = SIGN_IN_WAIT_MS): Promise<{ subscription: string } | "key" | undefined> {
  const signal = AbortSignal.timeout(wait);
  const checked = await within(models.checkAuth(provider, { signal }).then((auth) => ({ auth })), wait).catch(() => undefined);
  if (checked?.auth === undefined) return undefined;
  const subscription = subscriptionName(models, provider, checked.auth);
  if (subscription !== undefined) return { subscription };
  return checked.auth.type === "api_key" && !/TOKEN/i.test(checked.auth.source ?? "") ? "key" : undefined;
}

