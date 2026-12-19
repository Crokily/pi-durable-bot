// The coworker model, but a wake that says "slow" gets its answer only after SLOW_MS (default 60 s): the bot is busy
// on a model request, as with a slow provider. Run: verify.ts up <id> --script journeys/slow-answer.ts [--env SLOW_MS=60000]
import { coworker, type FakeReply, type FakeRequest, lastUser } from "../../../../test/support/fake-model.ts";

export default async function (request: FakeRequest): Promise<FakeReply> {
  if (request.messages.at(-1)?.role === "user" && /\bslow\b/.test(lastUser(request))) {
    await new Promise((done) => setTimeout(done, Number(process.env.SLOW_MS ?? 60_000)));
  }
  return coworker(request);
}
