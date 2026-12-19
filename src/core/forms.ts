export function parseFormId(id: unknown): { name: string; extra?: string } | undefined {
  if (typeof id !== "string") return undefined;
  const match = /^form:([^:]+)(?::([\s\S]*))?$/.exec(id);
  if (!match) return undefined;
  return { name: match[1]!, ...(match[2] !== undefined ? { extra: match[2] } : {}) };
}

export function noForm(name: string): string {
  return `no form ${name} is stored (pots form list shows the forms)`;
}

export function onceId(id: unknown): string | undefined {
  return typeof id === "string" && id.startsWith("once:") ? id.slice(5) : undefined;
}
