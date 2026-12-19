const MAX = 240;

const SECRET_LIKE = [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|xox[abprs]|AIza|ya29)[-_.][A-Za-z0-9_\-.]{6,}/g, /\b[A-Za-z0-9_\-+/=]{32,}\b/g];

export function safeReason(error: unknown, typed: readonly (string | undefined)[] = [], fallback = "failed"): string {
  let text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  for (const value of typed) if (value && value.length >= 4) text = text.split(value).join("…");
  const status = /\b([45]\d\d)\b/.exec(text)?.[1];
  const json = /[{[][\s\S]*[}\]]/.exec(text)?.[0];
  if (json) {
    const message = messageOf(json);
    text = message !== undefined ? text.replace(json, message) : text.replace(json, "");
  }
  let line = (text.split(/\r?\n/).find((each) => each.trim()) ?? "").trim();
  for (const value of typed) if (value && value.length >= 4) line = line.split(value).join("…");
  for (const pattern of SECRET_LIKE) line = line.replace(pattern, "…");
  line = line.replace(/[{}<>[\]]/g, "").replace(/\s+/g, " ").replace(/[\s:,]+$/, "").trim();
  if (!line || line === status || /^[\s.…:,-]*$/.test(line)) return status ? `${status}: ${fallback}` : fallback;
  if (status && !line.includes(status)) line = `${status}: ${line}`;
  return line.length > MAX ? `${line.slice(0, MAX)}…` : line;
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
