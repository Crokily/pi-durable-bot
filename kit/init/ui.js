import { mount } from "./creature.js";

/** An element: h("button.btn.ghost", { onclick }, "text", child…). Text is always text. */
export function h(spec, attrs, ...children) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "style") for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat())
    if (child !== undefined && child !== null && child !== false) el.append(child instanceof Node ? child : String(child));
  return el;
}
const SVG_NS = "http://www.w3.org/2000/svg";
export function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, value);
  for (const child of children) el.append(child);
  return el;
}
export const facts = JSON.parse(document.getElementById("pots-facts").textContent);
export const W = facts.words;
export const app = document.getElementById("app");
export const say = (message) => {
  document.getElementById("status").textContent = message;
};
export const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? "");
export const time = (at) => new Date(at).toLocaleTimeString(document.documentElement.lang, { hour: "2-digit", minute: "2-digit" });
export const reduced = matchMedia("(prefers-reduced-motion: reduce)");
export const button = (label, onclick, style = "btn primary") => h("button", { type: "button", class: style, onclick }, label);
export const field = (attrs = {}) => h("input.input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", ...attrs });
export const alertBox = () => h("div.error", { role: "alert" });
export const spinner = () => h("span.spinner", { "aria-hidden": "true" });
export { ended } from "./api.js";

// Only the active screen's explicitly registered plain field crosses a language
// reload. Remove it from history at boot, before waiting for the screen's data.
let draft = history.state?.draft;
if (draft) {
  const screen = { ...history.state };
  delete screen.draft;
  history.replaceState(Object.keys(screen).length ? screen : null, "");
}
let collectDraft;
export function keepDraft(input, field, details) {
  collectDraft = () => {
    if (!input.isConnected || input.type === "password") return;
    // Credentials can also be embedded in an address or its query/fragment.
    if (input.type === "url" && /[@?#]/.test(input.value)) return;
    return { field, value: input.value, ...details?.() };
  };
  const saved = draft;
  draft = undefined;
  if (saved?.field !== field || input.type === "password") return;
  input.value = saved.value;
  return saved;
}
export function saveDraft() {
  const current = collectDraft?.() ?? draft;
  if (current) history.replaceState({ ...history.state, draft: current }, "");
}

// One description per form, even with several requests for secrets in a thread.
let noticeId = 0;
export function notice(...inputs) {
  if (!facts.note) return null;
  const id = `connection-${++noticeId}`;
  for (const input of inputs) input.setAttribute("aria-describedby", id);
  return h("p.fine.connection", { id }, icon("info"), facts.note);
}

// A provider may put a complete JSON response in a one-line error.
export function plain(value, fallback = W.failed) {
  const line = typeof value === "string" && value.split(/\r?\n/, 1)[0].trim();
  return line && line.length < 240 && !/[{}<>]|\[\s*["\d\]]/.test(line) ? line : fallback;
}
export function reason(result, fallback) {
  const words = {
    offline: W.network,
    unreachable: W.unreachable,
    unauthorized: W.unauthorized,
    busy: W.busy,
    gone: W.gone,
    elsewhere: W.elsewhere,
    "no-list": W.noList,
    local: W.localOnly,
    missing: W.missing,
    ended: W.ended,
    origin: W.origin,
    "not-running": facts.name ? fill(W.notSent, facts) : fill(W.notRunningTitle, { name: facts.bot || "Pots" }),
    "no-terminal": W.failed,
    "no-connection": facts.noConnection,
  };
  if (Object.hasOwn(words, result.code)) return words[result.code];
  // What Pots says of an input is in English; a provider's or a server's error is in its own words.
  if (result.code === "invalid") return document.documentElement.lang === "en" ? plain(result.error, W.invalid) : W.invalid;
  return plain(result.error, fallback);
}
export function waitForBot(box) {
  box.replaceChildren(reason({ code: "not-running" }), h("br"), fill(W.queued, { name: facts.bot || "Pots" }));
  import("./wait.js");
}

const paths = {
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2c-5.5 5-5.5 15 0 20 5.5-5 5.5-15 0-20Z",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v5m0-9v.1",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  back: "M20 12H4m7-7-7 7 7 7",
  next: "m9 6 6 6-6 6",
  open: "M5 19 19 5M6 5h13v13",
  terminal: "m4 5 7 7-7 7m9 0h7",
  pointer: "m4 3 16 7-7 3-3 7ZM14 14l6 6",
  person: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0",
  bolt: "M14 2 4 14h7l-1 8 10-12h-7Z",
  bulb: "M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9Zm1 4h4",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2",
  key: "M14 14a6 6 0 1 0-4-4l-7 7v4h4v-3h3v-2zM16.5 7.5h.01",
  local: "M3 4h18v13H3zm9 13v4m-5 0h10",
  more: "M4 12h16M12 4v16",
  check: "m4 13 5 5L20 6",
  spark: "M10 4q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6",
  attach: "m20 11-9 9A6 6 0 0 1 2.5 11.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8-8",
  close: "m6 6 12 12M18 6 6 18",
  send: "M12 20V4m-7 7 7-7 7 7",
  search: "M17 10A7 7 0 1 1 3 10a7 7 0 1 1 14 0Zm-2 5 6 6",
  copy: "M8 8h12v13H8zM4 16V3h12",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2",
};
export function icon(name) {
  return svg(
    "svg",
    {
      class: "icon",
      "aria-hidden": "true",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.9,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    },
    svg("path", { d: paths[name] }),
  );
}

/** A provider's logo: the icon the server names for it (kit/init/icons), else its first letter. */
export function logo(item) {
  const file = item.icon;
  const mark = h("span.logo", { "aria-hidden": "true" }, item.glyph ? icon(item.glyph) : item.name.slice(0, 1).toUpperCase());
  if (typeof file === "string" && /^[\w-]+(\.svg)?$/.test(file)) {
    const img = h("img", {
      alt: "",
      src: `../../__pots/kit/init/icons/${file.replace(/\.svg$/, "")}.svg`,
      onerror: () => mark.replaceChildren(item.name.slice(0, 1).toUpperCase()),
    });
    mark.replaceChildren(img);
  }
  return mark;
}
export function show(...children) {
  say("");
  app.replaceChildren(...children);
  window.scrollTo(0, 0);
  app.querySelector("h1")?.focus({ preventScroll: true });
}
export function heading(title) {
  return h("h1", { tabindex: -1 }, title);
}
/** A screen where the page's work ended: the Pots creature, as on every other screen, still. */
export function end(title, note, ...actions) {
  const slot = h("div.welcome", { "aria-hidden": "true" });
  show(h("section.scene.center", {}, slot, heading(title), h("p", {}, note), actions));
  mount(slot, { still: true });
}
export function navigation(scope, back, step, mascot) {
  if (back)
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) back();
      },
      { signal: scope.signal },
    );
  return h(
    "div.nav",
    {},
    back && button([icon("back"), W.back], back, "quiet"),
    mascot,
    step && h("span.step", {}, step),
    [W.step1, W.step2].includes(step) && h("span.meter", { "aria-hidden": "true" }, h("i.on"), h(step === W.step2 ? "i.on" : "i")),
  );
}

export function providerList(items, choose) {
  const list = h("div.list");
  function filter(value) {
    const rows = items
      .filter((item) => `${item.name} ${item.id}`.toLowerCase().includes(value.toLowerCase().trim()))
      .map((item) =>
        button(
          [
            logo(item),
            h("span.grow", {}, item.name, item.detail && h("small", {}, item.detail)),
            item.replaces && h("small.tag", {}, W.ready),
            icon("next"),
          ],
          () => choose(item),
          "item",
        ),
      );
    list.replaceChildren(...(rows.length ? rows : [h("p.note", {}, W.noMatch)]));
  }
  if (items.length <= 8) {
    filter("");
    return h("div.stack", {}, list);
  }
  const search = field({ type: "search", "aria-label": W.search, placeholder: W.search, oninput: () => filter(search.value) });
  keepDraft(search, "search");
  filter(search.value);
  return h("div.stack", {}, h("label.search", {}, icon("search"), search), list);
}

export function outLink(url, text, style) {
  if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) return h("span", {}, text);
  return h("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: style }, text);
}
export function copyButton(content) {
  const copy = button(
    [icon("copy"), W.copy],
    async () => {
      try {
        await navigator.clipboard.writeText(content.textContent);
        copy.replaceChildren(icon("check"), W.copied);
      } catch {
        getSelection().selectAllChildren(content);
      }
    },
    "quiet",
  );
  return copy;
}
