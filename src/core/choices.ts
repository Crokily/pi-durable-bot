import remarkParse from "remark-parse";
import { unified } from "unified";

export type Choices = readonly string[];

export type ChoicesSent = { readonly as: "buttons"; readonly choices: Choices } | { readonly as: "list"; readonly why: string };

export const NO_BUTTONS = "this chat app has no buttons";

const CHOICE_ID = "once:choice:";

export function choiceId(index: number): string {
  return `${CHOICE_ID}${index + 1}`;
}

export function choicesProblem(choices: readonly unknown[]): string | undefined {
  const seen = new Set<string>();
  for (const [index, choice] of choices.entries()) {
    const which = `choice ${index + 1}`;
    if (typeof choice !== "string") return `${which} is not text`;
    if (!choice.trim()) return `${which} is empty`;
    if (/[\r\n]/.test(choice)) return `${which} has a line break; a choice is one short line`;
    if (seen.has(choice.trim())) return `${which}, ${JSON.stringify(choice)}, is there twice`;
    seen.add(choice.trim());
  }
  return undefined;
}

const reader = unified().use(remarkParse);

export function withNumbers(text: string, choices: Choices): string {
  const body = text.trimEnd();
  const last = reader.parse(body).children.at(-1);
  const start = last?.type === "list" && last.ordered ? last.position?.start.offset : undefined;
  const delimiter = start !== undefined && /^\d{1,9}\./.test(body.slice(start)) ? ")" : ".";
  return `${body}\n\n${choices.map((choice, index) => `${index + 1}${delimiter} ${choice}`).join("\n")}`;
}
