// A model that answers a person's message with five sends to the same place in one answer, as a bot that splits a
// long reply does; the first part is the longest. Run: verify.ts up <id> --script journeys/burst-sends.ts
import { type FakeReply, type FakeRequest, lastUser } from "../../../../test/support/fake-model.ts";

const PARTS = 5;
const LONG = "This first part is the long one: a table, a list and a few paragraphs of detail. ".repeat(30);

export default function (request: FakeRequest): FakeReply {
  const last = request.messages.at(-1);
  if (last?.role !== "user") return { text: "done" };
  const text = lastUser(request);
  // The first chat place in the wake, as "slack:#D0123" (not the test channel's own messages).
  const place = /\b(?!test:)[a-z][a-z0-9-]*:#[\w-]+/.exec(text)?.[0];
  const tag = /burst (\w+)/.exec(text)?.[1];
  if (!place || !tag) return { text: "nothing to do" };
  return {
    calls: Array.from({ length: PARTS }, (_, i) => ({
      name: "send",
      arguments: { to: place, text: `${tag} part ${i + 1} of ${PARTS}${i === 0 ? `\n\n${LONG}` : ""}` },
    })),
  };
}
