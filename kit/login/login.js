import { follow, requests } from "../init/api.js";
import { languageMenu } from "../init/language.js";
import { mount } from "../init/creature.js";
import { W, app, alertBox, button, ended, end, facts, fill, h, heading, icon, navigation, plain, providerList, reason, show, time, waitForBot } from "../init/ui.js";
import { currentSignIn, said, signIn } from "./sign-in.js";

app.before(languageMenu());
let api = requests();
function reset() {
  api.dispose();
  api = requests();
  return api;
}
function expire(result) {
  api.dispose();
  // pots login --link stops its page server as soon as Done succeeds.
  if (result?.state === "done" || result?.code === "done") {
    // "All set" only when a sign-in was kept.
    const title = result.signedIn === 0 ? W.loginClosed : W.loginDone;
    document.title = title;
    return end(title, W.close);
  }
  location.reload();
}
function failed(result, box) {
  if (ended(result)) return expire(result);
  if (result.code === "elsewhere") {
    api.dispose();
    return end(W.elsewhere, W.otherBrowser);
  }
  box.textContent = reason(result);
}

const go = app.querySelector("#go");
const welcome = mount(app.querySelector(".welcome"), { signal: api.signal });
welcome.drop();
app.querySelector("h1").focus();
async function start(pressed) {
  const box = app.querySelector("[role=alert]");
  go.disabled = true;
  box.replaceChildren();
  if (pressed) {
    const result = await api.start();
    if (!result) return;
    if (!result.ok) return notStarted(result, box);
  }
  const state = await api.state();
  if (!state) return;
  if (!state.ok || ended(state)) return notStarted(state, box);
  if (state.state === "started") {
    if (!state.mine) {
      api.dispose();
      return end(W.elsewhere, W.otherBrowser);
    }
    const login = currentSignIn(state);
    if (login) return begin({ id: login.provider, name: login.name, icon: login.icon }, login.way, state);
    if (history.state?.panel !== "choose" && state.outcomes?.length) return outcome(state.outcomes.at(-1));
    return choose(state);
  }
  app.querySelector("#expires").prepend(fill(W.linkUntil, { time: time(state.expires - state.now + Date.now()) }) + " · ");
  go.disabled = false;
}

function notStarted(result, box) {
  if (result.code === "not-running") return waitForBot(box);
  go.disabled = false;
  failed(result, box);
}
go.onclick = () => start(true);
start(false);

function begin(item, way, resume) {
  signIn(reset(), item, way, { step: fill(W.loginTitle, facts), back: refresh, finish: outcome, expire, retry: refresh, resume });
}

async function refresh() {
  const scope = reset();
  history.replaceState({ panel: "choose" }, "");
  const state = await scope.state();
  if (!state) return;
  if (ended(state)) return expire(state);
  if (!state.ok) return end(fill(W.loginTitle, facts), reason(state), button(W.retry, refresh));
  if (state.login) return begin({ id: state.login.provider, name: state.login.name, icon: state.login.icon }, state.login.way, state);
  choose(state);
}

function choose(state) {
  const scope = reset();
  const mascot = h("div.mini");
  mount(mascot, { signal: scope.signal });
  const box = alertBox();
  const tabs = h("div.actions.tabs");
  const list = h("div");
  const choices = Object.entries(state.choices || {})
    .map(([way, items]) => [way, items.filter((item) => !facts.provider || item.id === facts.provider)])
    .filter(([, items]) => items.length);
  // The chosen tab isn't part of the sign-in yet. Keep it through a language change.
  const selected = choices.findIndex(([way]) => way === history.state?.way);
  scope.signal.addEventListener("abort", () => history.replaceState(null, ""));
  for (const [way, items] of choices) {
    const tab = button(
      way === "oauth" ? W.subscription : W.apiKey,
      () => {
        history.replaceState({ panel: "choose", way }, "");
        for (const other of tabs.children) other.setAttribute("aria-pressed", String(other === tab));
        list.replaceChildren(providerList(items, (item) => begin(item, way)));
      },
      "quiet",
    );
    tabs.append(tab);
  }
  if (tabs.firstChild) (tabs.children[selected] || tabs.firstChild).click();
  else list.textContent = W.noModels;
  const until = fill(W.linkUntil, { time: time(state.expires - state.now + Date.now()) });
  const nav = navigation(scope, null, until, mascot);
  nav.append(button(W.done, () => done(box, watch), "quiet"));
  show(h("section.scene", {}, nav, heading(fill(W.loginTitle, facts)), h("p", {}, W.scope), box, choices.length > 1 && tabs, list));
  if (choices.length === 1) list.prepend(h("p.note", {}, tabs.firstChild.textContent));
  let version = state.version;
  function watch() {
    follow(
      scope,
      version,
      (next) => {
        if (ended(next)) return expire(next);
        version = next.version;
        box.replaceChildren();
        if (next.login) begin({ id: next.login.provider, name: next.login.name, icon: next.login.icon }, next.login.way, next);
        else if (next.outcomes?.length > state.outcomes?.length) outcome(next.outcomes.at(-1));
      },
      (result) => failed(result, box),
    );
  }
  watch();
}

function outcome(result) {
  const scope = reset();
  const slot = h("div.welcome");
  mount(slot, { signal: scope.signal, pose: result.ok ? "logo" : "" });
  const title = result.ok ? W.signedIn : result.cancelled ? W.loginCancelled : W.loginFailed;
  const details = [];
  if (result.ok) {
    if (result.replaced) details.push(W.replaced);
    details.push(...said(result));
    if (result.model) details.push(result.modelProblem ? (result.noConnection ? facts.noConnection : plain(result.modelProblem, W.noAnswer)) : fill(W.modelReady, result));
    if (result.judge) details.push(result.judgeProblem ? plain(result.judgeProblem, W.noAnswer) : fill(W.judgeReady, { model: result.judge }));
    if (!result.model && !result.judge) details.push(W.noModels);
  } else if (!result.cancelled) details.push(result.refused ? W.keyRefused : result.superseded ? W.superseded : result.noConnection ? facts.noConnection : plain(result.error));
  const box = alertBox();
  show(
    h(
      "section.scene.center",
      {},
      !result.ok && navigation(scope, refresh, fill(W.loginTitle, facts)),
      slot,
      heading(fill(title, { provider: result.name })),
      details.map((text) => h("p", {}, text)),
      box,
      h(
        "div.actions",
        {},
        button(W.done, () => done(box), result.ok ? "btn primary" : "quiet"),
        result.ok
          ? !facts.provider && button(W.another, refresh, "quiet")
          : button([W.retry, icon("arrow")], () => begin({ id: result.provider, name: result.name, icon: result.icon }, result.way)),
      ),
    ),
  );
}

/** Done: the link ends. When that fails, the screen follows the link's state again. */
async function done(box, again) {
  api.cancel("state");
  const result = await api.done();
  if (!result) return;
  if (result.ok) return expire({ state: "done", signedIn: result.signedIn });
  failed(result, box);
  if (!ended(result) && result.code !== "elsewhere") again?.();
}
