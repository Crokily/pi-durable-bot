import { W, alertBox, button, field, fill, h, icon, keepDraft, logo, notice, reason, say, spinner } from "./ui.js";

export function localServer(api, servers, stopped, power) {
  const url = field({ type: "url", value: servers[0].baseUrl });
  const key = field({ type: "password" });
  const optional = h("small", {}, W.optional);
  const result = h("div.stack");
  let models;
  const draft = keepDraft(url, "local", () => ({ server: server.id, models, model: result.querySelector("input")?.value }));
  let server = servers.find((item) => item.id === draft?.server) || servers[0];
  const error = alertBox();
  const find = h("button.btn.primary", { type: "submit" }, W.find, icon("search"));
  const group = h(
    "fieldset",
    {},
    h("legend", {}, W.server),
    h(
      "div.chips",
      {},
      servers.map((item) =>
        h(
          "label.chip",
          {},
          h("input", {
            type: "radio",
            name: "server",
            checked: item === server,
            onchange() {
              server = item;
              url.value = item.baseUrl;
              reset();
            },
          }),
          logo(item),
          item.id === "local" ? W.otherServer : item.name,
          icon("check"),
        ),
      ),
    ),
  );
  const form = h(
    "form.panel.local",
    { noValidate: true, autocomplete: "off", onsubmit: submit },
    group,
    h("label", {}, W.address, url),
    h("label", {}, W.apiKey, key, optional),
    notice(key),
    error,
    find,
    result,
  );
  url.addEventListener("input", reset);
  key.addEventListener("input", () => reset(false));
  api.signal.addEventListener("abort", () => (key.value = ""));
  reset();
  if (draft?.models) showModels(draft.models, draft.model);

  function reset(clearKey = true) {
    api.cancel("local");
    if (clearKey) key.value = "";
    optional.hidden = !server.keyOptional;
    models = undefined;
    result.replaceChildren();
    error.replaceChildren();
    find.disabled = find.hidden = false;
    find.replaceChildren(W.find, icon("search"));
    say("");
  }

  async function submit(event) {
    event.preventDefault();
    const model = result.querySelector("input");
    const action = model ? result.querySelector(".primary") : find;
    if (action.disabled) return;
    const issue = model ? result.querySelector("[role=alert]") : error;
    issue.replaceChildren();
    function fail(input, message) {
      issue.textContent = message;
      input.focus();
    }
    const baseUrl = url.value.trim();
    for (const [input, n] of [
      [url, 2048],
      [key, 8192],
      [model, 256],
    ]) {
      if (input && input.value.trim().length > n) return fail(input, fill(W.tooLong, { n }));
    }
    if (!URL.canParse(baseUrl) || !["http:", "https:"].includes(new URL(baseUrl).protocol)) return fail(url, W.invalid);
    if (!server.keyOptional && !key.value.trim()) return fail(key, W.empty);
    if (model && !model.value.trim()) return fail(model, W.empty);
    action.disabled = true;
    const busy = model ? fill(W.trying, { model: model.value.trim() }) : W.looking;
    action.replaceChildren(spinner(), busy);
    say(busy);
    if (model) for (const control of form.elements) control.disabled = true;
    const data = await api.local({ server: server.id, baseUrl, apiKey: key.value || undefined, model: model?.value.trim() });
    if (stopped(data)) return;
    say("");
    for (const control of form.elements) control.disabled = false;
    action.replaceChildren(model ? W.addTry : W.find);
    if (model && data.ok) {
      key.value = "";
      return power({ model: data.model, name: data.name || model.value });
    }
    if (!data.ok && (model || data.code !== "no-list")) {
      if (data.code === "unauthorized") {
        reset();
        error.textContent = W.unauthorized;
        return key.focus();
      }
      issue.textContent = reason(data);
      action.scrollIntoView({ block: "nearest" });
      return;
    }
    showModels(data.models || []);
  }

  function showModels(items, restored) {
    find.hidden = true;
    models = items;
    const id = field({ value: restored ?? (items.length === 1 ? items[0].id : "") });
    const chips = h(
      "div.chips",
      {},
      items.map((item) =>
        button(
          item.name || item.id,
          () => {
            id.value = item.id;
            select();
          },
          "chip",
        ),
      ),
    );
    function select() {
      [...chips.children].forEach((chip, i) => chip.setAttribute("aria-pressed", String(id.value === items[i].id)));
    }
    id.addEventListener("input", select);
    select();
    const add = h("button.btn.primary", { type: "submit" }, W.addTry, icon("arrow"));
    result.replaceChildren(items.length ? chips : h("p.note", {}, W.noList), h("label", {}, W.modelId, id), alertBox(), add);
    if (restored !== undefined) return;
    add.scrollIntoView({ block: "nearest" });
    (items.length ? chips.firstChild : id).focus({ preventScroll: true });
  }
  return form;
}
