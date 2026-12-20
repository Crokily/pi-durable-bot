import { follow } from "../init/api.js";
import { mount } from "../init/creature.js";
import {
  W,
  alertBox,
  button,
  copyButton,
  ended,
  field,
  fill,
  h,
  heading,
  icon,
  logo,
  navigation,
  notice,
  outLink,
  plain,
  reason,
  say,
  show,
  spinner,
  time,
} from "../init/ui.js";

export const said = (outcome) =>
  (outcome?.said || []).map((item) => [plain(item.message, ""), ...item.links.flatMap((link) => [" ", outLink(link.url, link.label || link.url)])]);

// Between Start and /login (including the replacement prompt), the server
// knows the choices but not yet which one the person picked.
export function currentSignIn(state) {
  if (state.login) return state.login;
  const { provider, way } = history.state?.pending ?? {};
  const item = state.choices?.[way]?.find((choice) => choice.id === provider);
  if (item) return { provider, way, name: item.name, icon: item.icon };
}

// Both pages use the login link's own choices, replacement check and pi interaction.
// The caller owns the link and decides where Back, expiry and an outcome lead.
export async function signIn(api, item, way, { step, back, retry, expire, finish, resume }) {
  const pending = resume?.login ? undefined : { provider: item.id, way };
  history.replaceState({ panel: "login", pending }, "");
  api.signal.addEventListener("abort", () => history.replaceState(null, ""));
  const provider = item.name;
  const mascot = h("div.mini");
  const headingText = heading(fill(W.signIn, { provider }));
  const panel = h("div.panel.stack.login");
  const error = alertBox();
  const connection = alertBox();
  const meta = h("p.fine");
  const nav = navigation(api, leave, step, mascot);
  const critter = mount(mascot, { signal: api.signal });
  show(h("section.scene", {}, nav, h("div.brand", {}, logo(item), headingText), connection, panel, meta));
  let active = false;
  let leaving = false;
  let starting;
  let question;
  let offset = 0;
  const events = h("ol.steps");
  const prompt = h("div.stack.prompt");
  const progress = h("p.busy");
  const loading = () => panel.replaceChildren(h("p.busy", {}, spinner(), W.loading), error);
  loading();

  async function leave() {
    if (leaving) return;
    leaving = true;
    api.cancel("state");
    panel.querySelectorAll("input").forEach((input) => (input.value = ""));
    if (starting) await starting;
    if (api.signal.aborted) return;
    if (active) {
      const result = await api.decline();
      if (!result) return;
      if (!result.ok && !ended(result)) {
        leaving = false;
        error.replaceChildren(reason(result), button(W.retry, leave, "quiet"));
        // The sign-in still runs: follow it again.
        follow(api, undefined, receive, offline);
        return;
      }
    }
    back();
  }

  function check(result) {
    if (!result || leaving || api.signal.aborted) return false;
    if (ended(result)) {
      expire(result);
      return false;
    }
    if (!result.ok || (result.state === "started" && !result.mine)) {
      panel.replaceChildren(error, button(W.retry, retry));
      error.textContent = result.ok ? W.elsewhere : reason(result);
      return false;
    }
    return true;
  }

  function confirm(onReplace) {
    const go = button(W.replaceGo, () => {
      go.disabled = true;
      onReplace();
    });
    return [h("h2", {}, fill(W.replace, { provider })), h("p", {}, W.replaceNote), h("p.note", {}, W.scope), go];
  }

  function expiry(state) {
    offset = state.now - Date.now();
    meta.replaceChildren(icon("clock"), fill(W.linkUntil, { time: time(state.expires - offset) }));
  }

  if (!resume) {
    const start = await api.start();
    if (!check(start)) return;
  }
  const state = resume ?? await api.state();
  if (!check(state)) return;
  expiry(state);
  if (state.login) {
    // A retry after a lost /login response can find our sign-in already in progress.
    if (state.login.provider === item.id && state.login.way === way) {
      history.replaceState({ panel: "login" }, "");
      active = true;
      if (receive(state) !== false) follow(api, state.version, receive, offline);
      return;
    }
    panel.replaceChildren(error, button(W.retry, retry));
    error.textContent = W.busy;
    return;
  }
  const choice = state.choices?.[way]?.find((choice) => choice.id === item.id);
  if (choice?.replaces) panel.replaceChildren(...confirm(() => begin(choice.stored)), error);
  else begin();

  async function begin(replace) {
    history.replaceState({ panel: "login" }, "");
    loading();
    active = true;
    starting = api.begin(item.id, way, replace);
    const result = await starting;
    if (result && !result.ok && result.code !== "offline") active = false;
    if (!check(result)) return;
    follow(api, undefined, receive, offline);
  }

  function offline(result) {
    if (ended(result) || result.code === "elsewhere") return check(result);
    connection.textContent = W.disconnected;
  }

  function receive(state) {
    if (!check(state)) return false;
    connection.replaceChildren();
    expiry(state);
    const login = state.login ?? state.outcomes?.at(-1);
    if (!login || login.provider !== item.id || login.way !== way) {
      active = false;
      panel.replaceChildren(error, button(W.retry, retry));
      error.textContent = W.superseded;
      return false;
    }
    if (!state.login) {
      active = false;
      finish(login);
      return false;
    }
    if (!events.isConnected) panel.replaceChildren(events, prompt, error, progress);
    // Append new events without replacing a focused link, code, or field.
    const shown = login.events.filter((e) => e.type !== "progress");
    for (let i = 0; i < shown.length; i++) {
      const e = shown[i];
      const key = JSON.stringify(e);
      if (events.children[i]?.eventKey === key) continue;
      const row = eventRow(e);
      row.eventKey = key;
      if (events.children[i]) events.children[i].replaceWith(row);
      else events.append(row);
    }
    while (events.children.length > shown.length) events.lastChild.remove();
    if (login.question?.id !== question?.id) {
      api.cancel(question?.id);
      question = login.question;
      progress.before(error);
      prompt.replaceChildren();
      error.replaceChildren();
      if (question) {
        if (question.type === "replace") prompt.append(...confirm(() => answer(question, "replace")));
        else prompt.append(questionForm(question, answer, error));
        say(question.message || W.replaceGo);
        if (!events.childElementCount && !matchMedia("(pointer:coarse)").matches) prompt.querySelector("input")?.focus();
      }
    }
    const hasLink = !!events.querySelector("a.btn");
    if (hasLink && question) {
      prompt.style.setProperty("--number", `"${events.childElementCount + 1}"`);
      prompt.classList.add("numbered");
    } else prompt.classList.remove("numbered");
    function primary(next) {
      events.querySelectorAll(".btn").forEach((link, i) => link.classList.toggle("primary", !next && i === 0));
      prompt.querySelector(".btn")?.classList.toggle("primary", next);
    }
    primary(!hasLink || !!prompt.querySelector("input")?.value || !!events.querySelector(".opened"));
    events.onclick = (e) => {
      const link = e.target.closest(".btn");
      if (link && question) {
        link.classList.add("opened");
        primary(true);
      }
    };
    prompt.oninput = () => primary(true);
    const latest = login.events.find((e) => e.type === "progress");
    const status = latest ? plain(latest.message, W.loading) : !question ? (hasLink ? W.automatic : W.loading) : "";
    progress.replaceChildren();
    if (status) progress.append(spinner(), h("span", {}, status, hasLink && latest && !question && h("small", {}, W.automatic)));
    critter.flag("thinking", !question);
  }

  async function answer(q, value) {
    if (q !== question || leaving) return;
    const buttons = prompt.querySelectorAll("button,input");
    buttons.forEach((b) => (b.disabled = true));
    error.replaceChildren();
    const result = await api.answer(q.id, value);
    if (!result || leaving || q !== question) return;
    if (ended(result)) return expire(result);
    if (!result.ok) {
      error.textContent = reason(result);
      buttons.forEach((b) => (b.disabled = false));
      prompt.querySelector("input")?.focus();
    }
  }

  function eventRow(event) {
    const row = h("li.stack");
    if (event.type === "auth_url") {
      if (event.instructions) row.append(h("p", {}, plain(event.instructions, W.open)));
      row.append(outLink(event.url, [W.open, icon("open")], "btn"));
    } else if (event.type === "device_code") {
      const host = URL.canParse(event.verificationUri) ? new URL(event.verificationUri).host : provider;
      const code = h("code", {}, event.userCode);
      row.append(
        h("p", {}, fill(W.deviceCode, { host })),
        h("div.device", {}, code, copyButton(code)),
        outLink(event.verificationUri, [fill(W.openSite, { host }), icon("open")], "btn"),
      );
      if (event.expiresAt) row.append(h("small", {}, fill(W.codeUntil, { time: time(event.expiresAt - offset) })));
    } else {
      row.append(h("p", {}, plain(event.message)));
      for (const link of event.links || []) row.append(outLink(link.url, link.label || link.url));
    }
    return row;
  }
}

function questionForm(q, answer, error) {
  if (q.type === "select") {
    return h(
      "div.stack",
      {},
      h("strong", {}, q.message),
      q.options.map((opt) =>
        button(
          [
            h("span.grow", {}, opt.label, opt.description && h("small", {}, opt.description), opt.recommended && h("small.tag", {}, W.remote)),
            icon("next"),
          ],
          () => answer(q, opt.id),
          "item",
        ),
      ),
      q.hidden?.length ? h("p.note", {}, fill(W.hiddenWays, { ways: q.hidden.join(", ") })) : null,
    );
  }
  const secret = q.type === "secret" || q.type === "manual_code";
  const input = field({ type: secret ? "password" : "text", placeholder: q.placeholder || "" });
  const form = h(
    "form",
    {
      autocomplete: "off",
      onsubmit(e) {
        e.preventDefault();
        if (secret && !input.value.trim()) return (error.textContent = W.empty);
        if (input.value.length > 8192) return (error.textContent = fill(W.tooLong, { n: 8192 }));
        answer(q, input.value);
        if (secret) input.value = "";
      },
    },
    h("label", {}, q.message, input),
    secret && notice(input),
    error,
    h("button.btn.primary", { type: "submit" }, W.continue, icon("arrow")),
    q.type === "manual_code" && h("details", {}, h("summary", {}, W.pasteHelp), h("p.note", {}, W.pasteHint)),
  );
  return form;
}
