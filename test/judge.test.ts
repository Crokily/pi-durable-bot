import type { ClassifierOptions, ClassifierResult, Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createJudge } from "../src/agent/judge.ts";
import { type JudgeInput, JudgeRefused } from "../src/core/judge.ts";

const INPUT: JudgeInput = { name: "Probe", responsibilities: "Pots", now: "2026-12-02 10:14:43 +11:00", place: { name: "dev", kind: "channel" }, conversation: [], events: [] };

/** A classifier judge whose service answers with this status and error, as pi gives them. */
function failingJudge(status: number | undefined, errorMessage: string) {
  const models = {
    getModelOfType: () => ({ type: "classifier", id: "jev-latest", provider: "typesafe", api: "typesafe-system-one" }),
    refresh: async () => {},
    classify: async (_model: unknown, _context: unknown, options?: ClassifierOptions): Promise<ClassifierResult> => {
      if (status !== undefined) await options?.onResponse?.({ status, headers: {} }, _model as never);
      return { api: "typesafe-system-one", provider: "typesafe", model: "jev-latest", answers: {}, stopReason: "error", errorMessage, timestamp: 0 };
    },
  } as unknown as Models;
  return createJudge("typesafe/jev-latest", models, () => "anthropic/claude")!;
}

const refusal = async (status: number | undefined, errorMessage: string) => {
  const error = await failingJudge(status, errorMessage).judge(INPUT).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  return error instanceof JudgeRefused ? { tooLong: error.tooLong } : error instanceof Error ? "may pass" : error;
};

describe("a judge that fails", () => {
  it("says the input is too long for its model, from pi's overflow patterns and TypeSafe's error", async () => {
    expect(await refusal(400, 'System One API error (400): {"detail":{"error_type":"max_tokens_exceeded"}}')).toEqual({ tooLong: true });
    expect(await refusal(400, "the request exceeds the available context size, try increasing it")).toEqual({ tooLong: true });
  });

  it("says asking again cannot change a client error, and may pass for a timeout, a conflict, too many requests, a server error or no answer", async () => {
    expect(await refusal(402, 'System One API error (402): {"detail":{"error_type":"billing_error"}}')).toEqual({ tooLong: false });
    expect(await refusal(401, "System One API error (401): invalid key")).toEqual({ tooLong: false });
    for (const status of [408, 409, 429, 500, 529]) expect(await refusal(status, `System One API error (${status})`)).toBe("may pass");
    expect(await refusal(undefined, "fetch failed: connect ECONNREFUSED")).toBe("may pass");
  });
});
