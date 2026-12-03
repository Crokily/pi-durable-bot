import type { Api, Model, Models } from "@earendil-works/pi-ai";

// Pots' notes on models: what each does well and where it stands next to the other makers' models, from its maker,
// from independent tests and from its work in Pots, so the agent can choose a child's model itself by the work and by
// the makers signed in. Facts, not rules: what a person says about models comes first. Only the models signed in on
// the computer are shown, so the prompt does not grow with every model there is. Check and update the notes with each
// release, and when a maker ships a model.

/** When the notes were last checked against the makers' pages, independent tests and Pots' own use. */
export const MODEL_NOTES_DATE = "December 2026";

export interface ModelNote {
  /** Matches the model's ID at any provider, such as anthropic/claude-opus-5-5, openrouter/anthropic/claude-opus-5-5 or github-copilot/claude-opus-5.5. */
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
    note: "Anthropic's everyday model for coding and knowledge work. In Pots it did every kind of work well, as a main agent and as a child: research, design, code, judgment and screen work.",
  },
  {
    match: /claude-(?:sonnet|haiku)-5[.-]5(?![.\d])/,
    note: "Anthropic's faster, cheaper models. No clear edge over the other makers' models, and on a subscription they use the same limits as Opus 5.5: for when Anthropic is the only maker signed in.",
  },
  {
    match: /gpt-6[.-]2-astra\b/,
    note: "OpenAI's model for the hardest work, at twice Opus 5.5's price per token. In Pots, as a reviewer of code and plans, it found real problems that tests and other models missed; it also pushes rare cases and heavier designs, so weigh its points.",
  },
  {
    match: /gpt-6[.-]2-sol\b/,
    note: "OpenAI's everyday model. In Pots it did clear work with many steps well (browser and screen work, forms, set-ups, checks, web lookups) at a third to half of Opus 5.5's cost per step and about its speed; for open-ended work, such as tuning a computer, it was too cautious.",
  },
  {
    match: /gpt-6[.-]1-terra\b/,
    note: "OpenAI's model for visual reasoning and precise computer use, at half of Sol's price per token. In independent tests weaker than Sol, except on one leaderboard of desktop computer use.",
  },
  {
    match: /gpt-6-luna\b/,
    note: "OpenAI's smallest model, for focused, high-volume tasks; far weaker than Sol. No clear edge over the other makers' models: for when OpenAI is the only maker signed in.",
  },
  {
    match: /gemini-4-neon\b/,
    note: "Google's model for complex coding and analysis. In Pots its ideas and plans were often the ones people chose, and it found weak points others missed; its long texts are dense, and it overstates, so check its strong claims.",
  },
  {
    match: /gemini-4-carbon\b/,
    note: "Google's deepest model, for long coding work and open research; slower than Neon. No clear edge over the other makers' strongest models: for when Google is the only maker signed in.",
  },
  {
    match: /gemini-4-hydrogen\b/,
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

/** The notes whose models are signed in on this computer, in the order of MODEL_NOTES, each with those models. */
export async function notedModels(models: Models, notes: readonly ModelNote[] = MODEL_NOTES): Promise<{ note: string; models: NotedModel[] }[]> {
  const available = await models.getAvailable();
  const subscriptions = new Map<string, Promise<string | undefined>>();
  // The subscription's name as pi gives it, such as "Anthropic (Claude Pro/Max)": the same model can come through
  // several subscriptions, each with limits of its own.
  const subscription = (provider: string) => {
    let name = subscriptions.get(provider);
    if (!name) {
      name = models
        .checkAuth(provider)
        .then((auth) => {
          const oauth = models.getProvider(provider)?.auth.oauth;
          return auth?.type === "oauth" && oauth?.isSubscription === true ? oauth.name || provider : undefined;
        })
        .catch(() => undefined);
      subscriptions.set(provider, name);
    }
    return name;
  };
  const paid = async (model: Model<Api>): Promise<NotedModel["paid"]> => {
    const name = await subscription(model.provider);
    if (name !== undefined) return { subscription: name };
    const { input, output } = model.cost;
    return input > 0 || output > 0 ? { input, output } : undefined;
  };
  const noted: { note: string; models: NotedModel[] }[] = [];
  for (const { match, note } of notes) {
    const matching = available.filter((model) => match.test(model.id));
    if (matching.length === 0) continue;
    noted.push({ note, models: await Promise.all(matching.map(async (model) => ({ ref: `${model.provider}/${model.id}`, provider: model.provider, paid: await paid(model) }))) });
  }
  return noted;
}
