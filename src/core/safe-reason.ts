const MAX = 240;

const SECRET_LIKE = [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|xox[abprs]|AIza|ya29)[-_.][A-Za-z0-9_\-.]{6,}/g, /\b[A-Za-z0-9_\-+/=]{32,}\b/g];

export function safeReason(error: unknown, typed: readonly (string | undefined)[] = [], fallback = "failed"): string {
  const hide = (words: string) => typed.flatMap(partsOf).reduce((left, part) => left.split(part).join("…"), words);
  let text = hide(error instanceof Error ? error.message : typeof error === "string" ? error : "");
  const status = /\b([45]\d\d)\b/.exec(text)?.[1];
  const json = jsonIn(text);
  const message = json === undefined ? undefined : messageOf(json);
  if (json !== undefined) {
    const [before = "", ...after] = text.split(json);
    text = `${before}${message ?? ""}${after.join(json).replace(/[{[][\s\S]*[}\]]/, "")}`;
  }
  let line = firstLine(text);
  if (line.length > MAX && message !== undefined) line = firstLine(message);
  line = hide(line);
  for (const pattern of SECRET_LIKE) line = line.replace(pattern, "…");
  line = line.replace(/[{}<>[\]]/g, "").replace(/\s+/g, " ").replace(/[\s:,]+$/, "").trim();
  if (!line || line === status || /^[\s.…:,-]*$/.test(line)) return status ? `${status}: ${fallback}` : fallback;
  if (status && !line.includes(status)) line = `${status}: ${line}`;
  return line.length > MAX ? `${line.slice(0, MAX)}…` : line;
}

const partsOf = (typed = "") => [...(typed.length >= 4 ? [typed] : []), ...typed.split(/[#?&=\s]/).filter((part) => part.length >= 8 && part !== typed)];

const firstLine = (text: string) => (text.split(/\r?\n/).find((each) => each.trim()) ?? "").trim();

function jsonIn(text: string): string | undefined {
  const start = text.search(/[{[]/);
  if (start < 0) return undefined;
  const ends = [...text.slice(start).matchAll(/[}\]]/g)].map((end) => text.slice(start, start + end.index + 1));
  return ends.find(parses) ?? ends.at(-1);
}

function parses(json: string): boolean {
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
}

function messageOf(json: string): string | undefined {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    const inner = value.error;
    const candidates = [typeof inner === "object" && inner ? (inner as Record<string, unknown>).message : inner, value.message, value.detail, value.error_description];
    const found = candidates.find((each) => typeof each === "string" && each.trim());
    return typeof found === "string" ? found.trim() : undefined;
  } catch {
    return undefined;
  }
}
