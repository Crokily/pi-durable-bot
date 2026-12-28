import { requests, chatPath, loginPath } from "./api.js";
import { mount, position } from "./creature.js";
import { currentSignIn, said, signIn } from "../login/sign-in.js";
import { languageMenu } from "./language.js";
import { localServer } from "./local.js";
import {
  W,
  app,
  alertBox,
  button,
  end,
  ended,
  facts,
  field,
  fill,
  h,
  heading,
  icon,
  keepDraft,
  logo,
  navigation,
  plain,
  providerList,
  reason,
  reduced,
  say,
  show,
  spinner,
  waitForBot,
} from "./ui.js";

// Once chat Start succeeds, the bridge's navigation loads the chosen language.
let goingToChat = false;
const language = languageMenu(() => !goingToChat);
app.before(language);
let scope = requests();
let login;
let firstGrid = true;
let name = "Pots";
/** The model that answered, which the bot is made with: {model, name}. */
let choice = null;
/** The bot a create began that did not start: {id, name, model, modelName}. A press again starts it. */
let reserved = null;

// One screen owns the requests, timers, keyboard shortcuts and actor it starts.
function enter(prefix) {
  scope.dispose();
  scope = requests(prefix);
  return scope;
}

// Back can reopen the picker even though the server still has a working model.
function rememberPanel(panel) {
  history.replaceState({ panel }, "");
  scope.signal.addEventListener("abort", () => history.replaceState(null, ""));
}

function stopped(result) {
  if (!result) return true;
  const elsewhere = result.code === "elsewhere" || (["started", "made"].includes(result.state) && !result.mine);
  if (!elsewhere && !ended(result)) return false;
  scope.dispose();
  if (elsewhere) end(W.elsewhere, W.otherBrowser);
  else if ((result.code ?? result.state) === "cancelled") end(W.cancelled, W.nothing);
  else end(result.code === "missing" ? W.missing : W.ended, W.newSetup);
  return true;
}

function step(title, back, ...children) {
  const mascot = h("div.mini");
  const pet = mount(mascot, { signal: scope.signal });
  show(h("section.scene", {}, navigation(scope, back, W.step1, mascot), heading(title), children));
  return pet;
}

function retryStep(title, result, retry) {
  step(title, grid, h("div", { role: "alert" }, reason(result)), button(W.retry, retry));
}

const welcome = app.querySelector(".welcome");
const go = app.querySelector("#go");
const cancel = app.querySelector("#cancel");
const issue = app.querySelector("[role=alert]");
app.querySelector("h1").focus({ preventScroll: true });
if (go) {
  for (const el of app.querySelectorAll("[data-icon]")) el.prepend(icon(el.dataset.icon));
  go.append(icon("arrow"));
  mount(welcome, { signal: scope.signal }).drop();
  go.onclick = () => consent(true);
  cancel.onclick = () => consent(false);
  boot();
} else {
  // A reload between creation and chat Start still needs the one-time code from state.
  app.querySelector("#resume").onclick = boot;
}

async function consent(accept) {
  go.disabled = cancel.disabled = true;
  issue.replaceChildren();
  // The state read never starts a link. A deliberate click supersedes a slow read.
  scope.cancel("state");
  const result = await (accept ? scope.start() : scope.decline());
  if (stopped(result)) return;
  if (result.code === "not-running") return waitForBot(issue);
  if (!result.ok) {
    go.disabled = cancel.disabled = false;
    issue.textContent = reason(result);
    return;
  }
  if (!accept) {
    scope.dispose();
    return end(W.cancelled, W.nothing);
  }
  login = result.login;
  grid();
}

async function boot() {
  const state = await scope.state();
  if (stopped(state)) return;
  if (!state.ok) {
    issue.replaceChildren(reason(state), button(W.retry, boot, "quiet"));
    return;
  }
  issue.replaceChildren();
  if (state.state === "made" && state.bot) return bridge(state.bot);
  if (state.state === "started" && state.mine) {
    const panel = history.state?.panel;
    login = state.login;
    reserved = state.reserved || null;
    if (reserved) {
      history.replaceState(null, "");
      return nameStep();
    }
    if (panel && panel !== "login") return grid(panel);
    if (state.choice?.ok && !panel) {
      choice = { model: state.choice.model, name: state.choice.name };
      return nameStep();
    }
    if (login) {
      const active = await enter(loginPath(login)).state();
      if (!active) return;
      const current = active.mine && currentSignIn(active);
      if (current) {
        const { provider, name, icon, way } = current;
        return connect({ id: provider, name, icon }, way, false, active);
      }
    }
    return grid();
  }
  go.disabled = cancel.disabled = false;
}

async function grid(panel) {
  const origin = firstGrid && welcome.isConnected ? position(welcome) : null;
  const api = enter();
  rememberPanel("grid");
  const mascot = h("div.mini");
  const pet = mount(mascot, { signal: api.signal });
  const content = h("div.busy", {}, spinner(), W.loading);
  const screen = h("section.scene.ais", {}, navigation(api, null, W.step1, mascot), heading(W.whichAI), h("p", {}, W.lead), content);
  show(screen);
  if (origin) pet.moveFrom(origin, true);
  const ai = await api.ais();
  if (stopped(ai)) return;
  if (!ai.ok) {
    content.replaceWith(h("div", { role: "alert" }, reason(ai)), button(W.retry, grid));
    return;
  }
  function local() {
    const api = enter();
    rememberPanel("local");
    step(W.serverTitle, grid, localServer(api, ai.local, stopped, power));
  }
  if (panel === "local" && ai.local.length) return local();
  if (panel === "more" && ai.more.length) return list(ai.more, "oauth");
  if (panel === "apiKey" && ai.apiKey.length) return list(ai.apiKey, "api_key");
  if (panel?.provider) {
    const item = ai.ready.find((item) => item.id === panel.provider);
    if (item) return models(item, item.signedIn ? "oauth" : "api_key");
  }
  const tiles = h("div.tiles");
  function tile(item, choose, ready = false) {
    const mark = logo(item);
    if (item.glyph) mark.classList.add("glyph");
    tiles.append(
      button(
        [mark, h("span.grow", {}, h("b", {}, item.name), item.detail && h("small", {}, item.detail)), ready ? h("span.tag", {}, W.ready) : icon("next")],
        choose,
        "item tile",
      ),
    );
  }
  for (const item of ai.ready) tile(item, () => models(item, item.signedIn ? "oauth" : "api_key"), true);
  for (const item of ai.subscriptions) {
    const detail = ["agy", "+pi-agy"].includes(item.id) ? W.googleDetail : item.id === "anthropic" ? "Anthropic" : null;
    tile({ ...item, detail: item.detail || detail }, () => connect(item, "oauth"));
  }
  const sample = (items) =>
    items
      .slice(0, 3)
      .map((i) => i.name)
      .join(document.documentElement.lang.startsWith("zh") ? "、" : ", ");
  if (ai.more.length) tile({ name: W.more, detail: sample(ai.more), glyph: "more" }, () => list(ai.more, "oauth"));
  if (ai.apiKey.length) tile({ name: W.apiKey, detail: sample(ai.apiKey), glyph: "key" }, () => list(ai.apiKey, "api_key"));
  if (ai.local.length) tile({ name: W.local, detail: sample(ai.local), glyph: "local" }, local);
  content.replaceWith(tiles);
  if (firstGrid && !reduced.matches) {
    const entrance = [...tiles.children].map((el, i) =>
      el.animate([{ transform: "translateY(10px)" }, { transform: "none" }], { duration: 280, delay: i * 32, easing: "ease-out" }),
    );
    const finish = () => entrance.forEach((animation) => animation.finish());
    for (const event of ["keydown", "pointerdown"]) window.addEventListener(event, finish, { signal: api.signal, once: true });
  }
  firstGrid = false;
}

function list(items, way) {
  enter();
  const key = way === "api_key";
  rememberPanel(key ? "apiKey" : "more");
  step(
    key ? W.keyTitle : W.more,
    grid,
    key && h("p", {}, W.keyNote),
    providerList(items, (item) => connect(item, way)),
  );
}

async function connect(item, way, fresh = false, resume) {
  const retry = () => connect(item, way, true);
  if (!login || fresh || item.id === "+pi-agy") {
    const api = enter();
    rememberPanel("login");
    step(fill(W.signIn, { provider: item.name }), grid, h("p.busy", {}, spinner(), W.loading));
    if (!login || fresh) {
      const result = await api.fresh();
      if (stopped(result)) return;
      if (!result.ok || !result.login) return retryStep(item.name, result, retry);
      login = result.login;
    }
    if (item.id === "+pi-agy") {
      const result = await api.addAgy();
      if (stopped(result)) return;
      if (!result.ok) return retryStep(item.name, result, retry);
      const ai = await api.ais();
      if (stopped(ai)) return;
      if (!ai.ok) return retryStep(item.name, ai, retry);
      item = ai.subscriptions.find((i) => i.id === (result.provider || "agy")) || { ...item, id: result.provider || "agy" };
    }
  }
  signIn(enter(loginPath(login)), item, way, {
    resume,
    step: W.step1,
    back: grid,
    retry,
    expire() {
      enter();
      login = null;
      step(W.expiredLogin, grid, button(W.fresh, retry));
    },
    async finish(outcome) {
      const api = enter();
      step(item.name, grid, h("p.busy", {}, spinner(), W.loading));
      const ai = await api.ais();
      if (stopped(ai)) return;
      if (!ai.ok) return retryStep(item.name, ai, grid);
      if (outcome.ok && !outcome.judge) return models(ai.ready.find((i) => i.id === item.id) || item, way, outcome);
      enter();
      if (outcome.ok)
        return step(
          fill(W.signedIn, { provider: item.name }),
          grid,
          ...said(outcome).map((line) => h("p", {}, line)),
          h("p", {}, W.judgeOnly),
          outcome.judgeProblem && h("div", { role: "alert" }, plain(outcome.judgeProblem, W.noAnswer)),
          button(W.pickMain, grid),
        );
      if (outcome.cancelled) return step(W.loginCancelled, grid, button(W.retry, retry));
      step(
        fill(W.loginFailed, { provider: item.name }),
        grid,
        h("div", { role: "alert" }, outcome.refused ? W.keyRefused : outcome.superseded ? W.superseded : outcome.noConnection ? facts.noConnection : plain(outcome.error)),
        button(W.retry, retry),
      );
    },
  });
}

async function models(item, way, outcome) {
  const api = enter();
  rememberPanel({ provider: item.id });
  const box = h("div.stack", {}, h("p.busy", {}, spinner(), W.loading));
  const pet = step(W.whichModel, grid, ...said(outcome).map((line) => h("p", {}, line)), h("p", {}, W.modelNote), box);
  const retry = () => connect(item, way);
  const again = () => button(way === "api_key" ? W.againKey : W.again, retry, "quiet");
  const data = await api.models(item.id);
  if (stopped(data)) return;
  if (!data.ok) return retryStep(W.whichModel, data, () => models(item, way, outcome));
  if (!data.models.length) return box.replaceChildren(h("p", {}, W.noModels), again());
  box.replaceChildren();
  let others = false;
  for (const model of data.models) {
    const error = alertBox();
    const status = h("small");
    const arrow = icon("next");
    const pick = button(
      [
        model.recommended && logo(item),
        h("span.grow", {}, model.recommended && h("span.tag", {}, W.recommended), h("b", {}, model.name), h("code", {}, model.ref), status),
        arrow,
      ],
      test,
      model.recommended ? "item model best" : "item model",
    );
    if (!model.recommended && !others && box.childElementCount) {
      box.append(h("h2", {}, W.otherModels));
      others = true;
    }
    box.append(h("div.list", {}, pick, error));
    if (outcome?.modelProblem && outcome.model === model.ref) error.replaceChildren(outcome.noConnection ? facts.noConnection : plain(outcome.modelProblem, W.noAnswer), again());
    async function test() {
      error.replaceChildren();
      pet.flag("thinking", true);
      pet.eyes("narrow");
      for (const b of box.querySelectorAll("button")) b.disabled = true;
      pick.classList.add("testing");
      const busy = spinner();
      arrow.replaceWith(busy);
      status.textContent = fill(W.trying, { model: model.name });
      say(status.textContent);
      const result = await api.tryModel(model.ref);
      if (stopped(result)) return;
      if (result.ok) return power({ model: result.model || model.ref, name: result.name || model.name });
      pet.flag("thinking", false);
      pet.eyes("");
      busy.replaceWith(arrow);
      status.textContent = "";
      say("");
      pick.classList.remove("testing");
      for (const b of box.querySelectorAll("button")) b.disabled = false;
      error.replaceChildren(reason(result, W.noAnswer), h("div.actions", {}, button(W.retry, test, "quiet"), again()));
      error.scrollIntoView({ block: "nearest" });
      pick.focus({ preventScroll: true });
    }
  }
}

/** A moment of the animation: next after duration, or at once on a key or click. Whichever comes first ends both. */
function moment(api, duration, next) {
  const life = new AbortController();
  api.signal.addEventListener("abort", () => life.abort(), { once: true });
  const go = () => {
    if (life.signal.aborted) return;
    life.abort();
    next();
  };
  const timer = setTimeout(go, reduced.matches ? 0 : duration);
  life.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  const skip = (e) => {
    if (e.isComposing || language.contains(e.target)) return;
    e.preventDefault();
    go();
  };
  for (const event of ["keydown", "click"]) window.addEventListener(event, skip, { signal: life.signal, once: true });
}

function power(answered) {
  choice = answered;
  const api = enter();
  const slot = h("div.power");
  show(h("section.scene.center", {}, slot, heading(fill(W.answered, { model: answered.name }))));
  const pet = mount(slot, { signal: api.signal, pose: "powered" });
  pet.eyes("shine");
  pet.sparks();
  moment(api, 1850, nameStep);
}

function nameStep() {
  const api = enter();
  // After a failed start the bot is begun: its name and model stay, and the button starts it again.
  if (reserved) name = reserved.name;
  const model = reserved ? { model: reserved.model, name: reserved.modelName } : choice;
  const input = field({ value: name, "aria-label": W.name, readOnly: !!reserved });
  if (!reserved) keepDraft(input, "name");
  const slot = h("div.crouch");
  const error = alertBox();
  const go = h("button.btn.primary", { type: "submit" }, icon("spark"), W.bring);
  const form = h("form", { onsubmit: create }, input, error, go);
  const pet = mount(slot, { pose: "crouch", input, signal: api.signal });
  const nav = navigation(
    api,
    () => {
      if (!go.disabled && !input.readOnly) grid();
    },
    W.step2,
  );
  show(h("section.scene.name.center", {}, nav, heading(W.name), h("p", {}, W.nameNote), model && h("p.note", {}, fill(W.withModel, { model: model.name })), form, slot));
  if (reserved) {
    nav.querySelector("button").disabled = true;
    error.textContent = W.startFailed;
    go.replaceChildren(icon("spark"), W.retry);
    go.focus({ preventScroll: true });
  } else {
    input.focus({ preventScroll: true });
    input.select();
  }
  async function create(e) {
    e.preventDefault();
    if (go.disabled) return;
    const value = input.value.trim();
    if (!value || value.length > 80) {
      error.textContent = value ? fill(W.tooLong, { n: 80 }) : W.empty;
      return input.focus();
    }
    name = value;
    error.replaceChildren();
    go.disabled = input.disabled = nav.querySelector("button").disabled = true;
    go.replaceChildren(spinner(), fill(W.waking, { name }));
    pet.eyes("narrow");
    const result = await api.create(name, model?.model, facts.lang);
    if (result?.code === "no-model") return grid();
    if (result?.code === "offline" || result?.http === 410) {
      // Creation may have succeeded just before the connection dropped.
      const state = await api.state();
      if (!state) return;
      if (state.mine && state.bot) return bridge(state.bot);
    }
    if (stopped(result)) return;
    if (result.ok) return bridge({ ...result.bot, chat: result.chat, handoff: result.handoff });
    input.readOnly = result.code !== "invalid" && result.code !== "busy";
    if (input.readOnly && model) reserved = { id: "", name, model: model.model, modelName: model.name };
    nav.querySelector("button").disabled = input.readOnly;
    go.disabled = input.disabled = false;
    go.replaceChildren(icon("spark"), W.retry);
    pet.eyes("");
    error.textContent = reason(result, W.startFailed);
    if (!input.readOnly) input.focus();
    else go.focus();
  }
}

/** A fresh hand-off to the made bot's chat, from the setup link: when there was none, or its Start's answer was lost. */
async function handOff(bot, error) {
  const setup = enter();
  const slot = h("div.bridge");
  show(h("section.scene.center", {}, slot, heading(fill(W.waking, { name: bot.name })), error));
  mount(slot, { signal: setup.signal, pose: "spin" }).eyes("happy");
  const result = await setup.handoff();
  if (!result) return;
  if (result.ok) return bridge({ ...bot, chat: result.chat, handoff: result.handoff }, true);
  if (ended(result) || result.code === "elsewhere") {
    setup.dispose();
    return end(W.ended, W.newChat);
  }
  error.replaceChildren(reason(result), button(W.retry, () => handOff(bot, alertBox()), "quiet"));
}

async function bridge(bot, fresh = false) {
  const path = chatPath(bot.chat);
  if (!path || !bot.handoff) return handOff(bot, alertBox());
  const api = enter(path);
  const slot = h("div.bridge");
  const error = alertBox();
  const title = heading(fill(W.waking, { name: bot.name }));
  show(h("section.scene.center", {}, slot, title, error));
  const pet = mount(slot, { signal: api.signal, pose: "spin" });
  pet.eyes("happy");
  let complete = false;
  function advance() {
    if (goingToChat && complete) location.replace(path + "#welcome");
  }
  function shine() {
    pet.flag("logo", true);
  }
  if (reduced.matches) shine();
  else {
    const timer = setTimeout(shine, 350);
    api.signal.addEventListener("abort", () => clearTimeout(timer));
  }
  moment(api, 910, () => {
    pet.skip();
    shine();
    complete = true;
    advance();
  });
  const result = await api.start(bot.handoff);
  if (!result) return;
  if (!result.ok) {
    // The hand-off was used, and its answer lost: a fresh one, once.
    if (result.code === "elsewhere" && !fresh) return handOff(bot, error);
    if (ended(result) || result.code === "elsewhere") {
      goingToChat = true;
      return location.replace(path);
    }
    error.replaceChildren(
      reason(result),
      button(W.retry, () => bridge(bot), "quiet"),
    );
    return;
  }
  goingToChat = true;
  advance();
}
