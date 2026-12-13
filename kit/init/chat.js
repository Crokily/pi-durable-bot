import { follow, requests } from "./api.js";
import { mount } from "./creature.js";
import { languageMenu } from "./language.js";
import { composer } from "./composer.js";
import { thread } from "./thread.js";
import { W, alertBox, app, button, ended, end, facts, fill, h, heading, icon, plain, reason, reduced, say, show, time } from "./ui.js";

const language = languageMenu();
const api = requests();
const { signal } = api;
const title = document.title;
const name = facts.name;

function close(done = false, elsewhere = false) {
  api.dispose();
  document.title = title;
  app.before(language);
  app.classList.remove("chat");
  app.removeAttribute("style");
  if (elsewhere) end(W.elsewhere, W.otherBrowser);
  else end(done ? W.chatDone : W.ended, facts.local ? W.newChatHere : W.newChat);
}

function stopped(result) {
  if (!result || signal.aborted) return true;
  if (result.code === "elsewhere") close(false, true);
  // A poll may hear of Done before Done's own answer comes.
  else if (ended(result)) close(result.code === "done");
  else return false;
  return true;
}

function start() {
  app.before(language);
  const go = app.querySelector("#go");
  const issue = app.querySelector("[role=alert]");
  const actor = mount(app.querySelector(".welcome"), { pose: "logo", still: true });
  app.querySelector("h1").focus();
  go.append(icon("arrow"));
  go.onclick = async () => {
    go.disabled = true;
    issue.replaceChildren();
    const result = await api.start();
    if (stopped(result)) return;
    if (result.ok) {
      actor.dispose();
      chat();
    } else {
      go.disabled = false;
      issue.textContent = reason(result);
    }
  };
}

function chat() {
  const avatar = h("div.avatar");
  const state = h("span.state");
  const info = h("div.info");
  const trouble = alertBox();
  const doneError = alertBox();
  const done = button(
    W.done,
    async () => {
      done.disabled = true;
      doneError.replaceChildren();
      const result = await api.done();
      if (stopped(result)) return;
      if (result.ok) return close(true);
      done.disabled = false;
      doneError.textContent = reason(result);
    },
    "btn",
  );
  const identity = h("div.identity", {}, avatar, h("div.grow", {}, heading(name), state), language, done);
  const top = h("header", {}, identity, h("div.details", {}, info, trouble, doneError));
  // Quiet while the first history goes in; then new messages are announced.
  const log = h("div.log", { role: "log", "aria-label": title, "aria-relevant": "additions text", "aria-live": "off" });
  const sync = thread(api, log, stopped);
  const small = h("div.mini");
  const working = h("div.working", { hidden: true }, small, fill(W.workingLine, { name }));
  const blank = h("p.blank", {}, fill(W.emptyThread, { name }));
  const area = h("div.history", { tabindex: 0 }, h("div.column", {}, blank, log, working));
  const jump = button(W.newMessages, scroll, "btn");
  jump.hidden = true;
  const footer = h("footer", {}, jump, composer(api, stopped, scroll));
  app.classList.add("chat");
  mount(avatar, { pose: "logo", signal, still: true });
  mount(small, { pose: "thinking", signal, still: true });
  show(top, area, footer);
  if (location.hash === "#welcome") {
    history.replaceState(null, "", "./");
    if (!reduced.matches) {
      const rect = avatar.getBoundingClientRect();
      top.classList.add("arriving");
      const flight = avatar.animate(
        [{ transform: `translate(${innerWidth / 2 - rect.x - rect.width / 2}px,${innerHeight / 2 - rect.y - 60}px) scale(2.5)` }, { transform: "none" }],
        { duration: 460, easing: "cubic-bezier(.2,.6,.2,1)" },
      );
      // The skip listeners go with the flight, whichever ends first.
      const skipping = new AbortController();
      flight.onfinish = () => {
        top.classList.remove("arriving");
        skipping.abort();
      };
      const skip = () => flight.finish();
      for (const event of ["pointerdown", "keydown"]) window.addEventListener(event, skip, { signal: AbortSignal.any([signal, skipping.signal]), once: true });
    }
  }

  let pinned = true;
  let unread = 0;
  function scroll() {
    area.scrollTop = area.scrollHeight;
    jump.hidden = pinned = true;
  }
  area.onscroll = () => {
    pinned = area.scrollHeight - area.clientHeight - area.scrollTop < 45;
    if (pinned) jump.hidden = true;
  };
  const size = new ResizeObserver(() => {
    if (pinned) scroll();
  });
  size.observe(area);
  size.observe(log);
  signal.addEventListener("abort", () => size.disconnect());
  if (window.visualViewport) {
    function sizeToKeyboard() {
      app.style.height = visualViewport.height + "px";
      app.style.top = visualViewport.offsetTop + "px";
    }
    sizeToKeyboard();
    visualViewport.addEventListener("resize", sizeToKeyboard, { signal });
    visualViewport.addEventListener("scroll", sizeToKeyboard, { signal });
  }
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) {
        unread = 0;
        document.title = title;
      }
    },
    { signal },
  );

  let current;
  let since;
  let last;
  // This browser's clock less the computer's, so that the bot's work since a time of the computer counts right here.
  let skew = 0;
  function tick() {
    if (since == null) return;
    const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
    state.textContent = fill(W.working, { n: seconds });
  }
  const clock = setInterval(tick, 1000);
  signal.addEventListener("abort", () => clearInterval(clock));

  function status(value) {
    const key = JSON.stringify(value);
    if (key === last) return;
    last = key;
    current = value;
    const { running, busy, children, waiting, holds, lastError, definitionError, notRunning, channels } = value;
    const kind = !running
      ? "off"
      : waiting
        ? "waiting"
        : busy
          ? "working"
          : lastError
            ? "stopped"
            : holds?.length
              ? "held"
              : children
                ? "helpers"
                : "online";
    const helpers = children === 1 ? W.helper : fill(W.helpers, { n: children });
    state.dataset.kind = kind;
    since = kind === "working" ? (busy.since != null ? busy.since + skew : (since ?? Date.now())) : null;
    working.hidden = since === null;
    if (since !== null) tick();
    else state.textContent = kind === "helpers" ? helpers : W[kind];
    say(state.textContent);
    info.replaceChildren();
    const banner = (...parts) => info.append(h("p.banner", {}, parts.filter(Boolean).join(" ")));
    if (!running) banner(notRunning && plain(notRunning, W.off), fill(W.queued, facts));
    else if (waiting) {
      const until = waiting.until && time(waiting.until);
      const next = waiting.next && time(waiting.next);
      banner(
        plain(waiting.cause, W.waiting),
        until && until !== next && fill(W.until, { time: until }),
        next ? fill(W.next, { name, time: next }) : fill(W.waitingNote, facts),
        W.kept,
      );
    } else if (kind === "stopped") banner(plain(lastError.error, W.noAnswer));
    if (running && definitionError) banner(fill(W.brokenDefinition, { name, error: plain(definitionError) }));
    for (const hold of holds || []) banner(W.held, "·", hold.model, "·", plain(hold.why));
    if (children && kind !== "helpers") info.append(h("small", {}, helpers));
    if (channels?.length) info.append(h("small", {}, W.channels + " · " + channels.join(", ")));
  }

  function receive(data) {
    if (stopped(data)) return false;
    if (!data.status || !Array.isArray(data.lines) || !Array.isArray(data.open)) return offline({ code: "offline" });
    const first = !current;
    if (typeof data.now === "number") skew = Date.now() - data.now;
    trouble.replaceChildren();
    status(data.status);
    const count = sync(data.lines, data.open);
    blank.hidden = !!log.childElementCount;
    if (first) log.setAttribute("aria-live", "polite");
    if (first || pinned) scroll();
    else if (count) jump.hidden = false;
    if (!first && document.hidden && count) {
      unread += count;
      document.title = `(${unread}) ${title}`;
    }
  }
  function offline(result, failures) {
    // The host can briefly lose track of the bot while the gateway restarts.
    if (result.code === "missing" && current && failures < 4) result = { code: "offline" };
    if (stopped(result)) return false;
    // The bot stops now; the link lives, and the next answer comes from the stopped bot's own links.
    if (result.code === "not-running") {
      trouble.replaceChildren();
      return status({ running: false });
    }
    last = null;
    since = null;
    working.hidden = true;
    state.dataset.kind = "off";
    state.textContent = W.offline;
    info.replaceChildren();
    const text = facts.quickTunnel && failures > 1 ? W.disconnected + " " + W.tunnelRestart : W.disconnected;
    if (trouble.textContent !== text) trouble.textContent = text;
  }

  state.textContent = W.loading;
  follow(api, undefined, receive, offline);
}

if (facts.mine) chat();
else start();
