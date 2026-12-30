import type { Language } from "../core/language.ts";

export const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export const HTML_LANG: Record<Language, string> = { en: "en", zh: "zh-CN", pt: "pt-BR" };
